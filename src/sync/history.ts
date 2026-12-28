import { InvalidRemoteDataError } from "../util/failures";
import { throwIfCancelled } from "./progress";
import { remoteBlobPrefix, remoteRevisionPrefix } from "./revision-codec";
import type { RevisionStore } from "./revision-store";
import type { RemoteHead, RemoteHeadHistoryEntry, RemoteRevision, RemoteRevisionFile } from "./types";

export const HISTORY_PAGE_SIZE = 5;
export const HISTORY_PREVIEW_BYTES = 1024 * 1024;

export interface HistoryFile {
	path: string;
	change: "Added" | "Updated" | "Deleted" | "Unchanged" | "Present";
	by?: string;
	before?: RemoteRevisionFile;
	after?: RemoteRevisionFile;
}

export interface HistoryHit {
	entry: RemoteHeadHistoryEntry;
	match?: string;
	count?: number;
}

export function isDirectChange(after: RemoteRevision, before?: RemoteRevision): boolean {
	return before
		? after.parentRevisionId === before.revisionId && after.generation === before.generation + 1
		: after.parentRevisionId === null && after.generation === 1;
}

/** A snapshot identifies its writer, not the author of every file in it. */
export function historyFiles(after: RemoteRevision, before?: RemoteRevision): HistoryFile[] {
	const direct = isDirectChange(after, before);
	const by = direct ? after.deviceName ?? after.deviceId : undefined;
	const previous = new Map(before?.files.map((file) => [file.path, file]));
	const files: HistoryFile[] = [];
	for (const file of after.files) {
		const old = previous.get(file.path);
		previous.delete(file.path);
		const unchanged = old?.contentHash === file.contentHash && old.size === file.size;
		const change = unchanged ? "Unchanged" : old ? "Updated" : before || direct ? "Added" : "Present";
		files.push({ path: file.path, change, by: unchanged ? undefined : by, before: old, after: file });
	}
	for (const file of previous.values()) files.push({ path: file.path, change: "Deleted", by, before: file });
	return files;
}

function matchesDevice(entry: RemoteHeadHistoryEntry, query: string): boolean {
	return [entry.deviceName, entry.deviceId].some((value) => value?.normalize("NFC").toLowerCase().includes(query));
}

function matchesSummary(entry: RemoteHeadHistoryEntry, query: string): boolean {
	if (/^\d+$/.test(query)) return entry.generation === Number(query);
	return matchesDevice(entry, query) || [entry.revisionId, `Revision ${entry.generation}`, entry.createdAt]
		.some((value) => value.toLowerCase().includes(query));
}

/** One head snapshot per modal. Keep only the two immutable revisions needed for a comparison. */
export class RevisionHistory {
	private readonly index: Map<string, RemoteHeadHistoryEntry>;
	private readonly recent = new Map<string, RemoteRevision>();

	constructor(private readonly head: RemoteHead, private readonly store: Pick<RevisionStore, "readRevision">) {
		this.index = new Map(head.history.map((entry) => [entry.revisionId, entry]));
	}

	private async read(id: string, signal?: AbortSignal): Promise<RemoteRevision> {
		throwIfCancelled(signal);
		const entry = this.index.get(id);
		if (!entry) throw new InvalidRemoteDataError();
		const cached = this.recent.get(id);
		if (cached) return cached;
		const revision = await this.store.readRevision(id);
		throwIfCancelled(signal);
		if (revision.vaultId !== this.head.vaultId || revision.revisionId !== id || revision.generation !== entry.generation) {
			throw new InvalidRemoteDataError();
		}
		if (this.recent.size >= 2) this.recent.delete(this.recent.keys().next().value!);
		this.recent.set(id, revision);
		return revision;
	}

	async compare(entry: RemoteHeadHistoryEntry, other?: RemoteHeadHistoryEntry, signal?: AbortSignal) {
		if (other && other.generation > entry.generation) [entry, other] = [other, entry];
		const after = await this.read(entry.revisionId, signal);
		const parent = after.parentRevisionId;
		const baseId = other?.revisionId ?? (parent && this.index.has(parent) ? parent : undefined);
		const before = baseId ? await this.read(baseId, signal) : undefined;
		if (before && before.generation >= after.generation) throw new InvalidRemoteDataError();
		return { before, after, files: historyFiles(after, before) };
	}

	/** Index searches are local. A file search scans one page plus at most one preceding snapshot. */
	async page(search: string, page: number, scanFiles: boolean, signal?: AbortSignal) {
		const query = search.trim().normalize("NFC").toLowerCase();
		const entries = !query || scanFiles ? this.head.history : this.head.history.filter((item) => matchesSummary(item, query));
		const hits: HistoryHit[] = [];
		const offset = page * HISTORY_PAGE_SIZE;
		for (const entry of entries.slice(offset, offset + HISTORY_PAGE_SIZE)) {
			if (!scanFiles || !query) {
				hits.push({ entry });
				continue;
			}
			const { after, files } = await this.compare(entry, undefined, signal);
			const matches = files.filter((file) => file.path.toLowerCase().includes(query));
			if (!matches.length && !matchesDevice(after, query)) continue;
			// Do not keep the file lists alive in search results.
			const { revisionId, generation, createdAt, deviceId, deviceName, changes } = after;
			hits.push({
				entry: { revisionId, generation, createdAt, deviceId, deviceName, changes },
				match: matches[0]?.path, count: matches.length,
			});
		}
		return { hits, pages: Math.ceil(entries.length / HISTORY_PAGE_SIZE) };
	}
}

/** getBlob authenticates and hashes the plaintext. Check the revision's size as well. */
export async function readHistoryFile(store: Pick<RevisionStore, "getBlob">, file: RemoteRevisionFile): Promise<Uint8Array> {
	const data = await store.getBlob(file.contentHash);
	if (data.byteLength !== file.size) throw new InvalidRemoteDataError();
	return data;
}

export async function previewHistoryFile(store: Pick<RevisionStore, "getBlob">, file: RemoteRevisionFile): Promise<string | undefined> {
	if (file.size > HISTORY_PREVIEW_BYTES) return undefined;
	const bytes = await readHistoryFile(store, file);
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

/** Listing is not a liveness proof. Never infer deletable objects from these counts. */
export async function estimateStorage(store: Pick<RevisionStore, "listPages">, signal?: AbortSignal) {
	const total = { objects: 0, bytes: 0 };
	const revisions = { objects: 0, bytes: 0 };
	const blobs = { objects: 0, bytes: 0 };
	const other = { objects: 0, bytes: 0 };
	throwIfCancelled(signal);
	for await (const page of store.listPages("")) {
		throwIfCancelled(signal);
		for (const { key, size } of page) {
			const group = key.startsWith(remoteRevisionPrefix()) ? revisions : key.startsWith(remoteBlobPrefix()) ? blobs : other;
			group.objects++;
			group.bytes += size;
			total.objects++;
			total.bytes += size;
		}
	}
	return { total, revisions, blobs, other };
}
