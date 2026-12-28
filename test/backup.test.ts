import { describe, expect, it, vi } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import { saveVaultZipBackup } from "../src/sync/backup";
import { SyncCancelledError } from "../src/sync/progress";
import type { SyncVaultAdapter, VaultFileMeta } from "../src/sync/vault-adapter";

class BackupVault implements SyncVaultAdapter {
	readonly files = new Map<string, Uint8Array>([
		["Note.md", new TextEncoder().encode("note")],
		["Folder/Données.bin", new Uint8Array([1, 2, 3])],
	]);
	readonly listFiles = vi.fn(async (_patterns?: string[]): Promise<VaultFileMeta[]> =>
		[...this.files].map(([path, bytes]) => ({ path, size: bytes.byteLength, mtime: 0 }))
	);
	readonly readFile = vi.fn(async (path: string) => this.files.get(path)!);
	async writeFile(): Promise<void> {}
	async trashFile(): Promise<void> {}
	async stat(): Promise<VaultFileMeta | undefined> { return undefined; }
}

function backupAdapter() {
	const files = new Map<string, Blob>();
	const folders = new Set<string>();
	return {
		files,
		exists: async (path: string) => folders.has(path) || files.has(path),
		mkdir: async (path: string) => { folders.add(path); },
		writeBinary: vi.fn(async (path: string, data: ArrayBuffer) => { files.set(path, new Blob([data])); }),
		appendBinary: vi.fn(async (path: string, data: ArrayBuffer) => {
			files.set(path, new Blob([files.get(path)!, data]));
		}),
		stat: vi.fn(async (path: string) => {
			const file = files.get(path);
			return file ? { type: "file" as const, ctime: 0, mtime: 0, size: file.size } : null;
		}),
		rename: vi.fn(async (from: string, to: string) => {
			files.set(to, files.get(from)!);
			files.delete(from);
		}),
		remove: vi.fn(async (path: string) => { files.delete(path); }),
	};
}

