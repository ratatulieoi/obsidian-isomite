import type { DataAdapter, Plugin } from "obsidian";
import type { IsomiteSettings } from "./settings";
import { SetupError } from "./util/failures";

type Saved = Partial<IsomiteSettings>;
type Snapshot = Saved & { isomiteWrite?: string };
const credentials = ["accessKeyId", "secretAccessKey", "passphrase", "importedRecoveryKey"] as const;

// Separate queues let the current sync publish settings without deadlocking.
// A plugin reload shares the host adapter even on WebViews without Web Locks.
const settingsQueue = Symbol.for("isomite.settings.queue");
const syncQueue = Symbol.for("isomite.sync.queue");
type QueueHost = { [settingsQueue]?: Promise<void>; [syncQueue]?: Promise<void> };

/** The raw file is the compare-and-swap token. Never use loadData's ambiguous
 * null/undefined result to decide whether to overwrite an existing file. */
export class SettingsStore {
	private previous?: string | null;
	private readonly leftovers = new Set<string>();
	private readonly adapter: DataAdapter;
	private readonly rollback: string;
	private readonly primary: string;
	private readonly initial: string;

	constructor(private readonly plugin: Plugin, directory: string) {
		this.adapter = plugin.app.vault.adapter;
		this.rollback = `${directory}/previous-settings.json`;
		this.primary = `${directory}/data.json`;
		this.initial = `${directory}/initial-settings.tmp`;
	}

	load(): Promise<Saved> {
		return this.locked(async () => {
			this.previous = undefined;
			let raw = await this.read(this.primary);
			const rollback = await this.read(this.rollback);
			const initial = await this.read(this.initial);
			const pending = pendingWrite(rollback);
			let saved = snapshot(raw);
			// A parseable tear can retain either transaction ID. Check both
			// sides, never overwrite a different writer's complete snapshot.
			if (saved && pending) {
				const previous = snapshot(pending.previous);
				if (!previous) throw new SettingsWriteError();
				if (pending.write === saved.isomiteWrite) {
					if (pending.checksum !== await checksum(JSON.stringify(saved))) saved = undefined;
				} else if (previous.isomiteWrite && previous.isomiteWrite === saved.isomiteWrite) {
					if (JSON.stringify(previous) !== JSON.stringify(saved)) saved = undefined;
				} else if (!saved.isomiteWrite && (previous.encryptedSyncJournal !== saved.encryptedSyncJournal ||
					previous.encryptedSyncBaseline !== saved.encryptedSyncBaseline)) {
					// Without a writer ID it could be a newer legacy publication.
					// Keep both records rather than guessing which one to erase.
					throw new SettingsWriteError();
				}
			}
			if (saved?.isomiteWrite && snapshot(initial)?.isomiteWrite === saved.isomiteWrite && initial !== raw) saved = undefined;
			if (!saved && (raw !== null || rollback !== null)) {
				// Older rollback files contain the unwrapped settings. On first
				// installation the verified copy source is itself the recovery file.
				const restore = pending?.previous ?? rollback ?? initial;
				saved = snapshot(restore);
				if (!saved || restore === null) throw new SettingsWriteError();
				await this.publish(raw, restore);
				raw = restore;
			}
			this.previous = raw;
			if (rollback !== null) await this.cleanUp(this.rollback);
			if (initial !== null) await this.cleanUp(this.initial);
			if (saved) delete saved.isomiteWrite;
			return saved ?? {};
		});
	}

	save(next: Saved): Promise<void> {
		return this.locked(async () => {
			const previous = this.previous;
			if (previous === undefined || await this.read(this.primary) !== previous) throw new SettingsWriteError();
			// Another instance may have created and then lost its primary while
			// this instance still remembers an empty directory.
			if (previous === null && await this.adapter.exists(this.rollback)) throw new SettingsWriteError();
			const write = crypto.randomUUID();
			const raw = JSON.stringify({ isomiteWrite: write, ...next });
			const data = snapshot(raw);
			if (!data || data.isomiteWrite !== write) throw new SettingsWriteError();
			// Only credentials already present on disk may survive legacy migration.
			const old = snapshot(previous);
			for (const field of credentials) {
				const archived = data.previousCredentials?.[field];
				if (data[field] && data[field] !== old?.[field]) throw new SettingsWriteError();
				if (archived && archived !== old?.[field] && archived !== old?.previousCredentials?.[field]) throw new SettingsWriteError();
			}
			if (previous !== null) {
				await this.stage(this.rollback, JSON.stringify({ previous, write, checksum: await checksum(raw) }));
			}
			await this.publish(previous, raw);
			this.previous = raw;
			if (previous !== null) await this.cleanUp(this.rollback);
		});
	}

	/** Hold ownership through local application and cleanup. A reloaded instance
	 * must not replay the previous instance's snapshot after waiting for it. */
	withSyncLock<T>(sync: () => Promise<T>): Promise<T> {
		return this.exclusive(syncQueue, async () => {
			await this.locked(async () => {
				if (this.previous === undefined || await this.read(this.primary) !== this.previous) throw new SettingsWriteError();
			});
			return sync();
		});
	}

