import type { App, DataAdapter, ListedFiles, Stat } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { VaultPathError } from "../src/sync/path-guards";
import { SyncCancelledError } from "../src/sync/progress";
import { ObsidianSyncVaultAdapter } from "../src/sync/vault-adapter";

const file: Stat = { type: "file", size: 1, mtime: 100, ctime: 50 };
const folder: Stat = { ...file, type: "folder", size: 0 };

function vault(adapter: Partial<DataAdapter>, pluginDir?: string) {
	return new ObsidianSyncVaultAdapter({ vault: { adapter, configDir: ".config" } } as App, pluginDir);
}

// Case-sensitive storage. Even rename can overwrite an existing file.
function storage() {
	const files = new Map<string, Uint8Array>();
	const folders = new Set<string>();
	const list = vi.fn(async (parent: string) => {
		const child = (path: string) => path.substring(0, path.lastIndexOf("/")) === parent;
		return { files: [...files.keys()].filter(child), folders: [...folders].filter(child) };
	});
	const rename = vi.fn(async (source: string, target: string) => {
		files.set(target, files.get(source)!);
		files.delete(source);
	});
	const trashLocal = vi.fn(async (path: string) => { files.delete(path); });
	const rmdir = vi.fn(async (path: string, recursive: boolean) => {
		expect(recursive).toBe(false);
		folders.delete(path);
	});
	const process = vi.fn(async (path: string, update: (value: string) => string) => {
		const text = update(new TextDecoder().decode(files.get(path)));
		files.set(path, new TextEncoder().encode(text));
		return text;
	});
	const adapter: Partial<DataAdapter> = {
		list, rename, trashLocal, rmdir, process,
		exists: async (path) => folders.has(path) || files.has(path),
		stat: async (path) => folders.has(path) ? folder : files.has(path) ? { ...file, size: files.get(path)!.length } : null,
		mkdir: async (path) => { folders.add(path); },
		readBinary: async (path) => files.get(path)!.slice().buffer,
		writeBinary: async (path, data) => { files.set(path, new Uint8Array(data)); },
		copy: async (source, target) => {
			if (files.has(target)) throw new Error("Already exists");
			files.set(target, files.get(source)!.slice());
		},
		remove: async (path) => { files.delete(path); },
	};
	return { adapter, files, folders, list, rename, trashLocal, rmdir, process };
}

