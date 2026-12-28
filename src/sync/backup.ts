import { BackupError } from "../util/failures";
import { strToU8, Zip, ZipPassThrough } from "fflate";
import type { DataAdapter } from "obsidian";
import { SyncCancelledError, throwIfCancelled, type SyncProgressCallback } from "./progress";
import type { SyncVaultAdapter, VaultFileMeta } from "./vault-adapter";

type BackupAdapter = Pick<DataAdapter, "exists" | "mkdir" | "writeBinary" | "appendBinary" | "stat" | "rename" | "remove">;

const BACKUP_DIR = ".isomite-backups";
const BATCH_BYTES = 256 * 1024;
// fflate stores local DOS dates and accepts years 1980 through 2099.
const MIN_ZIP_TIME = new Date(1980, 0, 1).getTime();
const MAX_ZIP_TIME = new Date(2099, 11, 31, 23, 59, 58).getTime();

/** Publish the unencrypted first-sync backup only after the complete ZIP is on disk. */
export async function saveVaultZipBackup(
	vault: SyncVaultAdapter,
	adapter: BackupAdapter,
	vaultName: string,
	ignorePatterns: string[],
	onProgress?: SyncProgressCallback,
	signal?: AbortSignal
): Promise<string> {
	throwIfCancelled(signal);
	const temporary = `${BACKUP_DIR}/.${crypto.randomUUID()}.tmp`;
	const baseName = vaultName.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128) || "vault";
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const destination = `${BACKUP_DIR}/${baseName}-before-first-sync-${stamp}.zip`;
	let started = false;
	try {
		const files = await vault.listFiles(ignorePatterns, signal);
		throwIfCancelled(signal);
		const expectedSize = zipSize(files);
		if (!(await adapter.exists(BACKUP_DIR))) await adapter.mkdir(BACKUP_DIR);
		if (await adapter.exists(temporary)) throw new Error("The temporary path is already in use.");
		throwIfCancelled(signal);
		started = true;
		await adapter.writeBinary(temporary, new ArrayBuffer(0));
		await appendZip(adapter, temporary, zipChunks(vault, files, onProgress, signal), signal);
		throwIfCancelled(signal);
		const stat = await adapter.stat(temporary);
		if (stat?.type !== "file" || stat.size !== expectedSize) throw new Error("The ZIP size does not match.");
		if (await adapter.exists(destination)) throw new Error("A backup already exists at the destination.");
		throwIfCancelled(signal);
		await adapter.rename(temporary, destination);
		return destination;
	} catch (error) {
		// A failed create or rename may have left no temporary file. Keep the original error.
		if (started) await adapter.remove(temporary).catch(() => undefined);
		if (error instanceof SyncCancelledError) throw error;
		throw new BackupError(`The local vault ZIP backup failed: ${String(error)}`);
	}
}

/** ZipPassThrough stores the original bytes. Reject ZIP64 before reading any file bodies. */
function zipSize(files: VaultFileMeta[]): number {
	if (files.length >= 0xffff) throw new Error("Too many files for a standard ZIP.");
	let size = 22; // End of central directory.
	for (const file of files) {
		const nameBytes = strToU8(file.path).byteLength;
		if (nameBytes > 0xffff || !Number.isSafeInteger(file.size) || file.size < 0 || !Number.isFinite(file.mtime)) {
			throw new Error(`Invalid ZIP metadata for ${file.path}`);
		}
		// Local header, data descriptor, central directory entry and two UTF-8 names.
		size += 30 + 16 + 46 + 2 * nameBytes + file.size;
		if (size >= 0xffffffff) throw new Error("The vault is too large for a standard ZIP.");
	}
	return size;
}

async function* zipChunks(
	vault: SyncVaultAdapter,
	files: VaultFileMeta[],
	onProgress?: SyncProgressCallback,
	signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
	// ZipPassThrough emits synchronously. Drain each push before producing any more data.
	const pending: Uint8Array[] = [];
	let completed = false;
	const zip = new Zip((error, chunk, final) => {
		if (error) throw error;
		pending.push(chunk);
		if (final) completed = true;
	});
	for (const [index, file] of files.entries()) {
		throwIfCancelled(signal);
		const bytes = await vault.readFile(file.path);
		throwIfCancelled(signal);
		if (bytes.byteLength !== file.size) throw new Error(`File changed while scanning: ${file.path}`);
		const entry = new ZipPassThrough(file.path);
		entry.mtime = Math.max(MIN_ZIP_TIME, Math.min(MAX_ZIP_TIME, file.mtime));
		zip.add(entry);
		let offset = 0;
		do {
			const end = offset + BATCH_BYTES;
			entry.push(bytes.subarray(offset, end), end >= bytes.length);
			yield* pending;
			pending.length = 0;
			offset = end;
		} while (offset < bytes.length);
		onProgress?.({
			percent: 30 + Math.round(((index + 1) / files.length) * 5),
			stage: `Backing up ${index + 1} of ${files.length} files`,
		});
	}
	throwIfCancelled(signal);
	zip.end();
	if (!completed) throw new Error("The ZIP did not finish.");
	yield* pending;
}

/** Coalesce small files and split large chunks, including fflate's final central directory. */
async function appendZip(
	adapter: BackupAdapter,
	path: string,
	chunks: AsyncIterable<Uint8Array>,
	signal?: AbortSignal
): Promise<void> {
	let batch = new Uint8Array(BATCH_BYTES);
	let used = 0;
	for await (const chunk of chunks) {
		for (let offset = 0; offset < chunk.length;) {
			const part = chunk.subarray(offset, offset + batch.length - used);
			batch.set(part, used);
			used += part.length;
			offset += part.length;
			if (used === batch.length) {
				await adapter.appendBinary(path, batch.buffer);
				throwIfCancelled(signal);
				batch = new Uint8Array(BATCH_BYTES);
				used = 0;
			}
		}
	}
	if (used) await adapter.appendBinary(path, batch.buffer.slice(0, used));
}
