import { type App, type ListedFiles, normalizePath, type Stat } from "obsidian";
import { createIgnoreMatcher } from "./ignore";
import { assertMetadataPath, assertSafePath, foldPath, isPortablePath, VaultPathError } from "./path-guards";
import { throwIfCancelled } from "./progress";
import { StaleSyncPlanError } from "./scanner";
import { transferAll } from "./transfers";

const STAT_BATCH = 8;
const BACKUPS = ".isomite-backups";

type Entries = Map<string, { path: string; type: Stat["type"] }>;

export interface VaultFileMeta {
	path: string;
	size: number;
	mtime: number;
	/** The host does not reliably emit change events for these files. */
	uncertain?: boolean;
}

export interface ScanOptions {
	index?: ReadonlyMap<string, { size: number; mtime?: number }>;
	dirty?: ReadonlySet<string>;
	/** Validate proposed file paths against all names, including excluded entries. */
	destinations?: ReadonlySet<string>;
	/** Collect names for scope review without reading excluded files. */
	excluded?: Set<string>;
	skipped?: Set<string>;
}

export interface SyncVaultAdapter {
	listFiles(customIgnorePatterns?: string[], signal?: AbortSignal, options?: ScanOptions): Promise<VaultFileMeta[]>;
	readFile(path: string): Promise<Uint8Array>;
	canProcess?(before: Uint8Array, after: Uint8Array): boolean;
	/** Without expected bytes this must be an exclusive create. */
	writeFile(path: string, bytes: Uint8Array, expected?: Uint8Array): Promise<void>;
	createCopy?(path: string, bytes: Uint8Array): Promise<void>;
	existsExact?(path: string): Promise<boolean>;
	/** Move to private storage before inspecting the bytes that were actually replaced. */
	capture?(path: string, id: string): Promise<Uint8Array | undefined>;
	readCapture?(path: string, id: string): Promise<Uint8Array | undefined>;
	retireCapture?(path: string, id: string): Promise<void>;
	trashFile(path: string, expected: Uint8Array): Promise<void>;
	stat(path: string): Promise<VaultFileMeta | undefined>;
}

/** Includes the configured Obsidian config folder by scanning the adapter, not Vault#getFiles. */
export class ObsidianSyncVaultAdapter implements SyncVaultAdapter {
	private readonly mutationFolders = new Map<string, Entries>();

	constructor(private readonly app: App, private readonly pluginDir?: string) {}

	async listFiles(customIgnorePatterns: string[] = [], signal?: AbortSignal, options: ScanOptions = {}): Promise<VaultFileMeta[]> {
		throwIfCancelled(signal);
		this.mutationFolders.clear();
		const matcher = createIgnoreMatcher(customIgnorePatterns, this.app.vault.configDir, this.pluginDir);
		const destinations: Entries = new Map();
		for (const path of options.destinations ?? []) {
			assertAdapterPath(path);
			if (matcher.matches(path)) throw new VaultPathError(`Excluded path collision: ${path}`);
			for (const folder of parents(path)) reserve(destinations, folder, "folder");
			reserve(destinations, path, "file");
		}
		const files: VaultFileMeta[] = [];
		// Only advisory checks against the same revision may use the live Obsidian
		// index. Still enumerate actual names, including files Obsidian doesn't load.
		const known = new Map<string, VaultFileMeta>();
		if (options.index && this.app.workspace?.layoutReady) {
			for (const { path, stat } of this.app.vault.getFiles()) {
				const previous = options.index.get(path);
				if (previous && !options.dirty?.has(path) && !/(?:^|\/)\./.test(path) &&
					stat.mtime === previous.mtime && stat.size === previous.size) {
					known.set(path, { path, mtime: stat.mtime, size: stat.size });
				}
			}
		}
		await this.walk("", matcher, files, known, signal, options, destinations);
		for (const file of files) {
			if (/(?:^|\/)\./.test(file.path) || file.path.startsWith(`${this.app.vault.configDir}/`)) file.uncertain = true;
		}
		return files.sort((left, right) => comparePaths(left.path, right.path));
	}

	async readFile(path: string): Promise<Uint8Array> {
		assertAdapterPath(path);
		return new Uint8Array(await this.app.vault.adapter.readBinary(path));
	}

	async existsExact(path: string): Promise<boolean> {
		assertAdapterPath(path);
		return this.app.vault.adapter.exists(path, true);
	}

	canProcess(before: Uint8Array, after: Uint8Array): boolean {
		return typeof this.app.vault.adapter.process === "function" && plainText(before) !== undefined && plainText(after) !== undefined;
	}