describe("vault listing", () => {
	it("matches real files without pruning unrelated folders and skips private subtrees", async () => {
		const tree: Record<string, ListedFiles> = {
			"": { files: [], folders: ["Notes", "Folder", ".config", ".isomite-backups"] },
			Notes: { files: ["Notes/plan.md", "Notes/Weekly.md"], folders: [] },
			Folder: { files: ["Folder/Other.md"], folders: [] },
			".config": { files: [], folders: [".config/plugins"] },
			".config/plugins": { files: [], folders: [".config/plugins/isomite"] },
		};
		const list = vi.fn(async (path: string) => tree[path]);
		const stat = vi.fn(async (path: string) => tree[path] ? folder : file);
		const files = await vault({ list, stat }).listFiles(["**/p*"]);
		expect(files.map((entry) => entry.path)).toEqual(["Folder/Other.md", "Notes/Weekly.md"]);
		expect(stat).not.toHaveBeenCalledWith("Notes/plan.md");
		expect(list).not.toHaveBeenCalledWith(".config/plugins/isomite");
		expect(list).not.toHaveBeenCalledWith(".isomite-backups");
	});

	it("never enters a custom installation even when all plugin data is included", async () => {
		const { adapter, folders, list } = storage();
		const installed = ".config/plugins/renamed";
		for (const path of [".config", ".config/plugins", installed]) folders.add(path);
		await vault(adapter, installed).listFiles();
		expect(list).not.toHaveBeenCalledWith(installed);
	});

	it.each([
		["Notes", "notes/New.md"], ["Notes", "Notes"], ["Notes", "NOTES"],
		["Notes/ß", "Notes/ss/New.md"], ["Notes/empty", "Notes/EMPTY"],
	])("checks a destination against even an empty folder: %s vs %s", async (folder, destination) => {
		const { adapter, folders } = storage();
		folders.add("Notes");
		folders.add(folder);
		await expect(vault(adapter).listFiles([], undefined, { destinations: new Set([destination]) })).rejects.toBeInstanceOf(VaultPathError);
	});

	it.each(["Notes/private", "Notes/Private/New.md", "Notes/private/New.md"])(
		"refuses a destination that conflicts with a file excluded from the scan: %s", async (destination) => {
			const { adapter, files, folders } = storage();
			folders.add("Notes");
			files.set("Notes/Private", Uint8Array.of(1));
			await expect(vault(adapter).listFiles(["Notes/Private"], undefined, {
				destinations: new Set([destination]),
			})).rejects.toBeInstanceOf(VaultPathError);
		}
	);

	it("validates shared destination parents without rescanning the folder per download", async () => {
		const { adapter, files, folders, list } = storage();
		folders.add("Notes");
		files.set("Notes/A.md", Uint8Array.of(1));
		const sync = vault(adapter);
		const paths = Array.from({ length: 1000 }, (_, i) => "Notes/" + i + ".md");
		const destinations = new Set(["Notes/A.md", ...paths]);
		await sync.listFiles([], undefined, { destinations });
		expect(list.mock.calls).toEqual([[""], ["Notes"]]);
		for (const path of paths) await sync.createCopy(path, Uint8Array.of(1));
		expect(files.size).toBe(1001);
		expect(list.mock.calls.length).toBeLessThan(10);
	});

	it.each([
		{ files: ["/root.md"], folders: [] },
		{ files: ["Sub/file.md"], folders: [] },
		{ files: ["Cafe\u0301.md"], folders: [] },
		{ files: ["a", "a"], folders: [] },
		{ files: ["a"], folders: ["A"] },
		{ files: [], folders: ["../Sub"] },
		{ files: [], folders: ["Sub", "sub"] },
	])("refuses inconsistent children: %j", async (listing) => {
		const list = async (path: string) => path ? { files: [], folders: [] } : listing;
		const stat = async (path: string) => listing.folders.includes(path) ? folder : file;
		await expect(vault({ list, stat }).listFiles()).rejects.toBeInstanceOf(VaultPathError);
	});

	it("never stats an excluded nonportable name or traverses an unsupported folder", async () => {
		const list = vi.fn(async (path: string) => path ? { files: [".cache/old:state.txt"], folders: [] }
			: { files: ["Note.md", "AUX.txt"], folders: [".cache", "CON"] });
		const stat = vi.fn(async (path: string) => path === ".cache" ? folder : file);
		const files = await vault({ list, stat }).listFiles([".cache/**", "AUX.txt", "CON/**"]);
		expect(files.map((file) => file.path)).toEqual(["Note.md"]);
		expect(stat.mock.calls.flat()).not.toContain(".cache/old:state.txt");
		expect(stat.mock.calls.flat()).not.toContain("AUX.txt");
		expect(list).not.toHaveBeenCalledWith("CON");
	});

	it.each([null, folder, { ...file, size: -1 }, { ...file, mtime: NaN }])(
		"aborts the whole scan on an unavailable or invalid file stat: %j", async (missing) => {
			const list = async () => ({ files: ["Good.md", "Lost.md"], folders: [] });
			const stat = async (path: string) => path === "Good.md" ? file : missing;
			await expect(vault({ list, stat }).listFiles()).rejects.toThrow(/Lost\.md/);
		}
	);

	it("does not accept an unstatable folder as empty", async () => {
		const list = async (path: string) => ({ files: [], folders: path ? [] : ["Missing"] });
		await expect(vault({ list, stat: async () => null }).listFiles()).rejects.toThrow(/Missing/);
	});

	it("bounds concurrent stat calls and stops after cancellation", async () => {
		const controller = new AbortController();
		const files = Array.from({ length: 100 }, (_, index) => `${index}.md`);
		const list = vi.fn(async () => ({ files, folders: [] }));
		let active = 0, peak = 0;
		const stat = vi.fn(async () => {
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			controller.abort();
			return file;
		});
		const adapter = vault({ list, stat });
		await expect(adapter.listFiles([], controller.signal)).rejects.toBeInstanceOf(SyncCancelledError);
		expect(peak).toBeGreaterThan(1);
		expect(stat.mock.calls.length).toBeLessThanOrEqual(8);
		expect(active).toBe(0);
		await expect(adapter.listFiles([], controller.signal)).rejects.toBeInstanceOf(SyncCancelledError);
		expect(list).toHaveBeenCalledTimes(1);
	});
});

