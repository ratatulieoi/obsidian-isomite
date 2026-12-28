import type { DataAdapter, Plugin } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings";
import { SettingsStore, SettingsWriteError } from "../src/settings-store";

const directory = ".config/plugins/isomite";
const primary = `${directory}/data.json`;
const rollback = `${directory}/previous-settings.json`;
const legacy = { endpoint: "https://example.invalid", bucket: "test", accessKeyId: "old-id", secretAccessKey: "old-secret" };
const current = { ...DEFAULT_SETTINGS, deviceId: "device-1", deviceName: "Phone", secretRefs: {}, encryptedSyncJournal: "plan:previous" };
const next = { ...current, deviceName: "Laptop", encryptedSyncJournal: "", encryptedSyncBaseline: "base:next" };

function fixture(data?: string) {
	const files = new Map<string, string>();
	if (data !== undefined) files.set(primary, data);
	const read = (path: string) => {
		const text = files.get(path);
		if (text === undefined) throw new Error("Missing file");
		return text;
	};
	const adapter = {
		exists: vi.fn(async (path: string) => files.has(path)),
		read: vi.fn(async (path: string) => read(path)),
		write: vi.fn(async (path: string, text: string) => { files.set(path, text); }),
		copy: vi.fn(async (source: string, target: string) => {
			if (files.has(target)) throw new Error("Already exists");
			files.set(target, read(source));
		}),
		process: vi.fn(async (path: string, update: (text: string) => string) => {
			const text = update(read(path));
			files.set(path, text);
			return text;
		}),
		remove: vi.fn(async (path: string) => { files.delete(path); }),
	} satisfies Partial<DataAdapter>;
	const plugin = {
		app: { vault: { adapter, getName: () => "Test" } },
		loadData: async () => {
			if (!files.has(primary)) return null;
			try { return JSON.parse(read(primary)) as unknown; } catch { return undefined; }
		},
		saveData: async (value: unknown) => { files.set(primary, JSON.stringify(value)); },
	} as unknown as Plugin;
	const open = () => new SettingsStore(plugin, directory);
	return { files, adapter, open, plugin };
}

afterEach(() => vi.unstubAllGlobals());

