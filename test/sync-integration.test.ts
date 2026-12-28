import type { App, PluginManifest } from "obsidian";
import { unzipSync } from "fflate";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import IsomitePlugin from "../main";
import { initializeOrVerifyEncryption } from "../src/crypto/bucket-encryption";
import { encodeLocalBaseline, encodeLocalJournal, decodeLocalBaseline, decodeLocalJournal } from "../src/sync/local-state";
import { RevisionStore } from "../src/sync/revision-store";
import { exportRecoveryKey, importRecoveryKey, keyedContentHash } from "../src/crypto/crypto";
import { R2Client, R2Transport } from "../src/r2/r2-client";
import { IsomiteSettings, IsomiteSettingTab } from "../src/settings";
import { SCOPE_GROUPS } from "../src/sync/ignore";
import { createPairingCode } from "../src/sync/pairing";
import { RecoverVaultModal } from "../src/sync/recovery-modal";
import { SyncReviewModal } from "../src/sync/review-modal";
import { SyncPlan } from "../src/sync/types";
import { memoryTransport } from "./memory-r2";
import { Notice } from "./obsidian";

const credentials = {
	endpoint: "https://synthetic.r2.cloudflarestorage.com", bucket: "vault",
	accessKeyId: "test-id", secretAccessKey: "test-secret",
};
const network = vi.hoisted(() => vi.fn<R2Transport>());
vi.mock("../src/r2/obsidian-request", () => ({ obsidianR2Transport: network }));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const dir = ".vault-config";
let recovery: string;
let metadata: { body: Uint8Array; etag: string };
let remote: ReturnType<typeof memoryTransport>;
let reviews: SyncPlan[];
let approve: boolean;
let afterReview: (() => void) | undefined;

class Device {
	private clock = 1_770_000_000_000;
	readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
	private readonly folders = new Set<string>();
	readonly secrets = new Map<string, string>();
	pluginDir = dir + "/plugins/isomite";
	get dataPath(): string { return this.pluginDir + "/data.json"; }
	saved: Partial<IsomiteSettings> = { ...credentials };
	corruptSettings?: string;
	beforeSettingsWrite?: (data: Partial<IsomiteSettings>) => "drop" | "tear" | undefined;

	private storeSettings(raw: string): void {
		const data = JSON.parse(raw) as Partial<IsomiteSettings>;
		if (this.failFinalSave && data.encryptedSyncBaseline && !data.encryptedSyncJournal) throw new Error("Disk full");
		const fault = this.beforeSettingsWrite?.(data);
		if (fault === "drop") return;
		this.corruptSettings = fault === "tear" ? "{" : undefined;
		if (!fault) this.saved = data;
		this.settingsWrites++;
	}
	plugin!: IsomitePlugin;
	reads = 0;
	fileStats = 0;
	private events = new Map<string, (file: { path: string }) => void>();
	journalBytes = 0;
	settingsWrites = 0;
	failFinalSave = false;
	failWrite?: string;
	failCursor = false;

	put(path: string, data: string | Uint8Array): void {
		const bytes = typeof data === "string" ? encoder.encode(data) : data;
		for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) this.folders.add(path.slice(0, i));
		this.files.set(path, { bytes: bytes.slice(), mtime: ++this.clock });
	}

	text(path: string): string | undefined {
		const file = this.files.get(path);
		return file && decoder.decode(file.bytes);
	}

	adapter = {
		list: async (folder: string) => {
			const prefix = folder ? `${folder}/` : "";
			const files = [], folders = new Set<string>();
			for (const path of this.files.keys()) {
				if (!path.startsWith(prefix)) continue;
				const slash = path.indexOf("/", prefix.length);
				if (slash === -1) files.push(path);
				else folders.add(path.substring(0, slash));
			}
			return { files, folders: [...folders] };
		},
		exists: async (path: string) => path === this.dataPath || this.files.has(path) || this.folders.has(path),
		mkdir: async (path: string) => { this.folders.add(path); },
		stat: async (path: string) => {
			const file = this.files.get(path);
			if (file) {
				if (!path.startsWith(".")) this.fileStats++;
				return { type: "file", size: file.bytes.length, mtime: file.mtime, ctime: file.mtime };
			}
			return this.folders.has(path) ? { type: "folder", mtime: 1, ctime: 1, size: 0 } : null;
		},
		read: async (path: string) => path === this.dataPath ? this.corruptSettings ?? JSON.stringify(this.saved) : this.text(path),
		write: async (path: string, value: string) => {
			if (path === this.dataPath) return this.storeSettings(value);
			if (path.includes("/plan-")) this.journalBytes += value.length;
			this.put(path, value);
		},
		readBinary: async (path: string) => {
			if (!path.startsWith(".")) this.reads++;
			return this.files.get(path)!.bytes.slice().buffer;
		},
		writeBinary: async (path: string, data: ArrayBuffer) => {
			if (path.includes("/plan-")) {
				if (this.failCursor) throw new Error("Interrupted cursor write");
				this.journalBytes += data.byteLength;
			}
			if (path === this.failWrite) throw new Error("Interrupted write");
			this.put(path, new Uint8Array(data));
		},
		process: async (path: string, update: (current: string) => string) => {
			if (path === this.failWrite) throw new Error("Interrupted write");
			const value = update((await this.adapter.read(path))!);
			if (path === this.dataPath) this.storeSettings(value);
			else this.put(path, value);
			return value;
		},
		appendBinary: async (path: string, data: ArrayBuffer) => {
			const previous = this.files.get(path)!.bytes;
			const next = new Uint8Array(previous.length + data.byteLength);
			next.set(previous);
			next.set(new Uint8Array(data), previous.length);
			this.put(path, next);
		},
		copy: async (path: string, target: string) => {
			if (target === this.failWrite || this.files.has(target)) throw new Error("Copy failed");
			if (target === this.dataPath) return this.storeSettings(this.text(path)!);
			this.put(target, this.files.get(path)!.bytes);
		},
		rename: async (path: string, target: string) => {
			this.put(target, this.files.get(path)!.bytes);
			this.files.delete(path);
		},
		remove: async (path: string) => { this.files.delete(path); },
		rmdir: async (path: string) => { this.folders.delete(path); },
		trashLocal: async (path: string) => {
			const base = ".trash/" + path.split("/").pop()!;
			let target = base;
			for (let i = 2; this.files.has(target); i++) target = base + i;
			await this.adapter.rename(path, target);
		},
	};

	async restart(): Promise<void> {
		const plugin = new IsomitePlugin({} as App, {} as PluginManifest);
		const element = { setText() {}, setAttribute() {}, toggleClass() {} };
		Object.assign(plugin, {
			manifest: { dir: this.pluginDir },
			app: {
				secretStorage: {
					getSecret: (key: string) => this.secrets.get(key) ?? null,
					setSecret: (key: string, value: string) => this.secrets.set(key, value),
				},
				workspace: { layoutReady: true, onLayoutReady: (ready: () => void) => ready() },
				vault: {
					adapter: this.adapter, configDir: dir, getName: () => "Test",
					on: (event: string, cb: (file: { path: string }) => void) => this.events.set(event, cb),
					getFiles: () => [...this.files].filter(([path]) => !path.startsWith(".")).map(([path, file]) =>
						({ path, stat: { size: file.bytes.length, mtime: file.mtime } })),
				},
			},
			loadData: async () => this.corruptSettings ? undefined : structuredClone(this.saved),
			saveData: async (data: Partial<IsomiteSettings>) => { this.storeSettings(JSON.stringify(data)); },
			registerEvent() {}, addSettingTab() {}, addRibbonIcon: () => element, addStatusBarItem: () => element, addCommand() {},
		});
		this.plugin = plugin;
		await plugin.onload();
	}

	async pair(other: Device): Promise<void> {
		await this.restart();
		await this.plugin.importPairingCode(createPairingCode({
			...credentials, vaultId: other.plugin.settings.vaultId, encryption: { type: "recoveryKey", value: recovery },
		}));
	}

	folderChanged(path: string): void {
		const folder = { path, children: [] };
		this.events.get("modify")!(folder);
	}

	editWithSameTimestamp(path: string, text: string): void {
		this.files.get(path)!.bytes = encoder.encode(text);
		this.events.get("modify")!({ path });
	}

	async sync(automatic = false): Promise<void> {
		await this.plugin.reviewAndSync(automatic);
	}
}