	async writeFile(path: string, bytes: Uint8Array, expected?: Uint8Array): Promise<void> {
		if (!expected) return this.createCopy(path, bytes);
		if (!(await this.stat(path))) throw new StaleSyncPlanError(path);
		const before = plainText(expected);
		const next = plainText(bytes);
		if (before === undefined || next === undefined) throw new Error("A binary replacement requires a capture.");
		await this.checkMutationPath(path);
		// Obsidian serializes the read, synchronous callback and write against
		// editor saves. Throwing here leaves a racing edit in place for replay.
		await this.app.vault.adapter.process(path, (current) => {
			if (current !== before) throw new StaleSyncPlanError(path);
			return next;
		});
	}

	/** DataAdapter.copy fails if the destination appeared after review. writeBinary would overwrite it. */
	async createCopy(path: string, bytes: Uint8Array): Promise<void> {
		if (await this.stat(path)) throw new StaleSyncPlanError(path);
		const adapter = this.app.vault.adapter;
		const temporary = `${BACKUPS}/.copy-${crypto.randomUUID()}.tmp`;
		await this.checkMutationPath(path, true);
		await this.checkMutationPath(temporary, true);
		if (await adapter.exists(temporary)) throw new VaultPathError("The temporary path is already in use.");
		try {
			await adapter.writeBinary(temporary, toArrayBuffer(bytes));
			await adapter.copy(temporary, path);
		} finally {
			if (await adapter.exists(temporary)) await adapter.remove(temporary);
		}
	}

	async readCapture(path: string, id: string): Promise<Uint8Array | undefined> {
		const target = capturePath(path, id);
		if (await this.stat(target)) return this.readFile(target);
	}

	async capture(path: string, id: string): Promise<Uint8Array | undefined> {
		const target = capturePath(path, id);
		if (await this.stat(target)) return this.readFile(target);
		if (!(await this.stat(path))) return;
		await this.checkMutationPath(path);
		await this.checkMutationPath(target, true);
		// The journal applies one operation at a time. Recheck after mkdir:
		// unlike copy, rename has no documented no-overwrite guarantee.
		if (!(await this.stat(target))) await this.app.vault.adapter.rename(path, target);
		return this.readFile(target);
	}

	async retireCapture(path: string, id: string): Promise<void> {
		const target = capturePath(path, id);
		if (!(await this.stat(target))) return;
		const adapter = this.app.vault.adapter;
		await adapter.trashLocal(target);
		if (adapter.rmdir) {
			const folder = target.slice(0, target.lastIndexOf("/"));
			this.mutationFolders.delete(folder);
			try {
				const listing = await adapter.list(folder);
				if (listing.files.length || listing.folders.length) return;
				// Some desktop versions reject non-recursive rmdir even for
				// an empty folder. Never fall back to recursive deletion.
				await adapter.rmdir(folder, false).catch(() => adapter.trashLocal(folder));
			} catch { /* An empty directory must not block an acknowledged operation. */ }
		}
	}

	async trashFile(path: string, expected: Uint8Array): Promise<void> {
		if (!(await this.stat(path))) throw new StaleSyncPlanError(path);
		await this.checkMutationPath(path);
		const current = await this.readFile(path);
		if (current.length !== expected.length || !current.every((b, i) => b === expected[i])) throw new StaleSyncPlanError(path);
		// The host moves, rather than unlinks, the current file even if it has
		// changed since the comparison. Never emulate this with remove().
		await this.app.vault.adapter.trashLocal(path);
	}

	async stat(path: string): Promise<VaultFileMeta | undefined> {
		assertAdapterPath(path);
		const stat = await this.checkedStat(path);
		if (!stat) return;
		if (stat.type !== "file") throw new VaultPathError(`File or folder collision: ${path}`);
		return fileMetadata(path, stat);
	}

	private async checkedStat(path: string): Promise<Stat | null> {
		const adapter = this.app.vault.adapter;
		const stat = await adapter.stat(path);
		if (!stat) {
			// A failed stat is not evidence of deletion if the host can still see the path.
			const [exact, exists] = await Promise.all([adapter.exists(path, true), adapter.exists(path)]);
			if (exact) throw new StaleSyncPlanError(path);
			if (exists) throw new VaultPathError(`Filename case collision: ${path}`);
		} else if (!(await adapter.exists(path, true))) throw new VaultPathError(`File or folder collision: ${path}`);
		return stat;
	}

