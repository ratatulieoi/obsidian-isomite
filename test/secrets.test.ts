import { describe, expect, it, vi } from "vitest";
import { LocalSecrets } from "../src/secrets";
import type { IsomiteSettings } from "../src/settings";

const credentials = {
	accessKeyId: "sample-key-id",
	secretAccessKey: "sample-secret-key",
	passphrase: "  passphrase with spaces  ",
	importedRecoveryKey: "sample-recovery-key",
};

function settings(overrides: Partial<IsomiteSettings> = {}): IsomiteSettings {
	return {
		setupMode: "initialize",
		endpoint: "https://abc.r2.cloudflarestorage.com",
		bucket: "vault",
		...credentials,
		encryptionVerified: true,
		deviceId: "device-test",
		deviceName: "Test device",
		vaultId: "vault-test",
		encryptedSyncBaseline: "encrypted-baseline",
		encryptedSyncJournal: "encrypted-journal",
		customIgnorePatterns: ["Private/**"],
		ignorePatternsDirty: true,
		syncOnStartup: false,
		syncOnSave: false,
		...overrides,
	};
}

function secretStorage() {
	const values = new Map<string, string>();
	return {
		values,
		getSecret: vi.fn((id: string) => values.get(id) ?? null),
		setSecret: vi.fn((id: string, value: string) => { values.set(id, value); }),
	};
}

function save(secrets: LocalSecrets, value: IsomiteSettings, confirmBackup = false) {
	const staged = secrets.stage(value, confirmBackup);
	staged.commit();
	return staged.data;
}