async function first(files: Record<string, string>): Promise<Device> {
	const device = new Device();
	await device.restart();
	await device.plugin.importAndVerifyRecoveryKey(recovery);
	for (const [path, value] of Object.entries(files)) device.put(path, value);
	await device.sync();
	expect(device.saved.encryptedSyncBaseline, Notice.messages.at(-1)).toMatch(/^base:/);
	expect(device.saved.encryptedSyncJournal).toBe("");
	return device;
}

beforeAll(async () => {
	const bucket = memoryTransport();
	const keys = await initializeOrVerifyEncryption(new R2Client(credentials, bucket.transport), "synthetic");
	metadata = bucket.objects.get("_isomite/encryption-v1.json")!;
	recovery = await exportRecoveryKey(keys);
});

beforeEach(() => {
	remote = memoryTransport();
	remote.objects.set("_isomite/encryption-v1.json", metadata);
	network.mockReset().mockImplementation(remote.transport);
	reviews = [];
	approve = true;
	afterReview = undefined;
	Notice.messages = [];
	vi.spyOn(SyncReviewModal.prototype, "openAndWait").mockImplementation(async function (this: SyncReviewModal) {
		reviews.push((this as unknown as { plan: SyncPlan }).plan);
		afterReview?.();
		return { approved: approve, decisions: [] };
	});
});
afterEach(() => vi.restoreAllMocks());

