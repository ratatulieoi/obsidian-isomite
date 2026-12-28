import type { SecretStorage } from "obsidian";
import type { IsomiteSettings } from "./settings";
import { SetupError } from "./util/failures";

const FIELDS = ["accessKeyId", "secretAccessKey", "passphrase", "importedRecoveryKey"] as const;
type SecretField = typeof FIELDS[number];
export type SecretRefs = Partial<Record<SecretField, string>>;

function prefix(field: SecretField): string {
	return `isomite-${field.toLowerCase()}-`;
}

// A settings file must not be able to name an arbitrary Obsidian secret.
function validRef(field: SecretField, id: unknown): id is string {
	return typeof id === "string" && id.startsWith(prefix(field)) &&
		/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/.test(id.slice(prefix(field).length));
}

function withoutSecrets(settings: Partial<IsomiteSettings>): Partial<IsomiteSettings> {
	const data = { ...settings };
	for (const field of FIELDS) delete data[field];
	delete data.secretRefs;
	delete data.previousSecretRefs;
	delete data.previousCredentials;
	delete data.secretBackupPending;
	if ("secretMigration" in data) delete data.secretMigration;
	return data;
}

class SecretState {
	refs: SecretRefs = {};
	legacy: SecretRefs = {};
	previousRefs: SecretRefs = {};
	previousCredentials: SecretRefs = {};
	missing = new Set<SecretField>();
	needsMigration = false;
	pending = false;
}

/** SecretStorage.setSecret can return before persistence. Only the user's
 * confirmation of an independent backup lets us retire the original copies. */
export class LocalSecrets {
	private state = new SecretState();

	constructor(private readonly storage: Pick<SecretStorage, "getSecret" | "setSecret">) {}

	get needsMigration(): boolean {
		return this.state.needsMigration;
	}

	get pending(): boolean {
		return this.state.pending;
	}

	get missingSecrets(): boolean {
		return this.state.missing.size > 0;
	}

	load(saved: Partial<IsomiteSettings>): Partial<IsomiteSettings> {
		const settings = withoutSecrets(saved);
		const state = new SecretState();
		state.pending = saved.secretBackupPending === true;
		for (const field of FIELDS) {
			// Superseded credentials are for recovery only. Never fall back to them.
			const previous = saved.previousSecretRefs?.[field];
			const archived = saved.previousCredentials?.[field];
			if (validRef(field, previous)) state.previousRefs[field] = previous;
			if (typeof archived === "string" && archived) state.previousCredentials[field] = archived;

			const id = saved.secretRefs?.[field];
			let secret: string | null = null;
			if (validRef(field, id)) {
				state.refs[field] = id;
				secret = this.read(id);
			}
			// An older plugin can leave stale references beside newer plaintext.
			const legacy = typeof saved[field] === "string" ? saved[field] : "";
			if (legacy) {
				state.legacy[field] = legacy;
				if (legacy !== secret) {
					state.needsMigration = true;
					if (id !== undefined) settings.encryptionVerified = false;
				}
			}
			if (legacy || state.previousRefs[field] || state.previousCredentials[field]) state.pending = true;
			settings[field] = legacy || secret || "";
			if (id !== undefined && !settings[field]) state.missing.add(field);
		}
		this.state = state;
		if (this.missingSecrets || !settings.accessKeyId || !settings.secretAccessKey ||
			(!settings.passphrase && !settings.importedRecoveryKey)) settings.encryptionVerified = false;
		return settings;
	}

	/** Call commit only after reading the complete replacement settings from disk. */
	stage(settings: IsomiteSettings, confirmBackup = false) {
		const data = withoutSecrets(settings);
		const next = confirmBackup ? this.confirmed(settings) : this.prepare(settings);
		Object.assign(data, next.legacy);
		data.secretRefs = { ...next.refs };
		if (Object.keys(next.previousRefs).length) data.previousSecretRefs = { ...next.previousRefs };
		if (Object.keys(next.previousCredentials).length) data.previousCredentials = { ...next.previousCredentials };
		if (next.pending) data.secretBackupPending = true;
		return { data, commit: () => { this.state = next; } };
	}

	// Confirmation must never create or repair a reference in the same save.
	private confirmed(settings: IsomiteSettings): SecretState {
		const { refs } = this.state;
		const matches = FIELDS.every((field) => {
			const id = refs[field];
			return id ? !!settings[field] && this.read(id) === settings[field] : !settings[field];
		});
		if (!matches || this.needsMigration || this.missingSecrets || !Object.keys(refs).length) {
			throw new SetupError("Could not confirm the backup. Save your credentials and verify encryption first.");
		}
		const next = new SecretState();
		next.refs = { ...refs };
		return next;
	}

	private prepare(settings: IsomiteSettings): SecretState {
		const next = new SecretState();
		next.pending = this.pending;
		next.previousRefs = { ...this.state.previousRefs };
		next.previousCredentials = { ...this.state.previousCredentials };
		for (const field of FIELDS) {
			const value = settings[field];
			const previous = this.state.refs[field];
			if (value) {
				next.refs[field] = this.store(field, value, previous);
			} else if (previous && this.state.missing.has(field) && !settings.encryptionVerified) {
				next.refs[field] = previous;
				next.missing.add(field);
			}
			if (next.refs[field] !== previous) {
				next.pending = true;
				// Another edit may also be memory-only. Keep the original reference.
				if (previous) next.previousRefs[field] ??= previous;
			}
			const legacy = this.state.legacy[field];
			if (legacy) {
				if (legacy === value) next.legacy[field] = legacy;
				else next.previousCredentials[field] ??= legacy;
			}
		}
		return next;
	}

	private read(id: string): string | null {
		try {
			return this.storage.getSecret(id);
		} catch {
			// An unavailable store must not prevent the user from opening setup.
			return null;
		}
	}

	private store(field: SecretField, value: string, previous?: string): string {
		try {
			if (previous && this.storage.getSecret(previous) === value) return previous;
			// Never overwrite a reference the last successful save may still need.
			const id = prefix(field) + crypto.randomUUID();
			if (this.storage.getSecret(id) === null) {
				this.storage.setSecret(id, value);
				if (this.storage.getSecret(id) === value) return id;
			}
		} catch {
			// Storage errors may contain credentials. Only expose a fixed message.
		}
		throw new SetupError("Could not verify credentials in Obsidian secret storage. Settings were not saved.");
	}
}