describe("local secret references", () => {
	it("retains the original plaintext through reloads until backup confirmation commits", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const original = settings();
		const loaded = secrets.load(original);
		expect(loaded).toEqual(original);
		expect(secrets.needsMigration).toBe(true);
		expect(storage.setSecret).not.toHaveBeenCalled();
		const saved = save(secrets, settings(loaded));
		expect(original).toEqual(settings());
		expect(saved).toMatchObject({ ...credentials, secretBackupPending: true });
		expect(saved).not.toHaveProperty("secretMigration");
		expect(secrets.needsMigration).toBe(false);
		expect(secrets.pending).toBe(true);
		const ids = Object.values(saved.secretRefs ?? {});
		expect(new Set(ids).size).toBe(4);
		for (const id of ids) expect(id).toMatch(/^isomite-[a-z0-9-]+$/);
		const reloaded = new LocalSecrets(storage);
		const olderSave = { ...saved, secretMigration: 123 };
		expect(reloaded.load(olderSave)).toEqual(original);
		expect(reloaded.needsMigration).toBe(false);
		expect(reloaded.pending).toBe(true);
		expect(save(reloaded, original)).toEqual(saved);

		// A failed settings write must not publish the cleanup in memory.
		const { data: migrated } = reloaded.stage(original, true);
		expect(reloaded.pending).toBe(true);
		expect(save(reloaded, original)).toEqual(saved);
		expect(migrated).not.toHaveProperty("secretBackupPending");
		for (const [field, value] of Object.entries(credentials)) {
			expect(migrated).not.toHaveProperty(field);
			expect(JSON.stringify(migrated)).not.toContain(value);
		}
		expect(save(reloaded, original, true)).toEqual(migrated);
		expect(reloaded.pending).toBe(false);
		const reopened = new LocalSecrets(storage);
		expect(reopened.load(migrated)).toEqual(original);
		expect(reopened.pending).toBe(false);
		expect(save(reopened, original)).toEqual(migrated);
		expect(storage.setSecret).toHaveBeenCalledTimes(4);
	});

	it("recovers incomplete secret storage writes from unchanged legacy fields", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const saved = save(secrets, settings(secrets.load(settings())));
		const lost = saved.secretRefs!.passphrase!;
		storage.values.delete(lost);
		const reopened = new LocalSecrets(storage);
		const loaded = settings(reopened.load(saved));
		expect(loaded).toMatchObject(credentials);
		expect(reopened.needsMigration).toBe(true);
		expect(() => reopened.stage(loaded, true)).toThrow();
		const retried = save(reopened, loaded);
		expect(retried).toMatchObject({ ...credentials, previousSecretRefs: { passphrase: lost } });
		expect(retried.secretRefs?.passphrase).not.toBe(lost);
		expect(storage.setSecret).toHaveBeenCalledTimes(5);
	});

	it("migrates a newer legacy value without overwriting an existing reference", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const previous = save(secrets, settings());
		const loaded = secrets.load({ ...previous, passphrase: "changed in an older version" });
		expect(loaded.encryptionVerified).toBe(false);
		expect(secrets.needsMigration).toBe(true);
		const saved = save(secrets, settings(loaded));
		expect(new LocalSecrets(storage).load(previous).passphrase).toBe(credentials.passphrase);
		expect(saved.previousSecretRefs).toEqual({ passphrase: previous.secretRefs?.passphrase });
		const reopened = new LocalSecrets(storage);
		expect(reopened.load(saved).passphrase).toBe("changed in an older version");
		expect(save(reopened, settings(loaded))).toEqual(saved);
	});

	it("tracks newly entered credentials without ever adding them to settings JSON", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const blank = settings({ accessKeyId: "", secretAccessKey: "", passphrase: "", importedRecoveryKey: "" });
		save(secrets, blank);
		expect(secrets.pending).toBe(false);
		const staged = secrets.stage(settings());
		expect(secrets.pending).toBe(false);
		staged.commit();
		expect(secrets.pending).toBe(true);
		expect(staged.data.secretBackupPending).toBe(true);
		for (const value of Object.values(credentials)) expect(JSON.stringify(staged.data)).not.toContain(value);
		const reopened = new LocalSecrets(storage);
		const loaded = settings(reopened.load(staged.data));
		expect(loaded).toEqual(settings());
		expect(reopened.pending).toBe(true);
		save(reopened, loaded, true);
		expect(reopened.pending).toBe(false);
		const changed = save(reopened, settings({ importedRecoveryKey: "replacement-key" }));
		expect(reopened.pending).toBe(true);
		expect(JSON.stringify(changed)).not.toContain("replacement-key");
	});

	it("only confirms previously saved values that still match every active secret, without writing secrets", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const initial = settings({ importedRecoveryKey: "" });
		secrets.load(initial);
		expect(() => secrets.stage(initial, true)).toThrow();
		expect(storage.setSecret).not.toHaveBeenCalled();
		const staged = secrets.stage(initial);
		storage.setSecret.mockClear();
		expect(() => secrets.stage(initial, true)).toThrow();
		staged.commit();
		expect(() => secrets.stage(settings(), true)).toThrow();
		expect(() => secrets.stage({ ...initial, passphrase: "edited" }, true)).toThrow();
		expect(() => secrets.stage({ ...initial, passphrase: "" }, true)).toThrow();
		const id = staged.data.secretRefs!.passphrase!;
		storage.values.set(id, "mismatch");
		expect(() => secrets.stage(initial, true)).toThrow();
		storage.values.delete(id);
		expect(() => secrets.stage(initial, true)).toThrow();
		storage.values.set(id, initial.passphrase);
		storage.getSecret.mockImplementationOnce(() => { throw new Error(initial.secretAccessKey); });
		expect(() => secrets.stage(initial, true)).toThrow(/backup/i);
		expect(secrets.pending).toBe(true);
		expect(save(secrets, initial)).toEqual(staged.data);
		expect(storage.setSecret).not.toHaveBeenCalled();
	});

	it("archives only superseded legacy plaintext and never reactivates it on a partial restart", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const legacy = settings({ secretAccessKey: "" });
		const first = save(secrets, settings(secrets.load(legacy)));
		const edited = settings({ passphrase: "new phrase", importedRecoveryKey: "" });
		const saved = save(secrets, edited);
		expect(saved.accessKeyId).toBe(legacy.accessKeyId);
		expect(saved.previousCredentials).toEqual({ passphrase: legacy.passphrase, importedRecoveryKey: legacy.importedRecoveryKey });
		expect(saved.previousSecretRefs).toEqual({ passphrase: first.secretRefs?.passphrase, importedRecoveryKey: first.secretRefs?.importedRecoveryKey });
		expect(saved).not.toHaveProperty("passphrase");
		expect(saved).not.toHaveProperty("importedRecoveryKey");
		expect(JSON.stringify(saved)).not.toContain(edited.passphrase);
		expect(JSON.stringify(saved)).not.toContain(edited.secretAccessKey);
		expect(new LocalSecrets(storage).load(saved)).toEqual(edited);

		storage.values.delete(saved.secretRefs!.passphrase!);
		const reopened = new LocalSecrets(storage);
		const loaded = settings(reopened.load(saved));
		expect(loaded).toEqual({ ...edited, passphrase: "", encryptionVerified: false });
		expect(reopened.missingSecrets).toBe(true);
		expect(() => reopened.stage(loaded, true)).toThrow();
		expect(save(reopened, loaded)).toEqual({ ...saved, encryptionVerified: false });
		const retry = save(reopened, edited);
		expect(retry.previousCredentials).toEqual(saved.previousCredentials);
		expect(retry.previousSecretRefs).toEqual(saved.previousSecretRefs);
		const confirmed = save(reopened, edited, true);
		expect(confirmed).not.toHaveProperty("previousSecretRefs");
		expect(confirmed).not.toHaveProperty("previousCredentials");
		for (const value of Object.values(credentials)) expect(JSON.stringify(confirmed)).not.toContain(value);
		expect(new LocalSecrets(storage).load(confirmed)).toEqual(edited);
	});

	it("keeps the original references across multiple unconfirmed edits and lost writes", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		save(secrets, settings());
		const original = save(secrets, settings(), true);
		const firstEdit = save(secrets, settings({ accessKeyId: "second-id", secretAccessKey: "second-secret" }));
		const reopened = new LocalSecrets(storage);
		reopened.load(firstEdit);
		const edited = settings({ accessKeyId: "third-id", secretAccessKey: "third-secret" });
		const saved = save(reopened, edited);
		expect(saved.previousSecretRefs).toEqual({ accessKeyId: original.secretRefs?.accessKeyId, secretAccessKey: original.secretRefs?.secretAccessKey });
		expect(saved).not.toHaveProperty("previousCredentials");
		storage.values.delete(saved.secretRefs!.secretAccessKey!);
		storage.getSecret.mockClear();
		const loaded = settings(reopened.load(saved));
		expect(loaded).toEqual({ ...edited, secretAccessKey: "", encryptionVerified: false });
		expect(storage.getSecret).not.toHaveBeenCalledWith(original.secretRefs?.secretAccessKey);
		expect(save(reopened, loaded)).toEqual({ ...saved, encryptionVerified: false });
	});

	it("does not let a failed write or a readback mismatch retire legacy values", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const original = settings();
		const loaded = settings(secrets.load(original));
		storage.setSecret.mockImplementationOnce((_id, secret) => { throw new Error(secret); });
		expect(() => save(secrets, loaded)).toThrow(/^Could not verify credentials in Obsidian secret storage\. Settings were not saved\.$/);
		storage.setSecret.mockImplementationOnce((id) => { storage.values.set(id, "truncated"); });
		expect(() => save(secrets, loaded)).toThrow("not saved");
		expect(secrets.needsMigration).toBe(true);
		expect(original).toEqual(settings());
		expect(new LocalSecrets(storage).load(save(secrets, loaded))).toEqual(original);
	});

	it("keeps the last saved references usable if an edit or the subsequent settings save fails", () => {
		const storage = secretStorage();
		const secrets = new LocalSecrets(storage);
		const committed = save(secrets, settings());
		const edit = settings({ accessKeyId: "next-id", passphrase: "new phrase", importedRecoveryKey: "" });
		storage.setSecret
			.mockImplementationOnce((id, value) => { storage.values.set(id, value); })
			.mockImplementationOnce(() => { throw new Error("storage failed"); });
		expect(() => save(secrets, edit)).toThrow("not saved");
		expect(save(secrets, settings())).toEqual(committed);
		const uncommitted = secrets.stage(edit).data;
		expect(save(secrets, settings())).toEqual(committed);
		expect(uncommitted.secretRefs?.passphrase).not.toBe(committed.secretRefs?.passphrase);
		expect(uncommitted.secretRefs?.secretAccessKey).toBe(committed.secretRefs?.secretAccessKey);
		expect(uncommitted.secretRefs).not.toHaveProperty("importedRecoveryKey");
		expect(new LocalSecrets(storage).load(committed)).toEqual(settings());
		expect(new LocalSecrets(storage).load(uncommitted)).toEqual(edit);
	});

	it("uses independent IDs even for two copies of the same legacy settings", () => {
		const storage = secretStorage();
		const first = save(new LocalSecrets(storage), settings());
		const second = save(new LocalSecrets(storage), settings());
		expect(first.secretRefs).not.toEqual(second.secretRefs);
		expect(storage.values.size).toBe(8);
	});

	it("disables sync on missing secrets and retains unresolved references across unrelated saves", () => {
		const storage = secretStorage();
		const saved = save(new LocalSecrets(storage), settings());
		const secrets = new LocalSecrets(storage);
		const id = saved.secretRefs!.secretAccessKey!;
		storage.values.delete(id);
		const loaded = secrets.load(saved);
		expect(loaded.secretAccessKey).toBe("");
		expect(loaded.encryptionVerified).toBe(false);
		expect(secrets.missingSecrets).toBe(true);
		const resaved = save(secrets, settings({ ...loaded, deviceName: "Phone" }));
		expect(resaved.secretRefs).toEqual(saved.secretRefs);
		storage.values.set(id, credentials.secretAccessKey);
		expect(secrets.load(resaved).secretAccessKey).toBe(credentials.secretAccessKey);
		expect(secrets.missingSecrets).toBe(false);
	});

	it("handles read failures and rejects references to unrelated secrets", () => {
		const storage = secretStorage();
		const saved = save(new LocalSecrets(storage), settings());
		const secrets = new LocalSecrets(storage);
		storage.getSecret.mockImplementationOnce(() => { throw new Error("unavailable"); });
		const loaded = secrets.load({ ...saved, secretRefs: {
			...saved.secretRefs,
			passphrase: "some-other-plugin",
			importedRecoveryKey: saved.secretRefs?.secretAccessKey,
		} });
		expect(storage.getSecret).not.toHaveBeenCalledWith("some-other-plugin");
		expect(loaded).toMatchObject({ accessKeyId: "", passphrase: "", importedRecoveryKey: "", encryptionVerified: false });
		expect(secrets.missingSecrets).toBe(true);
	});
});