describe("synced devices through the plugin entry point", () => {
	it.each(["plan", "baseline"])("detects a silently dropped settings write for the %s before retiring previous state", async (phase) => {
		const a = await first({ "Note.md": "before" });
		const old = a.saved.encryptedSyncBaseline!;
		const head = remote.objects.get("_isomite/head-v1");
		a.beforeSettingsWrite = (data) => (phase === "plan" ? data.encryptedSyncJournal : data.encryptedSyncBaseline !== old) ? "drop" : undefined;
		a.put("Note.md", "after");
		await a.sync();
		expect(a.saved.encryptedSyncBaseline).toBe(old);
		expect(a.files.has(dir + "/plugins/isomite/" + old.replace(":", "-") + ".bin")).toBe(true);
		if (phase === "plan") expect(remote.objects.get("_isomite/head-v1")).toBe(head);
		else expect(a.saved.encryptedSyncJournal).toMatch(/^plan:/);
		expect(a.plugin.getSyncStatus()).not.toContain("Applied");
		a.beforeSettingsWrite = undefined;
		await a.restart();
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toBe("");
		expect(a.saved.encryptedSyncBaseline).not.toBe(old);
		expect(a.text("Note.md")).toBe("after");
	});

	it("does not delete the last legacy credentials when secret storage only updated memory", async () => {
		const a = new Device();
		a.saved = { ...credentials, importedRecoveryKey: recovery, encryptionVerified: true };
		await a.restart();
		await a.plugin.saveSettings();
		expect(a.saved.secretRefs?.importedRecoveryKey).toBeTruthy();
		a.secrets.clear();
		await a.restart();
		expect(a.plugin.settings.importedRecoveryKey).toBe(recovery);
		expect(a.plugin.settings.secretAccessKey).toBe(credentials.secretAccessKey);
	});

	it("keeps the original credentials through reload, interrupted confirmation and successful retry", async () => {
		const a = await first({ "A.md": "saved" });
		await a.restart();
		expect(a.plugin.migrationPending()).toBe(true);
		expect(a.saved.secretAccessKey).toBe(credentials.secretAccessKey);
		const refs = a.saved.secretRefs;
		a.beforeSettingsWrite = () => "drop";
		await expect(a.plugin.confirmCredentialBackup()).rejects.toThrow();
		expect(a.plugin.migrationPending()).toBe(true);
		expect(a.saved.secretAccessKey).toBe(credentials.secretAccessKey);
		a.beforeSettingsWrite = undefined;
		await a.restart();
		await a.plugin.confirmCredentialBackup();
		expect(a.saved.secretRefs).toEqual(refs);
		expect(JSON.stringify(a.saved)).not.toContain(credentials.secretAccessKey);
		await a.restart();
		expect(a.plugin.isSyncReady()).toBe(true);
		expect(a.plugin.migrationPending()).toBe(false);
	});

	it("warns if the host leaves old plaintext behind after backup confirmation", async () => {
		const a = await first({ "A.md": "saved" });
		const remove = a.adapter.remove;
		a.adapter.remove = async path => {
			if (!path.endsWith("/previous-settings.json")) await remove(path);
		};
		await a.plugin.confirmCredentialBackup();
		expect(JSON.stringify(a.saved)).not.toContain(credentials.secretAccessKey);
		expect(a.text(a.pluginDir + "/previous-settings.json")).toContain(credentials.secretAccessKey);
		expect(Notice.messages.at(-1)).toContain("plaintext credentials");
		expect(Notice.messages.at(-1)).toContain("previous-settings.json");
		a.adapter.remove = remove;
		await a.restart();
		expect(a.plugin.isSyncReady()).toBe(true);
		expect(a.text(a.pluginDir + "/previous-settings.json")).toBeUndefined();
	});

	it.each(["pair", "recover"])("retains an unpublished exclusion on %s without removing shared rules", async mode => {
		const a = await first({ "Shared.md": "visible" });
		await a.plugin.saveSettings({ customIgnorePatterns: [...a.plugin.settings.customIgnorePatterns, "Team/**"], ignorePatternsDirty: true });
		await a.sync();
		const b = new Device();
		await b.restart();
		await b.plugin.saveSettings({ customIgnorePatterns: ["Private/**"], ignorePatternsDirty: true });
		b.put("Private/Key.md", "local secret");
		b.put("Team/Key.md", "shared exclusion");
		if (mode === "pair") await b.pair(a);
		else {
			await b.plugin.importAndVerifyRecoveryKey(recovery);
			vi.spyOn(RecoverVaultModal.prototype, "confirm").mockResolvedValue(true);
			await b.plugin.recoverExistingVault();
		}
		expect(b.saved.customIgnorePatterns).toEqual(expect.arrayContaining(["Private/**", "Team/**"]));
		expect(b.saved.ignorePatternsDirty).toBe(true);
		await b.sync();
		expect(reviews.at(-1)!.entries.map(e => e.path)).toEqual(["Shared.md"]);
		expect(reviews.at(-1)!.ruleChanges?.added).toContain("Private/**");
		expect(b.saved.ignorePatternsDirty).toBe(false);
		const peer = new Device();
		await peer.pair(a);
		await peer.sync();
		expect(peer.text("Private/Key.md")).toBeUndefined();
	});

	it.each([true, false])("keeps changed remote scope pending after automatic checks and cancellation (baseline: %s)", async (paired) => {
		const a = await first({ "Shared.md": "visible" });
		const original = a.plugin.settings.customIgnorePatterns;
		await a.plugin.saveSettings({ customIgnorePatterns: [...original, "Private/**"], ignorePatternsDirty: true });
		await a.sync();
		const b = new Device();
		b.put("Shared.md", "visible");
		await b.pair(a);
		if (paired) await b.sync();
		const baseline = b.saved.encryptedSyncBaseline;
		await a.plugin.saveSettings({ customIgnorePatterns: original, ignorePatternsDirty: true });
		await a.sync();
		const head = remote.objects.get("_isomite/head-v1");
		await b.sync(true);
		expect(b.plugin.getSyncStatus()).toContain("pending");
		expect(b.saved.encryptedSyncBaseline).toBe(baseline);
		expect(b.saved.confirmedIgnorePatterns).toContain("Private/**");
		approve = false;
		await b.sync();
		expect(reviews.at(-1)?.ruleChanges?.removed).toContain("Private/**");
		b.put("Private/Note.md", "unsynced");
		await b.restart();
		await b.sync();
		expect(reviews.at(-1)?.ruleChanges?.includedPaths).toContain("Private/Note.md");
		expect(b.saved.confirmedIgnorePatterns).toContain("Private/**");
		b.files.delete("Private/Note.md");
		approve = true;
		await b.sync();
		expect(b.saved.confirmedIgnorePatterns).not.toContain("Private/**");
		expect(remote.objects.get("_isomite/head-v1")).toBe(head);
		const count = reviews.length;
		await b.sync();
		expect(reviews).toHaveLength(count);
	});

	it("unlocks scope editing for an empty cancelled legacy setup only after verifying the bucket", async () => {
		const a = new Device();
		a.saved = { ...credentials, importedRecoveryKey: recovery, encryptionVerified: true, vaultId: "vault-oldsetup1",
			customIgnorePatterns: ["**"], ignorePatternsDirty: true };
		a.put("Note.md", "first");
		await a.restart();
		remote.objects.set("another-file", metadata);
		await a.sync();
		expect(a.plugin.canEditRules()).toBe(false);
		remote.objects.delete("another-file");
		await a.sync(true);
		expect(a.plugin.canEditRules()).toBe(false);
		await a.sync();
		expect(a.plugin.canEditRules()).toBe(true);
		expect(a.saved.customIgnorePatterns).toContain("**");
		const tab = new IsomiteSettingTab(a.plugin.app, a.plugin);
		Object.assign(tab, { update() {}, refreshDomState() {} });
		await tab.setControlValue("customIgnorePatternsText", "");
		await a.sync();
		expect(a.saved.encryptedSyncBaseline).toMatch(/^base:/);
	});

	it("persists overlapping scope edits without restoring options after a failed save", async () => {
		const a = await first({ "A.md": "note" });
		const tab = new IsomiteSettingTab(a.plugin.app, a.plugin);
		Object.assign(tab, { update() {}, refreshDomState() {} });
		await Promise.all([tab.setControlValue("scope:0", true), tab.setControlValue("scope:1", true)]);
		expect(tab.getControlValue("scope:0")).toBe(true);
		expect(tab.getControlValue("scope:1")).toBe(true);
		let once = true;
		a.beforeSettingsWrite = () => {
			if (once) { once = false; throw new Error("Disk full"); }
			return undefined;
		};
		await Promise.all([tab.setControlValue("scope:2", true), tab.setControlValue("deviceName", "Laptop")]);
		expect(tab.getControlValue("scope:2")).toBe(false);
		expect(a.saved.deviceName).toBe("Laptop");
		expect(a.saved.customIgnorePatterns).toEqual(a.plugin.settings.customIgnorePatterns);
	});

	it("rehashes descendants when only a folder event is delivered", async () => {
		const a = await first({ "Folder/Note.md": "base" });
		a.files.get("Folder/Note.md")!.bytes = encoder.encode("late");
		a.folderChanged("Folder");
		await a.sync(true);
		expect(a.plugin.getSyncStatus()).toContain("1 pending");
		await a.sync();
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Folder/Note.md")).toBe("late");
	});

	it("keeps a missing reference after a failed replacement and an unrelated settings save", async () => {
		const a = await first({ "Note.md": "before" });
		const id = a.saved.secretRefs!.importedRecoveryKey!;
		a.secrets.delete(id);
		await a.restart();
		a.beforeSettingsWrite = () => { throw new Error("Disk full"); };
		await expect(a.plugin.importAndVerifyRecoveryKey(recovery)).rejects.toThrow();
		a.beforeSettingsWrite = undefined;
		a.plugin.settings.deviceName = "Office";
		await a.plugin.saveSettings();
		expect(a.saved.secretRefs!.importedRecoveryKey).toBe(id);
	});

	it("protects plugin data and dotfiles when upgrading a pre-sync exclusion draft", async () => {
		const a = new Device();
		a.saved = { ...credentials, importedRecoveryKey: recovery, encryptionVerified: true,
			customIgnorePatterns: ["Private/**"], ignorePatternsDirty: true };
		a.put("Note.md", "allowed");
		a.put("Private/Note.md", "private");
		a.put(".env", "secret");
		a.put(dir + "/plugins/other/data.json", "secret");
		await a.restart();
		await a.sync();
		expect(reviews[0].entries.map((e) => e.path)).toEqual(["Note.md"]);
		expect(a.saved.customIgnorePatterns).toContain("Private/**");
	});

	it("rehashes restored files with the same timestamp on the first check after restart", async () => {
		const a = await first({ "Note.md": "base" });
		a.files.get("Note.md")!.bytes = encoder.encode("late");
		await a.restart();
		await a.sync(true);
		expect(a.plugin.getSyncStatus()).toContain("1 pending");
		await a.sync();
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Note.md")).toBe("late");
	});

	it.each(["normal", "resumed"])("preserves an autosave at the last instant of a %s replacement", async (mode) => {
		const a = await first({ "Note.md": "base" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("Note.md", "remote");
		await a.sync();
		if (mode === "resumed") {
			b.failWrite = "Note.md";
			await b.sync();
			b.failWrite = undefined;
			await b.restart();
		}
		const process = b.adapter.process;
		const write = b.adapter.writeBinary;
		let injected = false;
		function save(path: string) {
			if (path !== "Note.md" || injected) return;
			injected = true;
			b.editWithSameTimestamp(path, "late");
		}
		b.adapter.process = async (p, update) => { save(p); return process(p, update); };
		b.adapter.writeBinary = async (p, bytes) => { save(p); return write(p, bytes); };
		await b.sync();
		expect(injected).toBe(true);
		if (b.saved.encryptedSyncJournal) {
			expect(b.text("Note.md")).toBe("late");
			await b.restart();
			await b.sync();
		}
		expect(b.text("Note.md")).toBe("remote");
		const copies = [...b.files.keys()].filter((p) => p.startsWith("Note (recovery conflict"));
		expect(copies.map((p) => b.text(p))).toEqual(["late"]);
		await b.sync();
		await a.sync();
		expect(a.text(copies[0])).toBe("late");
	});

	it("recovers the last verified plan after a torn final settings write", async () => {
		const a = await first({ "Note.md": "one" });
		a.beforeSettingsWrite = (data) => data.encryptedSyncJournal ? undefined : "tear";
		a.put("Note.md", "two");
		await a.sync();
		expect(a.plugin.getSyncStatus()).not.toContain("Applied");
		a.beforeSettingsWrite = undefined;
		await a.restart();
		expect(a.saved.encryptedSyncJournal).toMatch(/^plan:/);
		const head = remote.objects.get("_isomite/head-v1");
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toBe("");
		expect(remote.objects.get("_isomite/head-v1")).toBe(head);
	});

	it("does not enable an unsaved option or widen scope if settings persistence fails", async () => {
		const a = await first({ "Note.md": "first" });
		const tab = new IsomiteSettingTab(a.plugin.app, a.plugin);
		Object.assign(tab, { update() {}, refreshDomState() {} });
		const scope = [...a.plugin.settings.customIgnorePatterns];
		a.beforeSettingsWrite = () => { throw new Error("Full"); };
		await tab.setControlValue("syncOnSave", true);
		await tab.setControlValue("scope:1", true);
		expect(a.plugin.settings.syncOnSave).toBe(false);
		expect(a.plugin.settings.customIgnorePatterns).toEqual(scope);
		expect(a.plugin.settings.ignorePatternsDirty).toBe(false);
	});

	it("detects missed same-metadata edits through the full verification command", async () => {
		const a = await first({ "Note.md": "base" });
		a.files.get("Note.md")!.bytes = encoder.encode("late");
		await a.plugin.reviewAndSync(false, true);
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Note.md")).toBe("late");
	});

	it("rejects false local deletions if a missing stat and listing contradict exists", async () => {
		const a = await first({ "Note.md": "base" });
		const head = remote.objects.get("_isomite/head-v1");
		const list = a.adapter.list, stat = a.adapter.stat;
		a.adapter.list = async (path) => {
			const result = await list(path);
			result.files = result.files.filter(p => p !== "Note.md");
			return result;
		};
		a.adapter.stat = async (path) => path === "Note.md" ? null : stat(path);
		await a.sync();
		expect(remote.objects.get("_isomite/head-v1")).toBe(head);
		expect(a.text("Note.md")).toBe("base");
	});

	it.each(["replace", "trash", "crash after move", "crash after cursor"])(
		"preserves a last-instant binary edit during %s", async (mode) => {
			const a = await first({ "File.bin": "a\0b" });
			const b = new Device();
			await b.pair(a);
			await b.sync();
			const replacing = mode === "replace";
			if (replacing) a.put("File.bin", "c\0d");
			else a.files.delete("File.bin");
			await a.sync();
			let injected = false;
			const rename = b.adapter.rename;
			b.adapter.rename = async (source, destination) => {
				if (source === "File.bin") {
					injected = true;
					b.editWithSameTimestamp(source, "x\0y");
					await rename(source, destination);
					if (mode === "crash after move") throw new Error("Interrupted");
				} else await rename(source, destination);
			};
			const trash = b.adapter.trashLocal;
			if (mode === "crash after cursor") b.adapter.trashLocal = async () => { throw new Error("Interrupted"); };
			await b.sync();
			expect(injected).toBe(true);
			if (mode.startsWith("crash")) {
				expect(b.saved.encryptedSyncJournal).toBeTruthy();
				b.adapter.trashLocal = trash;
				b.adapter.rename = rename;
				b.put("File.bin", "new unrelated file");
				await b.restart();
				await b.sync();
				expect(b.text("File.bin")).toBe("new unrelated file");
			} else expect(b.text("File.bin")).toBe(replacing ? "c\0d" : undefined);
			expect(b.saved.encryptedSyncJournal).toBe("");
			const copies = [...b.files.keys()].filter(path => path.startsWith("File (recovery conflict"));
			expect(copies.map(path => b.text(path))).toEqual(["x\0y"]);
			expect(b.plugin.getSyncStatus()).toContain(copies[0]);
			expect([...b.files.keys()].some(path => path.includes("/.apply-"))).toBe(false);
		}
	);

	it("can replace a note when the host's text decoder strips its BOM", async () => {
		const a = await first({ "Note.md": "\ufeffbefore" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("Note.md", "after");
		await a.sync();
		await b.sync();
		expect(b.text("Note.md")).toBe("after");
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it.each(["read", "exists", "corrupt", "missing"])("never repeats trash after a cursor %s failure", async (fault) => {
		const a = await first({ "A.md": "old" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.files.delete("A.md");
		a.put("B.md", "after");
		await a.sync();
		b.failWrite = "B.md";
		await b.sync();
		const ref = b.saved.encryptedSyncJournal!;
		const newest = [...b.files.keys()].find(p => p.endsWith(".bin.1"))!;
		expect(newest).toBeTruthy();
		b.put("A.md", "old");
		b.failWrite = undefined;
		const read = b.adapter.readBinary, exists = b.adapter.exists;
		if (fault === "read") b.adapter.readBinary = async p => {
			if (p === newest) throw new Error("Unavailable");
			return read(p);
		};
		if (fault === "exists") b.adapter.exists = async p => {
			if (p === newest) throw new Error("Unavailable");
			return exists(p);
		};
		if (fault === "corrupt") b.put(newest, Uint8Array.of(1));
		if (fault === "missing") b.files.delete(newest);
		await b.restart();
		await b.sync();
		expect(b.text("A.md")).toBe("old");
		if (fault === "read" || fault === "exists") {
			expect(b.saved.encryptedSyncJournal).toBe(ref);
			expect(b.text("B.md")).toBeUndefined();
			b.adapter.readBinary = read;
			b.adapter.exists = exists;
			await b.sync();
		}
		expect(b.text("A.md")).toBe("old");
		expect(b.text("B.md")).toBe("after");
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it.each(["torn", "missing"])("recovers a %s first committed marker only after checking R2", async (fault) => {
		const a = await first({ "A.md": "base" });
		const write = a.adapter.writeBinary;
		a.adapter.writeBinary = async (path, data) => {
			if (!path.endsWith(".bin.0")) return write(path, data);
			if (fault === "torn") return write(path, data.slice(0, 2));
			throw new Error("Interrupted");
		};
		a.put("A.md", "new");
		await a.sync();
		const head = remote.objects.get("_isomite/head-v1");
		expect(a.saved.encryptedSyncJournal).toBeTruthy();
		a.adapter.writeBinary = write;
		await a.restart();
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toBe("");
		expect(remote.objects.get("_isomite/head-v1")).toBe(head);
		expect(reviews).toHaveLength(2);
	});

	it.each(["before", "after"])("recovers an interrupted deletion %s capture with one damaged cursor", async (when) => {
		const a = await first({ "A.md": "base", "B.md": "old" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("A.md", "new");
		a.files.delete("B.md");
		await a.sync();
		const rename = b.adapter.rename;
		b.adapter.rename = async (from, to) => {
			if (from !== "B.md") return rename(from, to);
			if (when === "after") {
				b.put(from, "late edit");
				await rename(from, to);
			}
			throw new Error("Interrupted");
		};
		await b.sync();
		expect(b.text("A.md")).toBe("new");
		const slot = when === "before" ? ".bin.0" : ".bin.1";
		b.put([...b.files.keys()].find(path => path.endsWith(slot))!, Uint8Array.of(1));
		b.adapter.rename = rename;
		await b.restart();
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.text("B.md")).toBeUndefined();
		expect([...b.files.keys()].some(p => p.includes("/.apply-"))).toBe(false);
		const copies = [...b.files.keys()].filter(path => path.startsWith("B (recovery conflict"));
		expect(copies.map(path => b.text(path))).toEqual(when === "before" ? [] : ["late edit"]);
		expect(b.text(".trash/B.md")).toBe(when === "before" ? "old" : "late edit");
	});

	it.each(["racing create", "interrupted copy", "torn repair intent", "damaged repair intent", "second interruption"])("protects a completed download during repair: %s", async (fault) => {
		const a = await first({ "A.md": "complete original", "B.md": "last" });
		const b = new Device();
		await b.pair(a);
		b.failWrite = "B.md";
		await b.sync();
		expect(b.text("A.md")).toBe("complete original");
		b.files.delete("A.md");
		b.failWrite = undefined;
		await b.restart();
		if (fault === "racing create") {
			let once = true;
			network.mockImplementation(async (url, init) => {
				if (once && url.includes("/blobs/")) {
					once = false;
					b.put("A.md", "restored while offline");
				}
				return remote.transport(url, init);
			});
		} else {
			const write = b.adapter.writeBinary;
			if (fault === "second interruption") {
				b.adapter.writeBinary = async (path, data) => {
					if (path.endsWith(".repair-copy")) throw new Error("Second marker not saved");
					await write(path, data);
				};
				await b.sync();
				expect(b.text("A.md")).toBeUndefined();
				b.adapter.writeBinary = write;
				await b.restart();
			}
			if (fault === "torn repair intent") b.adapter.writeBinary = async (path, data) =>
				write(path, path.endsWith(".repair") ? data.slice(0, 1) : data);
			const copy = b.adapter.copy;
			b.adapter.copy = async (from, to) => {
				if (to !== "A.md") return copy(from, to);
				b.put(to, "co");
				throw new Error("Disk full");
			};
			await b.sync();
			expect(b.text("A.md")).toBe(fault === "torn repair intent" ? undefined : "co");
			expect(b.saved.encryptedSyncJournal).toBeTruthy();
			if (fault === "damaged repair intent" || fault === "second interruption") {
				expect([...b.files.keys()].some(path => path.endsWith(".repair-copy"))).toBe(true);
				b.put([...b.files.keys()].find(path => path.endsWith(".repair"))!, Uint8Array.of(1));
			}
			b.adapter.writeBinary = write;
			b.adapter.copy = copy;
			await b.restart();
		}
		await b.sync();
		expect(b.text("A.md")).toBe(fault === "racing create" ? "restored while offline" : "complete original");
		expect(b.text("B.md")).toBe("last");
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect([...b.files.keys()].some(path => path.includes(".bin.repair"))).toBe(false);
		await b.sync();
		await a.sync();
		expect(a.text("A.md")).toBe(b.text("A.md"));
	});

	it("keeps a draft restored between a completed merge and an interrupted repair", async () => {
		const a = await first({ "A.md": "one\ntwo\nthree\nfour\n" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("A.md", "remote\ntwo\nthree\nfour\n");
		a.put("B.md", "last");
		await a.sync();
		const draft = "one\ntwo\nthree\nlocal\n";
		b.put("A.md", draft);
		b.failWrite = "B.md";
		await b.sync();
		const merged = "remote\ntwo\nthree\nlocal\n";
		expect(b.text("A.md")).toBe(merged);
		b.files.delete("A.md");
		const copy = b.adapter.copy;
		b.adapter.copy = async (source, target) => {
			if (target === "A.md") b.put(target, draft);
			await copy(source, target);
		};
		await b.restart();
		await b.sync();
		expect(b.text("A.md")).toBe(draft);
		expect(b.saved.encryptedSyncJournal).toBeTruthy();
		b.adapter.copy = copy;
		b.failWrite = undefined;
		await b.restart();
		await b.sync();
		expect(b.text("A.md")).toBe(merged);
		const copies = [...b.files.keys()].filter(p => p.startsWith("A (recovery conflict"));
		expect(copies.map(p => b.text(p))).toEqual([draft]);
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it("stops the old instance at an apply boundary when reloaded during a download", async () => {
		const a = await first({ "A.md": "old" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.files.delete("A.md");
		a.put("B.md", "after");
		await a.sync();
		let resume!: () => void, paused!: () => void;
		const block = new Promise<void>(resolve => { resume = resolve; });
		const started = new Promise<void>(resolve => { paused = resolve; });
		network.mockImplementation(async (url, init) => {
			if (url.includes("/blobs/")) { paused(); await block; }
			return remote.transport(url, init);
		});
		const pending = b.sync();
		await started;
		vi.stubGlobal("window", { clearTimeout });
		try { b.plugin.onunload(); } finally { vi.unstubAllGlobals(); }
		await b.restart();
		network.mockImplementation(remote.transport);
		const oldRename = b.adapter.rename;
		const owner = b.plugin;
		const phases: boolean[] = [];
		b.adapter.rename = async (path, to) => {
			if (path === "A.md") phases.push(owner.isSyncBusy());
			return oldRename(path, to);
		};
		resume();
		await pending;
		expect(b.text("A.md")).toBe("old");
		expect(b.saved.encryptedSyncJournal).toBeTruthy();
		await b.sync();
		expect(phases).toEqual([true]);
		expect(b.text("B.md")).toBe("after");
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it("keeps both versions of a long Unicode name with a portable conflict suffix", async () => {
		const name = "長".repeat(80) + ".md";
		const a = await first({ [name]: "remote" });
		const b = new Device();
		b.put(name, "local");
		await b.pair(a);
		await b.sync();
		const copy = reviews.at(-1)!.entries[0].conflictCopyPath!;
		expect(encoder.encode(copy).length).toBeLessThanOrEqual(255);
		expect(copy).toContain(" (conflict ");
		expect(copy.endsWith(".md")).toBe(true);
		expect(b.text(name)).toBe("remote");
		expect(b.text(copy)).toBe("local");
		await a.sync();
		expect(a.text(copy)).toBe("local");
	});

	it("rejects a collision with an excluded parent before publishing anything", async () => {
		const a = await first({ "notes/New.md": "base" });
		const b = new Device();
		await b.pair(a);
		const head = remote.objects.get("_isomite/head-v1");
		b.put("Notes/.private", "private");
		b.put("Other.md", "unpublished");
		await b.sync();
		expect(remote.objects.get("_isomite/head-v1")).toBe(head);
		expect(b.text("notes/New.md")).toBeUndefined();
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(Notice.messages.at(-1)).toContain("collision");
	});

	it("keeps an alternate plugin directory out of backups and sync with all categories enabled", async () => {
		const a = new Device();
		a.pluginDir = dir + "/plugins/custom-install";
		a.put(a.dataPath, "synthetic private settings");
		a.put(a.pluginDir + "/main.js", "private plugin");
		a.put(".obsidian-mobile/plugins/isomite/data.json", "other installation");
		a.put(".obsidian-mobile/secrets.json", "other credentials");
		a.put("Archive/.vault-config/secrets.json", "archived credentials");
		a.put(dir + "/plugins/other/data.json", "allowed");
		a.put("Note.md", "first");
		await a.restart();
		await a.plugin.importAndVerifyRecoveryKey(recovery);
		a.plugin.settings.customIgnorePatterns = [];
		a.plugin.settings.ignorePatternsDirty = true;
		await a.sync();
		const expected = [dir + "/plugins/other/data.json", "Note.md"];
		expect(reviews[0].entries.map(e => e.path)).toEqual(expected);
		const zip = [...a.files.entries()].find(([path]) => path.endsWith(".zip"))!;
		expect(Object.keys(unzipSync(zip[1].bytes))).toEqual(expected);
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text(a.dataPath)).toBeUndefined();
		expect(b.text(expected[0])).toBe("allowed");
	});

	it("checks portable notes without touching excluded or nonportable names", async () => {
		const a = await first({ "Note.md": "before" });
		a.put(".cache/old:state.txt", "excluded");
		a.put("Project/AUX.md", "local only");
		a.put("Note.md", "after");
		await a.sync();
		expect(a.plugin.getSyncStatus()).toContain("AUX.md");
		expect(a.text("Project/AUX.md")).toBe("local only");
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Note.md")).toBe("after");
		expect(b.text("Project/AUX.md")).toBeUndefined();
	});

	it("checkpoints an identical pair and propagates edits, matching deletes and a subsequent restore", async () => {
		const a = await first({ "Note.md": "v1" });
		const b = new Device();
		b.put("Note.md", "v1");
		await b.pair(a);
		await b.sync();
		expect(b.saved.encryptedSyncBaseline).toMatch(/^base:/);
		b.put("Note.md", "v2");
		await b.sync();
		await a.sync();
		expect(a.text("Note.md")).toBe("v2");
		a.files.delete("Note.md");
		b.files.delete("Note.md");
		await a.sync();
		remote.requests.length = 0;
		await b.sync(true);
		expect(remote.requests.every((r) => r.init.method === "GET")).toBe(true);
		a.put("Note.md", "v2");
		await a.sync();
		await b.sync();
		expect(b.text("Note.md")).toBe("v2");
		const count = reviews.length;
		await b.sync();
		expect(reviews).toHaveLength(count);
	});

	it("preserves independent versions on the first pair and recovers from a lost head response once", async () => {
		const a = await first({ "Note.md": "remote" });
		const b = new Device();
		b.put("Note.md", "local");
		await b.pair(a);
		network.mockImplementation(async (url, init) => {
			const result = await remote.transport(url, init);
			if (url.endsWith("/head-v1") && init.method === "PUT") throw new Error("socket timeout");
			return result;
		});
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		const copy = reviews.at(-1)!.entries[0].conflictCopyPath!;
		expect(b.text("Note.md")).toBe("local");
		network.mockImplementation(remote.transport);
		await b.restart();
		await b.sync(true);
		expect(b.text(copy)).toBeUndefined();
		await b.sync();
		expect(b.text(copy)).toBe("local");
		expect(b.text("Note.md")).toBe("remote");
		await b.sync();
		expect(reviews).toHaveLength(2);
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it("does not bless a same-size edit while resuming or discard the plan before the baseline is saved", async () => {
		const a = await first({ "A.md": "same" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("B.md", "new");
		await a.sync();
		b.failWrite = "B.md";
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		b.put("A.md", "edit");
		b.failWrite = undefined;
		b.failFinalSave = true;
		await b.restart();
		await b.sync();
		expect(b.text("B.md")).toBe("new");
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		b.failFinalSave = false;
		await b.restart();
		await b.sync();
		await b.sync();
		await a.sync();
		expect(a.text("A.md")).toBe("edit");
	});

	it("keeps the previous progress slot when the committed marker cannot be saved", async () => {
		const a = await first({ "A.md": "same" });
		a.put("A.md", "new");
		a.failCursor = true;
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toMatch(/^plan:/);
		a.failCursor = false;
		await a.restart();
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toBe("");
		expect(reviews).toHaveLength(2);
	});

	it("resumes a legacy plan, survives a torn cursor and preserves an edit made after the crash", async () => {
		const a = await first({ "A.md": "one", "B.md": "two", "C.md": "three" });
		const b = new Device();
		await b.pair(a);
		b.failWrite = "C.md";
		await b.sync();
		const file = [...b.files.keys()].find((path) => path.endsWith(".bin.0"))!;
		expect(file).toBeTruthy();
		b.put(file, Uint8Array.of(8));
		b.put("B.md", "edited since the interruption");
		b.failWrite = undefined;
		await b.restart();
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.text("B.md")).toBe("two");
		expect(b.text("C.md")).toBe("three");
		const copy = [...b.files.keys()].find((path) => path.startsWith("B (recovery conflict"));
		expect(b.text(copy!)).toBe("edited since the interruption");
		const keys = await importRecoveryKey(recovery);
		const base = [...b.files.keys()].find((path) => path.includes("/base-"))!;
		const baseline = await decodeLocalBaseline(keys, b.text(base)!);
		delete baseline.ignorePatterns;
		b.saved.encryptedSyncBaseline = await encodeLocalBaseline(keys, baseline);
		a.put("D.md", "next");
		await a.sync();
		await b.restart();
		b.failWrite = "D.md";
		await b.sync();
		const plan = [...b.files.keys()].find((path) => path.includes("/plan-") && path.endsWith(".bin"))!;
		const legacy = await decodeLocalJournal(keys, b.text(plan)!);
		delete legacy.ignorePatterns;
		delete legacy.commit;
		legacy.phase = "committed";
		b.saved.encryptedSyncJournal = await encodeLocalJournal(keys, legacy);
		b.failWrite = undefined;
		await b.restart();
		await b.sync();
		expect(b.text("D.md")).toBe("next");
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.saved.encryptedSyncBaseline).toMatch(/^base:/);
		const count = reviews.length;
		await b.sync();
		expect(reviews).toHaveLength(count);
	});

	it("migrates a partial 0.6.2 download before a second interruption and an intervening commit", async () => {
		const a = await first({ "A.md": "first", "B.md": "second" });
		const b = new Device();
		await b.pair(a);
		const keys = await importRecoveryKey(recovery);
		const store = new RevisionStore(new R2Client(credentials, remote.transport), keys);
		const { head } = (await store.readHead())!;
		const revision = await store.readRevision(head.revisionId);
		// A was dropped from the remaining operation list and is now missing.
		b.saved.encryptedSyncJournal = await encodeLocalJournal(keys, {
			format: "isomite-sync-journal-v1", phase: "committed", createdAt: revision.createdAt,
			targetGeneration: head.generation, targetVaultId: head.vaultId, targetRevisionId: head.revisionId,
			targetFiles: revision.files, operations: [{ type: "write", path: "B.md", contentHash: revision.files[1].contentHash }],
		});
		b.put("B.md", "late\0edit");
		await b.restart();
		const rename = b.adapter.rename;
		b.adapter.rename = async (from, to) => {
			await rename(from, to);
			if (from === "B.md") throw new Error("Interrupted");
		};
		await b.sync();
		expect(b.text("A.md")).toBe("first");
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		a.put("C.md", "third");
		await a.sync();
		b.adapter.rename = rename;
		await b.restart();
		await b.sync();
		expect(b.text("B.md")).toBe("second");
		expect(b.saved.encryptedSyncJournal).toBe("");
		const copy = [...b.files.keys()].find(path => path.startsWith("B (recovery conflict"))!;
		expect(b.text(copy)).toBe("late\0edit");
		expect(b.plugin.getSyncStatus()).toContain(copy);
		await b.sync();
		await a.sync();
		expect(b.text("C.md")).toBe("third");
		expect(a.text("A.md")).toBe("first");
		expect(a.text(copy)).toBe("late\0edit");
	});

	it("reuses a verified recovery copy if the replacement write repeatedly fails", async () => {
		const a = await first({ "Note.md": "original" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("Note.md", "changed");
		await a.sync();
		b.failWrite = "Note.md";
		await b.sync();
		b.put("Note.md", "late");
		await b.sync();
		await b.restart();
		b.failWrite = undefined;
		await b.sync();
		const copies = [...b.files.keys()].filter((path) => path.startsWith("Note (recovery conflict"));
		expect(copies).toHaveLength(1);
		expect(b.text(copies[0])).toBe("late");
		expect(b.text("Note.md")).toBe("changed");
	});

	it("repairs a missing completed download without trashing a note restored during interruption", async () => {
		const a = await first({ "A.md": "old" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.files.delete("A.md");
		a.put("B.md", "download");
		a.put("C.md", "last");
		await a.sync();
		b.failWrite = "C.md";
		await b.sync();
		expect(b.text("A.md")).toBeUndefined();
		expect(b.text("B.md")).toBe("download");
		b.put("A.md", "restored");
		b.files.delete("B.md");
		b.failWrite = undefined;
		await b.restart();
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.text("B.md")).toBe("download");
		expect(b.text("A.md")).toBe("restored");
		await b.sync();
		await a.sync();
		expect(a.text("A.md")).toBe("restored");
		expect(a.text("B.md")).toBe("download");
	});

	it("keeps the committed plan if the bucket loses its head, then verifies ancestry on retry", async () => {
		const a = await first({ "Note.md": "one" });
		const b = new Device();
		await b.pair(a);
		b.failWrite = "Note.md";
		await b.sync();
		const saved = b.saved.encryptedSyncJournal;
		const head = remote.objects.get("_isomite/head-v1")!;
		remote.objects.delete("_isomite/head-v1");
		b.failWrite = undefined;
		await b.restart();
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe(saved);
		expect(b.text("Note.md")).toBeUndefined();
		remote.objects.set("_isomite/head-v1", head);
		a.put("Note.md", "two");
		await a.sync();
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe("");
		await b.sync();
		expect(b.text("Note.md")).toBe("two");
	});

	it.each([true, false])("invalidates a late edit during immutable revision upload (event: %s)", async (event) => {
		const a = await first({ "Note.md": "base" });
		const original = remote.objects.get("_isomite/head-v1");
		a.put("Note.md", "sync");
		network.mockImplementation(async (url, init) => {
			const response = await remote.transport(url, init);
			if (url.includes("/revisions/") && init.method === "PUT") {
				if (event) a.editWithSameTimestamp("Note.md", "late");
				else a.files.get("Note.md")!.bytes = encoder.encode("late");
			}
			return response;
		});
		await a.sync();
		expect(remote.objects.get("_isomite/head-v1")).toBe(original);
		expect(a.saved.encryptedSyncJournal).toBe("");
		expect(a.text("Note.md")).toBe("late");
		expect(Notice.messages.at(-1)).toContain("local file changed");
		network.mockImplementation(remote.transport);
		await a.sync();
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Note.md")).toBe("late");
	});

	it("handles an overlapping commit, then a dropped ETag followed by another device's commit", async () => {
		const a = await first({ "Note.md": "original" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		b.put("Note.md", "local");
		a.put("Note.md", "other");
		const prior = remote.objects.get("_isomite/head-v1");
		let racing = true;
		network.mockImplementation(async (url, init) => {
			if (racing && url.endsWith("/head-v1") && init.method === "PUT") {
				racing = false;
				await a.sync();
			}
			return remote.transport(url, init);
		});
		await b.sync();
		expect(remote.objects.get("_isomite/head-v1")).not.toBe(prior);
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.text("Note.md")).toBe("local");
		expect(Notice.messages.at(-1)).toContain("Another device");
		network.mockImplementation(async (url, init) => {
			const response = await remote.transport(url, init);
			if (url.endsWith("/head-v1") && init.method === "PUT") response.headers = {};
			return response;
		});
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		network.mockImplementation(remote.transport);
		a.put("Next.md", "later");
		await a.sync();
		await b.restart();
		await b.sync();
		await b.sync();
		expect(b.text("Next.md")).toBe("later");
		expect([...b.files.keys()].filter((path) => path.startsWith("Note (conflict"))).toHaveLength(1);
		expect(b.text("Note.md")).toBe("other");
	});

	it("reviews a newly included path and its author after another device removes an exclusion", async () => {
		const a = await first({ "Shared.md": "visible" });
		a.plugin.settings.customIgnorePatterns.push("Private/**");
		a.plugin.settings.ignorePatternsDirty = true;
		await a.sync();
		const b = new Device();
		await b.pair(a);
		await b.sync();
		b.put("Private/local.md", "local");
		a.plugin.settings.deviceName = "Phone";
		a.plugin.settings.customIgnorePatterns = a.plugin.settings.customIgnorePatterns.filter((p) => p !== "Private/**");
		a.plugin.settings.ignorePatternsDirty = true;
		a.put("Shared.md", "new");
		await a.sync();
		approve = false;
		await b.sync();
		const plan = reviews.at(-1)!;
		expect(plan.ruleChanges?.removed).toContain("Private/**");
		expect(plan.ruleChanges?.includedPaths).toContain("Private/local.md");
		expect(plan.entries.find((entry) => entry.path === "Shared.md")?.remoteDevice).toBe("Phone");
		const store = new RevisionStore(new R2Client(credentials, remote.transport), await importRecoveryKey(recovery));
		const head = (await store.readHead())!;
		expect((await store.readRevision(head.head.revisionId)).files.map((file) => file.path)).toEqual(["Shared.md"]);
	});

	it("leaves excluded remote files alone and keeps new rules on a second device", async () => {
		const a = await first({ "Notes/plan.md": "old", "Notes/Weekly.md": "safe" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("Private/not-yet-uploaded.md", "private");
		a.plugin.settings.customIgnorePatterns.push("**/p*", "Private/**");
		a.plugin.settings.ignorePatternsDirty = true;
		await a.sync();
		expect(reviews.at(-1)?.ruleChanges?.excludedPaths?.sort()).toEqual(["Notes/plan.md", "Private/not-yet-uploaded.md"]);
		b.put("Private/key.md", "not for upload");
		b.plugin.settings.customIgnorePatterns.push("Archive/**");
		b.plugin.settings.ignorePatternsDirty = true;
		await b.sync();
		expect(b.saved.customIgnorePatterns).toEqual(expect.arrayContaining(["**/p*", "Private/**", "Archive/**"]));
		expect(reviews.at(-1)?.ruleChanges?.concurrent).toBe(true);
		expect(b.text("Notes/Weekly.md")).toBe("safe");
		a.plugin.settings.customIgnorePatterns = a.plugin.settings.customIgnorePatterns.filter((p) => p !== "**/p*");
		a.plugin.settings.ignorePatternsDirty = true;
		await a.sync();
		const c = new Device();
		await c.pair(a);
		await c.sync();
		expect(c.text("Notes/plan.md")).toBe("old");
		expect(c.text("Private/key.md")).toBeUndefined();
	});

	it("recovers the approved merged rules without treating a stale draft as a new removal", async () => {
		const a = await first({ "Note.md": "same" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.plugin.settings.customIgnorePatterns.push("Private/**");
		a.plugin.settings.ignorePatternsDirty = true;
		await a.sync();
		b.plugin.settings.customIgnorePatterns.push("Archive/**");
		b.plugin.settings.ignorePatternsDirty = true;
		b.put("Private/Secret.md", "private");
		b.failCursor = true;
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toMatch(/^plan:/);
		b.failCursor = false;
		await b.restart();
		await b.sync();
		expect(b.saved.ignorePatternsDirty).toBe(false);
		expect(b.saved.customIgnorePatterns).toEqual(expect.arrayContaining(["Private/**", "Archive/**"]));
		const count = reviews.length;
		await b.sync();
		expect(reviews).toHaveLength(count);
	});

	it("does not create an empty history, and detects unrelated objects added after setup", async () => {
		const device = new Device();
		await device.restart();
		await device.plugin.importAndVerifyRecoveryKey(recovery);
		device.put(".env", "excluded");
		await device.sync();
		expect(reviews).toHaveLength(0);
		expect(remote.objects.size).toBe(1);
		device.put("First.md", "first");
		remote.objects.set("unrelated.txt", metadata);
		await device.sync();
		expect(reviews).toHaveLength(0);
		expect(Notice.messages.at(-1)).toContain("dedicated empty bucket");
		remote.objects.delete("unrelated.txt");
		await device.sync();
		expect(device.saved.encryptedSyncBaseline).toMatch(/^base:/);
		expect([...device.files.keys()].some((path) => path.endsWith(".zip"))).toBe(true);
	});

	it("can retry a first upload after staging blobs without letting another vault claim that bucket", async () => {
		const a = new Device();
		await a.restart();
		await a.plugin.importAndVerifyRecoveryKey(recovery);
		a.put("First.md", "first");
		network.mockImplementation(async (url, init) => {
			if (url.endsWith("/head-v1") && init.method === "PUT") throw new Error("offline");
			return remote.transport(url, init);
		});
		await a.sync();
		expect(a.saved.encryptedSyncJournal).toMatch(/^plan:/);
		network.mockImplementation(remote.transport);
		const b = new Device();
		await b.restart();
		await b.plugin.importAndVerifyRecoveryKey(recovery);
		b.put("Other.md", "other");
		await b.sync();
		expect(remote.objects.has("_isomite/head-v1")).toBe(false);
		await a.restart();
		await a.sync();
		expect(a.saved.encryptedSyncBaseline).toMatch(/^base:/);
		expect(a.saved.encryptedSyncJournal).toBe("");
	});

	it.each([true, false])("replans a 0.6.2 upload with an unadvanced head (first: %s)", async (initial) => {
		const a = initial ? new Device() : await first({ "Note.md": "old" });
		if (initial) {
			await a.restart();
			await a.plugin.importAndVerifyRecoveryKey(recovery);
		}
		a.put("Note.md", "approved");
		const oldHead = remote.objects.get("_isomite/head-v1");
		network.mockImplementation(async (url, init) => {
			if (url.endsWith("/head-v1") && init.method === "PUT") throw new Error("interrupt");
			return remote.transport(url, init);
		});
		await a.sync();
		network.mockImplementation(remote.transport);
		const keys = await importRecoveryKey(recovery);
		const plan = a.saved.encryptedSyncJournal!.replace(":", "-");
		const journal = await decodeLocalJournal(keys, a.text(dir + "/plugins/isomite/" + plan + ".bin")!);
		delete journal.commit;
		delete journal.approvedDraft;
		delete journal.ignorePatterns;
		delete a.saved.firstUpload;
		if (initial) delete a.saved.confirmedIgnorePatterns;
		a.saved.vaultId = journal.targetVaultId;
		a.saved.encryptedSyncJournal = await encodeLocalJournal(keys, journal);
		await a.restart();
		if (initial) {
			const extra = "_isomite/revisions/" + "ab".repeat(32);
			remote.objects.set(extra, metadata);
			await a.sync();
			expect(a.saved.encryptedSyncJournal).toBeTruthy();
			expect(remote.objects.get("_isomite/head-v1")).toBe(oldHead);
			remote.objects.delete(extra);
		}
		a.put("Note.md", "after interruption");
		const before = reviews.length;
		approve = false;
		await a.sync();
		expect(reviews.length).toBe(before + 1);
		expect(remote.objects.get("_isomite/head-v1")).toBe(oldHead);
		approve = true;
		await a.sync();
		expect(remote.objects.get("_isomite/head-v1")).not.toBe(oldHead);
		expect(a.saved.encryptedSyncJournal).toBe("");
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("Note.md")).toBe("after interruption");
	});

	it("rechecks both sides when a legacy upload stopped before staging its revision above a newer head", async () => {
		const a = await first({ "Note.md": "base" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		a.put("Other.md", "added by another writer");
		await a.sync();
		b.put("Note.md", "unsent edit");
		const keys = await importRecoveryKey(recovery);
		const store = new RevisionStore(new R2Client(credentials, remote.transport), keys);
		const { head } = (await store.readHead())!;
		const target = await store.readRevision(head.revisionId);
		const contentHash = await keyedContentHash(keys.contentHashKey, encoder.encode("unsent edit"));
		const old = b.saved.encryptedSyncJournal = await encodeLocalJournal(keys, {
			format: "isomite-sync-journal-v1", phase: "prepared", createdAt: target.createdAt,
			targetGeneration: head.generation + 1, targetVaultId: head.vaultId, targetRevisionId: "unstaged-legacy-revision",
			targetFiles: target.files.map(file => file.path === "Note.md" ? { ...file, contentHash, size: 11 } : file),
			operations: [{ type: "write", path: "Other.md", contentHash: target.files.find(file => file.path === "Other.md")!.contentHash }],
		});
		await b.restart();
		approve = false;
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe(old);
		expect(b.text("Note.md")).toBe("unsent edit");
		expect(reviews.at(-1)?.legacyRecovery).toBe(true);
		approve = true;
		await b.sync();
		const copy = reviews.at(-1)!.entries.find(e => e.path === "Note.md")!.conflictCopyPath!;
		expect(b.text(copy)).toBe("unsent edit");
		expect(b.text("Note.md")).toBe("base");
		expect(b.text("Other.md")).toBe("added by another writer");
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it.each(["case", "protected", "reserved", "pair"])("offers safe recovery for a committed legacy %s operation", async (problem) => {
		const a = await first({ "note.md": "remote", "Other.md": "approved" });
		const b = new Device();
		await b.pair(a);
		const keys = await importRecoveryKey(recovery);
		const store = new RevisionStore(new R2Client(credentials, remote.transport), keys);
		let head = (await store.readHead())!;
		let target = await store.readRevision(head.head.revisionId);
		const note = target.files.find(f => f.path === "note.md")!;
		const path = problem === "protected" ? "Archive/.trash/old.md" : problem === "reserved" ? "Project/AUX.md" : note.path;
		if (path !== note.path) {
			target = { ...target, generation: 2, revisionId: "legacy-revision-002", parentRevisionId: target.revisionId,
				files: target.files.map((f) => f.path === note.path ? { ...note, path } : f) };
			head = await store.commitRevision(target, head);
		}
		const local = problem === "case" ? "Note.md" : path;
		b.put(local, "local");
		const expectedLocalHash = await keyedContentHash(keys.contentHashKey, encoder.encode("local"));
		b.saved.encryptedSyncJournal = await encodeLocalJournal(keys, {
			format: "isomite-sync-journal-v1", phase: "committed", createdAt: target.createdAt,
			targetGeneration: target.generation, targetVaultId: target.vaultId, targetRevisionId: target.revisionId,
			targetFiles: target.files, operations: [
				...(problem === "case" ? [{ type: "trash" as const, path: local, expectedLocalHash }] : []),
				{ type: "write", path, contentHash: note.contentHash, expectedLocalHash: problem === "case" ? undefined : expectedLocalHash },
				{ type: "write", path: "Other.md", contentHash: target.files.find(f => f.path === "Other.md")!.contentHash },
			],
		});
		await b.restart();
		const ref = b.saved.encryptedSyncJournal;
		approve = false;
		await b.sync();
		expect(b.text(local)).toBe("local");
		expect(b.saved.encryptedSyncJournal).toBe(ref);
		expect((await store.readHead())?.etag).toBe(head.etag);
		if (problem === "case") await b.adapter.rename(local, "Intermediate.md");
		approve = true;
		await b.sync();
		expect(b.saved.encryptedSyncJournal).toBe("");
		expect(b.text("Other.md")).toBe("approved");
		expect([...b.files.keys()].some(p => b.text(p) === "local")).toBe(true);
		if (problem === "reserved" || problem === "protected") {
			expect(b.text(local)).toBe("local");
			b.put("Extra.md", "added");
			await b.sync();
			const latest = await store.readRevision((await store.readHead())!.head.revisionId);
			expect(latest.files.find(f => f.path === local)?.contentHash).toBe(note.contentHash);
		} else expect(b.text("note.md")).toBe("remote");
	});

	it("allows a cancelled legacy setup to retry only with metadata in the bucket and explicit approval", async () => {
		const a = new Device();
		a.saved = { ...credentials, importedRecoveryKey: recovery, encryptionVerified: true, vaultId: "vault-oldsetup1", customIgnorePatterns: [] };
		a.put("Note.md", "first");
		await a.restart();
		remote.objects.set("_isomite/other", metadata);
		await a.sync();
		expect(reviews).toHaveLength(0);
		remote.objects.delete("_isomite/other");
		approve = false;
		await a.sync();
		expect(reviews.at(-1)?.mode).toBe("initialUpload");
		expect(remote.objects.size).toBe(1);
		approve = true;
		await a.sync();
		expect(a.saved.encryptedSyncBaseline).toMatch(/^base:/);
	});

	it("never publishes a cancelled, stale or colliding plan", async () => {
		const a = await first({ "note.md": "old" });
		const b = new Device();
		await b.pair(a);
		await b.sync();
		const prior = remote.objects.get("_isomite/head-v1");
		a.put("New.md", "new");
		approve = false;
		await a.sync();
		approve = true;
		afterReview = () => a.put("Extra.md", "not reviewed");
		await a.sync();
		expect(remote.objects.get("_isomite/head-v1")).toBe(prior);
		afterReview = undefined;
		a.files.delete("note.md");
		a.put("Note.md", "old");
		await a.sync();
		expect(remote.objects.get("_isomite/head-v1")).toBe(prior);
		expect(Notice.messages.at(-1)).toContain("collision");
		await b.sync();
		expect(b.text("note.md")).toBe("old");
		expect(b.saved.encryptedSyncJournal).toBe("");
	});

	it("recovers a fresh device with a recovery key without a pairing code or a write to R2", async () => {
		const a = await first({ "Note.md": "recovered" });
		const b = new Device();
		await b.restart();
		await b.plugin.importAndVerifyRecoveryKey(recovery);
		remote.requests.length = 0;
		vi.spyOn(RecoverVaultModal.prototype, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		await b.plugin.recoverExistingVault();
		expect(b.saved.vaultId).toBeFalsy();
		await b.plugin.recoverExistingVault();
		expect(b.saved.vaultId).toBe(a.saved.vaultId);
		expect(JSON.stringify(b.saved)).not.toContain(recovery);
		expect(b.text("Note.md")).toBeUndefined();
		await b.sync();
		expect(b.text("Note.md")).toBe("recovered");
		expect(remote.requests.every((r) => r.init.method === "GET")).toBe(true);
	});

	it("rehashes opted-in hidden files when no vault event or metadata change is available", async () => {
		const a = await first({ "Note.md": "ordinary" });
		const hidden = SCOPE_GROUPS.find((group) => group.name === "Hidden files and folders")!;
		a.plugin.settings.customIgnorePatterns = a.plugin.settings.customIgnorePatterns.filter((rule) => !hidden.patterns.includes(rule));
		a.plugin.settings.ignorePatternsDirty = true;
		a.put(".dotfile", "old");
		await a.sync();
		a.files.get(".dotfile")!.bytes = encoder.encode("new");
		await a.sync(true);
		expect(a.plugin.getSyncStatus()).toContain("1 pending");
		await a.sync();
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text(".dotfile")).toBe("new");
	});

	it("coalesces equal content, bounds checkpoint bytes and reads only affected bodies for one edit", async () => {
		const files = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`note-${i}.md`, "same"]));
		const a = await first(files);
		expect(remote.requests.filter((r) => r.url.includes("/blobs/") && r.init.method === "PUT")).toHaveLength(1);
		const b = new Device();
		await b.pair(a);
		await b.sync();
		expect(b.text("note-249.md")).toBe("same");
		expect(b.journalBytes).toBeLessThan(125000);
		expect(remote.requests.filter((r) => r.url.includes("/blobs/") && r.init.method === "GET")).toHaveLength(1);
		b.reads = 0;
		b.fileStats = 0;
		b.put("note-0.md", "edit");
		await b.sync();
		expect(b.reads).toBeLessThan(10);
		expect(b.fileStats).toBeLessThan(510);
		const saves = b.settingsWrites;
		remote.requests.length = 0;
		Notice.messages = [];
		b.fileStats = 0;
		await b.sync(true);
		expect(b.fileStats).toBe(0);
		expect(remote.requests).toHaveLength(2);
		expect(Notice.messages).toEqual([]);
		expect(b.settingsWrites).toBe(saves);
		b.editWithSameTimestamp("note-0.md", "late");
		await b.sync(true);
		expect(b.fileStats).toBe(1);
		expect(b.plugin.getSyncStatus()).toContain("1 pending");
		await b.sync();
		await a.sync();
		expect(a.text("note-0.md")).toBe("late");
	});
});