	private async locked<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await this.exclusive(settingsQueue, run);
		} catch {
			// Adapter errors can contain the text being written.
			throw new SettingsWriteError();
		}
	}

	private async exclusive<T>(key: keyof QueueHost, run: () => Promise<T>): Promise<T> {
		if (typeof navigator !== "undefined" && typeof navigator.locks?.request === "function") {
			const name = `${String(key)}:${this.plugin.app.vault.getName()}:${this.primary}`;
			return await navigator.locks.request(name, run);
		}
		const host = (key === settingsQueue && typeof window !== "undefined" ? window : this.adapter) as QueueHost;
		const result = (host[key] ?? Promise.resolve()).then(run);
		host[key] = result.then(() => undefined, () => undefined);
		return result;
	}

	private async read(path: string): Promise<string | null> {
		if (await this.adapter.exists(path) === false) return null;
		const raw = await this.adapter.read(path);
		if (typeof raw !== "string") throw new SettingsWriteError();
		return raw;
	}

	private async stage(path: string, raw: string): Promise<void> {
		await this.adapter.write(path, raw);
		if (await this.adapter.read(path) !== raw) throw new SettingsWriteError();
	}

	private async publish(expected: string | null, raw: string): Promise<void> {
		if (expected === null) {
			await this.stage(this.initial, raw);
			// Unlike write, copy fails if a competing writer created the file.
			await this.adapter.copy(this.initial, this.primary);
		} else {
			await this.adapter.process(this.primary, (current) => {
				if (current !== expected) throw new SettingsWriteError();
				return raw;
			});
		}
		if (await this.adapter.read(this.primary) !== raw) throw new SettingsWriteError();
		if (expected === null) await this.cleanUp(this.initial);
	}

	private async cleanUp(path: string): Promise<void> {
		try {
			await this.adapter.remove(path);
			if (!await this.adapter.exists(path)) {
				this.leftovers.delete(path);
				return;
			}
		} catch { /* Cleanup cannot undo a verified publication. */ }
		this.leftovers.add(path);
	}

	get cleanupWarning(): string | undefined {
		if (this.leftovers.size) {
			return `Isomite could not verify removal of ${[...this.leftovers].join(", ")}. These recovery files may still contain plaintext credentials. Check write access and restart Obsidian.`;
		}
	}
}

async function checksum(raw: string): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function parse(raw: string | null): Record<string, unknown> | undefined {
	if (raw === null) return;
	try {
		const value: unknown = JSON.parse(raw);
		if (object(value)) return value;
	} catch { /* A torn write may not be valid JSON. */ }
}

function pendingWrite(raw: string | null) {
	const record = parse(raw);
	if (!record) return;
	const { write, previous, checksum } = record;
	if (typeof write === "string" && typeof previous === "string" && typeof checksum === "string" && /^[a-zA-Z0-9+/]{43}=$/.test(checksum)) {
		return { write, previous, checksum };
	}
}

function snapshot(raw: string | null): Snapshot | undefined {
	const s = parse(raw);
	if (!s || typeof s.endpoint !== "string" || typeof s.bucket !== "string") return;
	// 0.1 stored just the endpoint, bucket and token. Later versions added
	// fields incrementally; the current format always writes the full sync state.
	const modern = s.scopeVersion !== undefined || s.secretRefs !== undefined;
	if (s.secretRefs === undefined && (typeof s.accessKeyId !== "string" || typeof s.secretAccessKey !== "string")) return;
	if (s.scopeVersion !== undefined && s.scopeVersion !== 1) return;
	if ((modern || s.setupMode !== undefined) && s.setupMode !== "initialize" && s.setupMode !== "pair") return;
	for (const key of [...credentials, "isomiteWrite", "lastSuccessfulSync"]) {
		if (s[key] !== undefined && typeof s[key] !== "string") return;
	}
	for (const key of ["deviceId", "deviceName", "vaultId", "encryptedSyncBaseline", "encryptedSyncJournal"]) {
		if ((modern || s[key] !== undefined) && typeof s[key] !== "string") return;
	}
	for (const key of ["encryptionVerified", "ignorePatternsDirty", "syncOnStartup", "syncOnSave"]) {
		if ((modern || s[key] !== undefined) && typeof s[key] !== "boolean") return;
	}
	if (s.secretBackupPending !== undefined && typeof s.secretBackupPending !== "boolean") return;
	for (const fields of [s.secretRefs, s.previousSecretRefs, s.previousCredentials]) {
		if (fields !== undefined && (!object(fields) || Object.entries(fields).some(([key, value]) =>
			!credentials.some(field => field === key) || typeof value !== "string"))) return;
	}
	if (modern && !s.customIgnorePatterns) return;
	for (const list of [s.customIgnorePatterns, s.confirmedIgnorePatterns]) {
		if (list !== undefined && (!Array.isArray(list) || list.some(value => typeof value !== "string"))) return;
	}
	const first = s.firstUpload;
	if (first !== undefined && (!object(first) || typeof first.endpoint !== "string" || typeof first.bucket !== "string" || typeof first.vaultId !== "string")) return;
	return s;
}

export class SettingsWriteError extends SetupError {
	constructor() {
		super("Isomite could not verify its settings on disk. Keep the plugin folder intact. Check free space and write access, then restart Obsidian before syncing.");
	}
}