	private async walk(
		folder: string, matcher: ReturnType<typeof createIgnoreMatcher>, output: VaultFileMeta[],
		known: ReadonlyMap<string, VaultFileMeta>, signal: AbortSignal | undefined, options: ScanOptions, destinations: Entries
	): Promise<void> {
		throwIfCancelled(signal);
		const adapter = this.app.vault.adapter;
		const listing = await adapter.list(folder);
		throwIfCancelled(signal);
		// An incomplete scan must never represent the missing entries as deletions.
		if (folder && (await adapter.stat(folder))?.type !== "folder") throw new StaleSyncPlanError(folder);
		throwIfCancelled(signal);
		indexChildren(folder, listing, destinations);

		const files = listing.files.filter((path) => {
			if (matcher.matches(path)) {
				options.excluded?.add(path);
				return false;
			}
			if (!isPortablePath(path)) {
				options.skipped?.add(path);
				return false;
			}
			assertAdapterPath(path);
			const cached = known.get(path);
			if (cached) output.push(cached);
			return !cached;
		});
		for (let i = 0; i < files.length; i += STAT_BATCH) {
			const batch = files.slice(i, i + STAT_BATCH);
			output.push(...await transferAll(batch, async (path) => fileMetadata(path, await adapter.stat(path)), signal));
		}
		for (const child of listing.folders) {
			if (matcher.skipsFolder(child, !!options.excluded)) continue;
			if (!isPortablePath(child)) {
				options.skipped?.add(child);
				continue;
			}
			assertAdapterPath(child);
			await this.walk(child, matcher, output, known, signal, options, destinations);
		}
	}

	/** Refresh each affected directory once per apply, then track our own new
	 * names. Listing every sibling for every download would be quadratic. */
	private async checkMutationPath(path: string, createParents = false): Promise<void> {
		const adapter = this.app.vault.adapter;
		let parent = "";
		for (const folder of parents(path)) {
			const stat = await this.checkedStat(folder);
			if (stat && stat.type !== "folder") throw new VaultPathError(`File or folder collision: ${folder}`);
			await this.reserveChild(parent, folder, "folder");
			if (!stat) {
				if (!createParents) throw new StaleSyncPlanError(folder);
				await adapter.mkdir(folder);
				if (!(await adapter.exists(folder, true))) throw new VaultPathError(`File or folder collision: ${folder}`);
			}
			parent = folder;
		}
		await this.reserveChild(parent, path, "file");
	}

	private async reserveChild(parent: string, path: string, type: Stat["type"]): Promise<void> {
		let entries = this.mutationFolders.get(parent);
		if (!entries) {
			entries = indexChildren(parent, await this.app.vault.adapter.list(parent));
			this.mutationFolders.set(parent, entries);
		}
		reserve(entries, path, type);
	}
}

function* parents(path: string): Iterable<string> {
	for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) yield path.slice(0, slash);
}

function reserve(entries: Entries, path: string, type: Stat["type"]): void {
	const key = foldPath(path);
	const existing = entries.get(key);
	if (!existing) entries.set(key, { path, type });
	else if (existing.path !== path || existing.type !== type) {
		throw new VaultPathError(`File or folder collision: ${existing.path} ↔ ${path}`);
	}
}

function indexChildren(folder: string, listing: ListedFiles, destinations?: Entries): Entries {
	if (!Array.isArray(listing?.files) || !Array.isArray(listing.folders)) throw new StaleSyncPlanError(folder);
	const prefix = folder ? `${folder}/` : "";
	const children: Entries = new Map();
	for (const [type, paths] of [["file", listing.files], ["folder", listing.folders]] as const) {
		for (const path of paths) {
			assertMetadataPath(path);
			if (!path.startsWith(prefix) || path.indexOf("/", prefix.length) !== -1) {
				throw new VaultPathError(`Unexpected path in folder listing: ${path}`);
			}
			const key = foldPath(path);
			const previous = children.get(key);
			if (previous) throw new VaultPathError(`Path collision: ${previous.path} ↔ ${path}`);
			children.set(key, { path, type });
			if (destinations?.has(key)) reserve(destinations, path, type);
		}
	}
	return children;
}

function capturePath(path: string, id: string): string {
	assertAdapterPath(path);
	if (!/^[a-f0-9]{64}$/.test(id)) throw new VaultPathError("Invalid capture ID");
	return `${BACKUPS}/.apply-${id}/${path.slice(path.lastIndexOf("/") + 1)}`;
}

function plainText(bytes: Uint8Array): string | undefined {
	if (bytes.length > 4 * 1024 * 1024 || bytes.includes(0)) return;
	try {
		// Retain the BOM here so we can reject it. The host may strip it in process().
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (!text.startsWith("\uFEFF") && !text.includes("\uFFFD")) return text;
	} catch { /* Binary data. */ }
}

function assertAdapterPath(path: string): void {
	assertSafePath(path);
	if (normalizePath(path) !== path) throw new VaultPathError(`Unsafe vault path: ${path}`);
}

function fileMetadata(path: string, stat: Stat | null): VaultFileMeta {
	if (stat?.type !== "file" || !Number.isSafeInteger(stat.size) || stat.size < 0 || !Number.isFinite(stat.mtime)) {
		throw new StaleSyncPlanError(path);
	}
	return { path, size: stat.size, mtime: stat.mtime };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