describe("vault mutations", () => {
	it.each([[true, true], [true, false], [false, true], [false, false]])(
		"only confirms absence if exact (%s) and ordinary (%s) existence checks agree with stat", async (exact, ordinary) => {
			const exists = vi.fn(async (_path: string, sensitive?: boolean) => sensitive ? exact : ordinary);
			const result = vault({ exists, stat: async () => null }).stat("File.md");
			if (exact || ordinary) await expect(result).rejects.toThrow(/File\.md/);
			else await expect(result).resolves.toBeUndefined();
			expect(exists).toHaveBeenCalledWith("File.md", true);
			expect(exists).toHaveBeenCalledWith("File.md");
		}
	);

	it("rejects aliases before passing them to any adapter method", async () => {
		const adapter = vault({});
		const path = "Notes/../secret";
		for (const call of [
			() => adapter.stat(path), () => adapter.existsExact(path), () => adapter.readFile(path),
			() => adapter.writeFile(path, new Uint8Array()), () => adapter.createCopy(path, new Uint8Array()),
			() => adapter.trashFile(path, new Uint8Array()), () => adapter.capture(path, "a".repeat(64)),
			() => adapter.readCapture(path, "a".repeat(64)), () => adapter.retireCapture(path, "a".repeat(64)),
		]) await expect(call()).rejects.toThrow(/unsafe/i);
	});

	it("checks actual casing and refuses to write or trash a differently cased file", async () => {
		const exists = vi.fn(async (path: string, sensitive?: boolean) => !sensitive || path === "Note.md");
		const writeBinary = vi.fn(), trashLocal = vi.fn();
		const adapter = vault({ exists, stat: async () => file, writeBinary, trashLocal });
		expect(await adapter.existsExact("note.md")).toBe(false);
		expect(exists).toHaveBeenCalledWith("note.md", true);
		await expect(adapter.writeFile("note.md", new Uint8Array())).rejects.toThrow();
		await expect(adapter.trashFile("note.md", new Uint8Array())).rejects.toThrow();
		expect(writeBinary).not.toHaveBeenCalled();
		expect(trashLocal).not.toHaveBeenCalled();
	});

	it("refuses to create a copy through a differently cased parent", async () => {
		const writeBinary = vi.fn();
		const adapter = vault({ stat: async () => folder, exists: async () => false, writeBinary });
		await expect(adapter.createCopy("notes/Copy.md", Uint8Array.of(1))).rejects.toBeInstanceOf(VaultPathError);
		expect(writeBinary).not.toHaveBeenCalled();
	});

	it("rechecks real spellings after review, including on case-sensitive storage", async () => {
		const { adapter, folders, files, process, trashLocal } = storage();
		const sync = vault(adapter);
		const path = "notes/A.md";
		await sync.listFiles([], undefined, { destinations: new Set([path]) });
		folders.add("Notes");
		await expect(sync.createCopy(path, Uint8Array.of(1))).rejects.toBeInstanceOf(VaultPathError);
		expect(folders.has("notes")).toBe(false);
		files.set("A.md", Uint8Array.of(65));
		files.set("a.md", Uint8Array.of(66));
		await expect(vault(adapter).writeFile("A.md", Uint8Array.of(67), Uint8Array.of(65))).rejects.toBeInstanceOf(VaultPathError);
		await expect(vault(adapter).trashFile("A.md", Uint8Array.of(65))).rejects.toBeInstanceOf(VaultPathError);
		expect(process).not.toHaveBeenCalled();
		expect(trashLocal).not.toHaveBeenCalled();
	});

	it("only replaces plain UTF-8 text conditionally, never BOM-prefixed or binary data", async () => {
		const { adapter, files, process, trashLocal } = storage();
		const sync = vault(adapter);
		const old = Uint8Array.of(65), next = Uint8Array.of(66);
		for (const bytes of [Uint8Array.of(0xef, 0xbb, 0xbf, 65), Uint8Array.of(0), Uint8Array.of(0xff)]) {
			for (const [before, after] of [[bytes, next], [old, bytes]]) {
				files.set("A.md", before);
				expect(sync.canProcess(before, after)).toBe(false);
				await expect(sync.writeFile("A.md", after, before)).rejects.toThrow();
				expect(files.get("A.md")).toEqual(before);
			}
		}
		expect(process).not.toHaveBeenCalled();
		expect(trashLocal).not.toHaveBeenCalled();
		expect(sync.canProcess(old, next)).toBe(true);
		files.set("A.md", old);
		await sync.writeFile("A.md", next, old);
		await expect(sync.writeFile("A.md", old, old)).rejects.toThrow(/stale/);
		expect(files.get("A.md")).toEqual(next);
	});

	it.each(["success", "target appeared", "partial write"])("stages copies privately and cleans up: %s", async (scenario) => {
		const { files, adapter } = storage();
		const target = "Notes/Copy.md";
		const copy = vi.fn(async (source: string, path: string) => {
			if (scenario === "target appeared") files.set(path, Uint8Array.of(9));
			if (files.has(path)) throw new Error("Already exists");
			files.set(path, files.get(source)!.slice());
		});
		adapter.copy = copy;
		adapter.writeBinary = async (path, data) => {
			expect(path).toMatch(/^\.isomite-backups\/.+\.tmp$/);
			files.set(path, new Uint8Array(data));
			if (scenario === "partial write") throw new Error("Disk full");
		};
		const result = vault(adapter).createCopy(target, Uint8Array.of(1, 2, 3).subarray(1));
		if (scenario === "partial write") {
			await expect(result).rejects.toThrow("Disk full");
			expect(copy).not.toHaveBeenCalled();
			expect(files.size).toBe(0);
		} else {
			if (scenario === "success") await result;
			else await expect(result).rejects.toThrow("Already exists");
			expect([...files.keys()]).toEqual([target]);
			expect(files.get(target)).toEqual(scenario === "success" ? Uint8Array.of(2, 3) : Uint8Array.of(9));
		}
	});
});