describe("settings snapshots", () => {
	it.each([legacy, { ...legacy, passphrase: "old-passphrase" }, {
		...current, previousSecretRefs: { passphrase: "old-ref" }, previousCredentials: { secretAccessKey: "old-secret" }, secretBackupPending: true,
	}])("loads old and current settings without changing the file", async (data) => {
		const text = JSON.stringify(data, null, 2);
		const { files, open } = fixture(text);
		expect(await open().load()).toEqual(data);
		expect(files.get(primary)).toBe(text);
	});

	it.each(["", "{}", "null", "[]", '{"endpoint":"oops"}', JSON.stringify({ ...legacy, encryptionVerified: "true" }),
		JSON.stringify({ ...current, encryptedSyncJournal: null }), JSON.stringify({ ...current, customIgnorePatterns: [false] }),
		JSON.stringify({ ...current, previousCredentials: { passphrase: 3 } }), JSON.stringify({ ...current, firstUpload: {} })])(
		"does not treat bad data as a new installation: case %#", async (text) => {
			const { open, files } = fixture(text);
			await expect(open().load()).rejects.toBeInstanceOf(SettingsWriteError);
			expect(files.get(primary)).toBe(text);
		}
	);

	it.each(["{", "{}", "null", "incomplete", "wrong checkpoint"])("recovers the last journal after a torn write: %s", async (fault) => {
		const { adapter, open, files } = fixture(JSON.stringify(current));
		const store = open();
		await store.load();
		adapter.process.mockImplementationOnce(async (path, update) => {
			const intended = update(files.get(path)!);
			const torn = JSON.parse(intended) as Record<string, unknown>;
			if (fault === "incomplete") delete torn.encryptedSyncBaseline;
			if (fault === "wrong checkpoint") torn.encryptedSyncBaseline = "";
			files.set(path, fault === "incomplete" || fault === "wrong checkpoint" ? JSON.stringify(torn) : fault);
			return intended;
		});
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		const pending = files.get(rollback);
		expect(pending).toBeDefined();
		await expect(store.save(next)).rejects.toThrow();
		expect(files.get(rollback)).toBe(pending);
		expect(await open().load()).toEqual(current);
		expect(await open().load()).toEqual(current);
		expect(files.size).toBe(1);
	});

	it("restores the prior journal when a mixed snapshot kept the old writer ID", async () => {
		const { adapter, open, files } = fixture();
		const store = open();
		await store.load();
		await store.save(current);
		const old = JSON.parse(files.get(primary)!) as typeof current;
		adapter.process.mockImplementationOnce(async (path, update) => {
			const intended = update(files.get(path)!);
			files.set(path, JSON.stringify({ ...old, encryptedSyncJournal: "" }));
			return intended;
		});
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(await open().load()).toEqual(current);
		expect(await open().load()).toEqual(current);
		expect(files.size).toBe(1);
	});

	it.each(["{", "{}", "missing"])("can save again after a torn first publication: %s", async (fault) => {
		const { adapter, files, open } = fixture();
		const store = open();
		expect(await store.load()).toEqual({});
		adapter.copy.mockImplementationOnce(async (_from, to) => {
			if (fault !== "missing") files.set(to, fault);
		});
		await expect(store.save(current)).rejects.toBeInstanceOf(SettingsWriteError);
		const restarted = open();
		expect(await restarted.load()).toEqual(fault === "missing" ? {} : current);
		await restarted.save(next);
		expect(await open().load()).toEqual(next);
		expect([...files.keys()]).toEqual([primary]);
	});

	it("can retry a first save if writing the copy source fails", async () => {
		const { adapter, files, open } = fixture();
		const store = open();
		await store.load();
		adapter.write.mockImplementationOnce(async (path) => { files.set(path, "{}"); });
		await expect(store.save(current)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(adapter.copy).not.toHaveBeenCalled();
		const restarted = open();
		expect(await restarted.load()).toEqual({});
		await restarted.save(current);
		expect(await open().load()).toEqual(current);
		expect([...files.keys()]).toEqual([primary]);
	});

	it("retains legacy credentials but never stages new plaintext values", async () => {
		const { open, files, adapter } = fixture(JSON.stringify(legacy));
		const store = open();
		await store.load();
		const archived = { ...current, previousCredentials: { secretAccessKey: legacy.secretAccessKey } };
		await store.save(archived);
		expect(await open().load()).toEqual(archived);
		const published = files.get(primary);
		adapter.write.mockClear();
		for (const secrets of [{ passphrase: "new-passphrase" }, { previousCredentials: { secretAccessKey: "new-secret" } }]) {
			await expect(store.save({ ...next, ...secrets })).rejects.toBeInstanceOf(SettingsWriteError);
		}
		expect(adapter.write).not.toHaveBeenCalled();
		expect(files.get(primary)).toBe(published);
	});

	it("does not start publication when the rollback write tears", async () => {
		const { adapter, open, files } = fixture(JSON.stringify(current));
		const store = open();
		await store.load();
		adapter.write.mockImplementationOnce(async (path) => { files.set(path, "{}"); });
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(adapter.process).not.toHaveBeenCalled();
		expect(await open().load()).toEqual(current);
	});

	it("keeps the rollback if restoring it fails verification", async () => {
		const { adapter, open, files } = fixture("{");
		files.set(rollback, JSON.stringify(legacy));
		adapter.process.mockImplementationOnce(async (path, update) => update(files.get(path)!));
		await expect(open().load()).rejects.toBeInstanceOf(SettingsWriteError);
		expect(files.get(rollback)).toBe(JSON.stringify(legacy));
		expect(await open().load()).toEqual(legacy);
	});

	it("recognizes a complete publication even when its readback failed", async () => {
		const { adapter, files, open } = fixture(JSON.stringify(current));
		const store = open();
		await store.load();
		adapter.process.mockImplementationOnce(async (path, update) => {
			const raw = update(files.get(path)!);
			files.set(path, raw);
			adapter.read.mockRejectedValueOnce(new Error("private adapter failure"));
			return raw;
		});
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(files.has(rollback)).toBe(true);
		await expect(store.save(current)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(await open().load()).toEqual(next);
		expect(files.has(rollback)).toBe(false);
	});

	it.each(["read", "exists"] as const)("does not restore an obsolete rollback on a transient %s error", async (fault) => {
		const { adapter, files, open } = fixture(JSON.stringify(current));
		const store = open();
		await store.load();
		adapter.remove.mockRejectedValueOnce(new Error("Busy"));
		await store.save(next);
		const published = files.get(primary);
		expect(files.has(rollback)).toBe(true);
		adapter[fault].mockRejectedValueOnce(new Error("private host error"));
		await expect(open().load()).rejects.toBeInstanceOf(SettingsWriteError);
		expect(files.get(primary)).toBe(published);
		expect(files.has(rollback)).toBe(true);
		expect(await open().load()).toEqual(next);
		expect(files.has(rollback)).toBe(false);
	});
});

describe("conditional settings writes", () => {
	it("leaves a primary changed during the rollback write untouched", async () => {
		const { adapter, files, open } = fixture(JSON.stringify(current));
		const store = open();
		await store.load();
		const other = { ...current, deviceName: "Other window" };
		adapter.write.mockImplementationOnce(async (path, value) => {
			files.set(path, value);
			files.set(primary, JSON.stringify(other));
		});
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(await open().load()).toEqual(other);
		expect(files.get(primary)).toBe(JSON.stringify(other));
	});

	it("does not overwrite a file that appears during exclusive creation", async () => {
		const { adapter, files, open } = fixture();
		const store = open();
		await store.load();
		adapter.copy.mockImplementationOnce(async () => {
			files.set(primary, JSON.stringify(legacy));
			throw new Error("Already exists");
		});
		await expect(store.save(next)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(await open().load()).toEqual(legacy);
	});

	it("rechecks a damaged primary before restoring it", async () => {
		const { adapter, files, open } = fixture("{}");
		files.set(rollback, JSON.stringify(current));
		adapter.process.mockImplementationOnce(async (path, update) => {
			files.set(path, JSON.stringify(next));
			return update(files.get(path)!);
		});
		await expect(open().load()).rejects.toBeInstanceOf(SettingsWriteError);
		expect(files.get(primary)).toBe(JSON.stringify(next));
		expect(await open().load()).toEqual(next);
	});

	it("uses the same Web Lock for reading, publishing and cleanup", async () => {
		let locked = false;
		const request = vi.fn(async (_name: string, run: () => Promise<unknown>) => {
			locked = true;
			try { return await run(); } finally { locked = false; }
		});
		vi.stubGlobal("navigator", { locks: { request } });
		const { adapter, open } = fixture(JSON.stringify(current));
		const read = adapter.read.getMockImplementation()!;
		const checks: boolean[] = [];
		adapter.read.mockImplementation(async path => { checks.push(locked); return read(path); });
		adapter.remove.mockImplementationOnce(async () => { checks.push(locked); });
		const writer = open();
		await writer.load();
		await writer.save(next);
		expect(await open().load()).toEqual(next);
		expect(request).toHaveBeenCalledTimes(3);
		expect(new Set(request.mock.calls.map(([name]) => name)).size).toBe(1);
		expect(new Set(checks)).toEqual(new Set([true]));
	});

	it("serializes reloads without Web Locks and rejects a stale writer", async () => {
		vi.stubGlobal("navigator", {});
		vi.stubGlobal("window", {});
		const { adapter, open, plugin, files } = fixture(JSON.stringify(current));
		const writer = open(), stale = open();
		await Promise.all([writer.load(), stale.load()]);
		vi.resetModules();
		const reloaded = new (await import("../src/settings-store")).SettingsStore(plugin, directory);
		let concurrent!: ReturnType<SettingsStore["load"]>;
		adapter.process.mockImplementationOnce(async (path, update) => {
			const text = update(files.get(path)!);
			concurrent = reloaded.load();
			await Promise.resolve();
			await Promise.resolve();
			files.set(path, text);
			return text;
		});
		await writer.save(next);
		expect(await concurrent).toEqual(next);
		await expect(stale.save(current)).rejects.toBeInstanceOf(SettingsWriteError);
		expect(await open().load()).toEqual(next);
	});
});