describe("first-sync backup", () => {
	it("checks the temporary ZIP before publishing the scanned files, including pre-1980 dates", async () => {
		const vault = new BackupVault();
		const adapter = backupAdapter();
		const progress: number[] = [];
		const path = await saveVaultZipBackup(vault, adapter, "My/Vault", ["Private/**"], (update) => progress.push(update.percent));

		expect(vault.listFiles).toHaveBeenCalledWith(["Private/**"], undefined);
		expect(path).toMatch(/^\.isomite-backups\/My-Vault-before-first-sync-[^/]+\.zip$/);
		expect([...adapter.files.keys()]).toEqual([path]);
		const [temporary, initial] = adapter.writeBinary.mock.calls[0];
		expect(temporary).toMatch(/^\.isomite-backups\/[^/]+\.tmp$/);
		expect(initial.byteLength).toBe(0);
		expect(adapter.appendBinary).toHaveBeenCalledExactlyOnceWith(temporary, expect.any(ArrayBuffer));
		expect(adapter.stat).toHaveBeenCalledWith(temporary);
		expect(adapter.stat).toHaveBeenCalledBefore(adapter.rename);
		expect(adapter.rename).toHaveBeenCalledWith(temporary, path);
		const files = unzipSync(new Uint8Array(await adapter.files.get(path)!.arrayBuffer()));
		expect(strFromU8(files["Note.md"])).toBe("note");
		expect(files["Folder/Données.bin"]).toEqual(new Uint8Array([1, 2, 3]));
		expect(progress).toEqual([33, 35]);
	});

	it("waits for bounded appends before producing more output or reading another file", async () => {
		const vault = new BackupVault();
		const adapter = backupAdapter();
		const large = Uint8Array.from({ length: 900_001 }, (_, i) => i % 251);
		vault.files.set("Note.md", large);
		vault.files.set("Empty.md", new Uint8Array());
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		const append = adapter.appendBinary.getMockImplementation()!;
		adapter.appendBinary.mockImplementationOnce(async (path, data) => {
			await blocked;
			await append(path, data);
		});

		const backup = saveVaultZipBackup(vault, adapter, "Vault", []);
		await vi.waitFor(() => expect(adapter.appendBinary).toHaveBeenCalledOnce());
		expect(vault.readFile).toHaveBeenCalledExactlyOnceWith("Note.md");
		expect(adapter.rename).not.toHaveBeenCalled();
		release();
		const path = await backup;
		const sizes = adapter.appendBinary.mock.calls.map(([, bytes]) => bytes.byteLength);
		expect(sizes.length).toBeGreaterThan(1);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
		const files = unzipSync(new Uint8Array(await adapter.files.get(path)!.arrayBuffer()));
		expect(files["Note.md"].length).toBe(large.length);
		expect(files["Note.md"].every((n, i) => n === large[i])).toBe(true);
		expect(files["Empty.md"].length).toBe(0);
	});

	it("rejects a silently truncated ZIP before rename", async () => {
		const adapter = backupAdapter();
		adapter.appendBinary.mockResolvedValueOnce(undefined);
		await expect(saveVaultZipBackup(new BackupVault(), adapter, "Vault", [])).rejects.toThrow(/size does not match/);
		expect(adapter.rename).not.toHaveBeenCalled();
		expect(adapter.files.size).toBe(0);
	});

	it.each(["writeBinary", "appendBinary", "rename"] as const)("cleans up after a failed %s", async (method) => {
		const adapter = backupAdapter();
		adapter[method].mockRejectedValueOnce(new Error("No space left"));
		await expect(saveVaultZipBackup(new BackupVault(), adapter, "Vault", [])).rejects.toThrow(/backup failed: .*No space left/);
		expect(adapter.remove).toHaveBeenCalledWith(adapter.writeBinary.mock.calls[0][0]);
		expect(adapter.files.size).toBe(0);
	});

	it("does not publish an incomplete file when its size changes while reading", async () => {
		const vault = new BackupVault();
		const adapter = backupAdapter();
		vault.readFile.mockResolvedValueOnce(new Uint8Array(1));
		await expect(saveVaultZipBackup(vault, adapter, "Vault", [])).rejects.toThrow(/File changed/);
		expect(adapter.rename).not.toHaveBeenCalled();
		expect(adapter.files.size).toBe(0);
	});

	it("stops before scanning or writing when already cancelled", async () => {
		const vault = new BackupVault();
		const adapter = backupAdapter();
		const controller = new AbortController();
		controller.abort();
		await expect(saveVaultZipBackup(vault, adapter, "Vault", [], undefined, controller.signal))
			.rejects.toBeInstanceOf(SyncCancelledError);
		expect(vault.listFiles).not.toHaveBeenCalled();
		expect(adapter.writeBinary).not.toHaveBeenCalled();
	});

	it("removes partial output when cancelled during an append", async () => {
		const vault = new BackupVault();
		vault.files.set("Note.md", new Uint8Array(800_000));
		const adapter = backupAdapter();
		const controller = new AbortController();
		const append = adapter.appendBinary.getMockImplementation()!;
		adapter.appendBinary.mockImplementationOnce(async (path, data) => {
			await append(path, data);
			controller.abort();
		});
		await expect(saveVaultZipBackup(vault, adapter, "Vault", [], undefined, controller.signal))
			.rejects.toBeInstanceOf(SyncCancelledError);
		expect(vault.readFile).toHaveBeenCalledOnce();
		expect(adapter.appendBinary).toHaveBeenCalledOnce();
		expect(adapter.rename).not.toHaveBeenCalled();
		expect(adapter.files.size).toBe(0);
	});

	it.each([
		["an archive requiring ZIP64", { size: 0xffff_fff0 }],
		["an oversized UTF-8 path", { path: "é".repeat(32_768) }],
		["an invalid timestamp", { mtime: Number.NaN }],
	] as const)("rejects %s before reading files or creating output", async (_, invalid) => {
		const vault = new BackupVault();
		const adapter = backupAdapter();
		vault.listFiles.mockResolvedValueOnce([{ path: "Note.md", size: 4, mtime: 0, ...invalid }]);
		await expect(saveVaultZipBackup(vault, adapter, "Vault", [])).rejects.toThrow(/backup failed/);
		expect(vault.readFile).not.toHaveBeenCalled();
		expect(adapter.writeBinary).not.toHaveBeenCalled();
	});
});