describe("recoverable local captures", () => {
	const id = "1234abcd".repeat(8);
	const path = "Notes/Work.bin";
	const dir = ".isomite-backups/.apply-" + id;
	const captured = dir + "/Work.bin";

	it.each(["../invalid", "a".repeat(63), "f".repeat(65), "A".repeat(64), "g".repeat(64)])(
		"rejects invalid capture IDs before accessing storage: %s", async (invalid) => {
			const sync = vault({});
			await expect(sync.capture(path, invalid)).rejects.toBeInstanceOf(VaultPathError);
			await expect(sync.readCapture(path, invalid)).rejects.toBeInstanceOf(VaultPathError);
			await expect(sync.retireCapture(path, invalid)).rejects.toBeInstanceOf(VaultPathError);
		}
	);

	it("does not create any files or folders for a missing capture and missing source", async () => {
		const { adapter, folders, rename, trashLocal, rmdir } = storage();
		const sync = vault(adapter);
		expect(await sync.capture(path, id)).toBeUndefined();
		expect(await sync.readCapture(path, id)).toBeUndefined();
		await sync.retireCapture(path, id);
		expect(folders.size).toBe(0);
		expect(rename).not.toHaveBeenCalled();
		expect(trashLocal).not.toHaveBeenCalled();
		expect(rmdir).not.toHaveBeenCalled();
	});

	it("returns the last-instant edit actually moved, then reuses it without moving a recreated source", async () => {
		const { adapter, folders, files, rename, trashLocal, rmdir } = storage();
		folders.add("Notes");
		files.set(path, Uint8Array.of(1));
		const latest = Uint8Array.of(0, 1, 2);
		adapter.rename = async (source, target) => {
			files.set(source, latest);
			await rename(source, target);
		};
		const sync = vault(adapter);
		expect(await sync.readCapture(path, id)).toBeUndefined();
		expect(rename).not.toHaveBeenCalled();
		expect(await sync.capture(path, id)).toEqual(latest);
		expect(rename).toHaveBeenCalledWith(path, captured);
		expect(files.has(path)).toBe(false);
		expect(trashLocal).not.toHaveBeenCalled();
		files.set(path, Uint8Array.of(9));
		const restarted = vault(adapter);
		expect(await restarted.readCapture(path, id)).toEqual(latest);
		expect(await restarted.capture(path, id)).toEqual(latest);
		expect(rename).toHaveBeenCalledTimes(1);
		await restarted.retireCapture(path, id);
		await restarted.retireCapture(path, id);
		expect(trashLocal.mock.calls).toEqual([[captured]]);
		expect(rmdir.mock.calls).toEqual([[dir, false]]);
		expect(files.get(path)).toEqual(Uint8Array.of(9));
	});

	it("never renames over a capture that appears during folder creation", async () => {
		const { adapter, folders, files, rename } = storage();
		folders.add("Notes");
		files.set(path, Uint8Array.of(1));
		adapter.mkdir = async (folder) => {
			folders.add(folder);
			if (folder === dir) files.set(captured, Uint8Array.of(2));
		};
		expect(await vault(adapter).capture(path, id)).toEqual(Uint8Array.of(2));
		expect(files.get(path)).toEqual(Uint8Array.of(1));
		expect(rename).not.toHaveBeenCalled();
	});
});
