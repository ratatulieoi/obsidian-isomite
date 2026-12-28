import { App, Notice, PluginSettingTab, Setting, SettingDefinition, SettingDefinitionItem, TextComponent } from "obsidian";
import type IsomitePlugin from "../main";
import { isR2BucketName, parseR2Endpoint } from "./r2/endpoint";
import type { SecretRefs } from "./secrets";
import { DEFAULT_SCOPE_PATTERNS, SCOPE_GROUPS, sameRules, validateIgnorePatterns } from "./sync/ignore";
import { SetupError } from "./util/failures";
import { errorMessage, UserErrorContext, userErrorMessage } from "./util/error";

export type SetupMode = "initialize" | "pair";
export type SettingsPatch = Partial<IsomiteSettings> | ((current: Readonly<IsomiteSettings>) => Partial<IsomiteSettings> | undefined);

export interface IsomiteSettings {
	setupMode: SetupMode;
	endpoint: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	passphrase: string;
	importedRecoveryKey: string;
	secretRefs?: SecretRefs;
	/** Previous credentials are retained only until the user confirms an independent backup. */
	previousSecretRefs?: SecretRefs;
	previousCredentials?: SecretRefs;
	secretBackupPending?: boolean;
	scopeVersion?: 1;
	encryptionVerified: boolean;
	deviceId: string;
	deviceName: string;
	vaultId: string;
	encryptedSyncBaseline: string;
	encryptedSyncJournal: string;
	customIgnorePatterns: string[];
	confirmedIgnorePatterns?: string[];
	ignorePatternsDirty: boolean;
	syncOnStartup: boolean;
	syncOnSave: boolean;
	lastSuccessfulSync?: string;
	/** Only this approved setup may retry with staged objects and no published head. */
	firstUpload?: { endpoint: string; bucket: string; vaultId: string };
}

export const DEFAULT_SETTINGS: IsomiteSettings = {
	setupMode: "initialize",
	scopeVersion: 1,
	endpoint: "",
	bucket: "",
	accessKeyId: "",
	secretAccessKey: "",
	passphrase: "",
	importedRecoveryKey: "",
	encryptionVerified: false,
	deviceId: "",
	deviceName: "",
	vaultId: "",
	encryptedSyncBaseline: "",
	encryptedSyncJournal: "",
	customIgnorePatterns: [...DEFAULT_SCOPE_PATTERNS],
	ignorePatternsDirty: false,
	syncOnStartup: false,
	syncOnSave: false,
};

const SETUP_FIELDS = ["endpoint", "bucket", "accessKeyId", "secretAccessKey", "passphrase"] as const;
type SetupField = typeof SETUP_FIELDS[number];
type SetupDraft = Partial<Pick<IsomiteSettings, SetupField>>;
const isScopePattern = (pattern: string) => DEFAULT_SCOPE_PATTERNS.includes(pattern);
const scopeForKey = (key: string) => SCOPE_GROUPS.find((_, i) => key === `scope:${i}`);

export class IsomiteSettingTab extends PluginSettingTab {
	private draft: SetupDraft = {};
	private displayedGlobs?: string[];
	private working = false;

	constructor(
		app: App,
		private readonly plugin: IsomitePlugin
	) {
		super(app, plugin);
	}

	private busy = () => this.working || this.plugin.isSyncBusy();
	private rulesLocked = () => this.busy() || !this.plugin.canEditRules();
	private hasDraft = () => Object.keys(this.draft).length > 0;

	getSettingDefinitions(): SettingDefinitionItem[] {
		const connected = () => {
			const { vaultId, confirmedIgnorePatterns, encryptedSyncBaseline, encryptedSyncJournal } = this.plugin.settings;
			return Boolean((vaultId && confirmedIgnorePatterns) || encryptedSyncBaseline || encryptedSyncJournal);
		};
		const manual = () => this.plugin.settings.setupMode !== "pair";
		return [
			{
				type: "group",
				heading: "Setup",
				items: [
					{
						name: "This device",
						desc: "Set up a new bucket, recover an existing vault or use a pairing code from another device.",
						control: {
							type: "dropdown",
							key: "setupMode",
							disabled: () => this.busy() || this.hasDraft() || (manual() && connected()),
							options: {
								initialize: "Initialize or connect to bucket",
								pair: "Pair to existing Isomite vault",
							},
						},
					},
					{
						name: "Confirm your credential backup",
						desc: "Save your R2 credentials and passphrase or recovery key outside the vault. Restart Obsidian and check that they still work. Confirming removes old plaintext credentials and previous secret references from plugin settings. Obsidian cannot confirm that it saved new secrets to disk.",
						visible: () => this.plugin.migrationPending(),
						render: this.action("I have a backup", "encryption", async () => {
							await this.plugin.confirmCredentialBackup();
						}, () => this.plugin.isSyncReady()),
					},
					{
						name: "Protect your credentials",
						desc: "Isomite uses Obsidian secret storage. Other plugins can read these secrets. If a pairing code leaks, revoke its R2 token and replace it on every device. Use a new bucket and passphrase to replace the exposed encryption key.",
					},
				],
			},
			{
				type: "group",
				heading: "Pair to existing Isomite vault",
				visible: () => !manual(),
				items: [
					{
						name: "Pairing code",
						desc: "Paste the code from a connected device. Anyone with the code can read and change the synced vault.",
						render: this.secretImport("Pairing code", "Import and connect", "pairing-import", async (code) => {
							await this.plugin.importPairingCode(code);
							new Notice("Pairing code verified. Name this device, then select Sync to review the files.");
						}),
					},
				],
			},
			{
				type: "group",
				heading: "Cloudflare R2 and passphrase",
				visible: manual,
				items: [
					...this.setupEditors(),
					{
						name: "Test connection",
						desc: "Check whether the bucket is empty. This read-only check does not change R2.",
						aliases: ["R2 connection"],
						render: this.action("Test connection", "connection", async () => {
							const result = await this.plugin.testR2Connection();
							new Notice(`Connected to R2. The bucket is ${result.objectCount === 0 ? "empty" : "not empty"}.`);
						}),
					},
				],
			},
			{
				type: "group",
				heading: "Vault encryption",
				visible: manual,
				items: [
					{
						name: encryptionStatusName(this.plugin.getEncryptionStatus()),
						desc: encryptionStatusDescription(this.plugin.getEncryptionStatus()),
					},
					{
						name: "Verify vault encryption",
						desc: "For a new vault, this creates encryption metadata in a dedicated empty bucket. For an existing vault, this checks the saved passphrase or imported recovery key.",
						aliases: ["verify passphrase", "initialize bucket"],
						render: this.action("Verify encryption", "encryption", async () => {
							await this.plugin.initializeOrVerifyEncryption();
							new Notice(connected() ? "Encryption verified." : "Encryption verified. If this bucket already has a vault, select Recover an existing vault.");
						}),
					},
					{
						name: "Recovery key",
						desc: "Use this key if you forget the passphrase. Store it outside this vault and clear your clipboard history.",
						aliases: ["backup encryption key"],
						render: this.action("Copy recovery key", "recovery-export", async () => {
							await this.plugin.copyRecoveryKey();
							new Notice("Recovery key copied. Store it safely outside the vault.");
						}, () => this.plugin.settings.encryptionVerified),
					},
					{
						name: "Recovery key in use",
						desc: "The imported key takes priority over the passphrase. Before clearing it, save a copy elsewhere. Then verify your passphrase.",
						visible: () => Boolean(this.plugin.settings.importedRecoveryKey),
						render: this.action("Clear recovery key", "recovery-import", async () => {
							await this.saveSetup({ importedRecoveryKey: "" });
						}),
					},
					{
						name: "Unlock with recovery key",
						desc: "If you forgot the passphrase, import the recovery key for this bucket. This unlocks the data but does not connect a new device.",
						aliases: ["restore encryption key"],
						visible: () => !this.plugin.settings.importedRecoveryKey,
						render: this.secretImport("Recovery key", "Import", "recovery-import", async (key) => {
							await this.plugin.importAndVerifyRecoveryKey(key);
							new Notice("Recovery key imported and verified.");
						}),
					},
					{
						name: "Recover an existing vault",
						desc: "No pairing code? Save your R2 details and original passphrase, or import your recovery key. Isomite reads the existing vault without changing R2. Confirm its identity before syncing.",
						visible: () => !connected(),
						render: this.action("Recover an existing vault", "encryption", async () => {
							await this.plugin.recoverExistingVault();
							if (connected()) new Notice("Vault connected. Select Sync to review the files before downloading.");
						}),
					},
				],
			},
			{
				type: "group",
				heading: "Synchronization",
				visible: manual,
				items: [
					{
						name: "Sync status",
						desc: this.plugin.getSyncStatus(),
						render: (setting) => { setting.descEl.setAttribute("role", "status"); },
					},
					{
						name: "Device name",
						desc: "Shown in sync history so you know which device saved each change.",
						control: { type: "text", key: "deviceName", placeholder: "My laptop", disabled: this.busy, validate: deviceNameError },
					},
					{
						name: "Pair another device",
						desc: "This code includes your R2 credentials and encryption key or passphrase. Keep it outside the vault and clear your clipboard history.",
						aliases: ["pairing code", "new device"],
						visible: () => Boolean(this.plugin.settings.vaultId && this.plugin.settings.encryptedSyncBaseline),
						render: this.action("Copy pairing code", "pairing-export", async () => {
							await this.plugin.copyPairingCode();
							new Notice("Pairing code copied. Anyone with this code can access your vault.", 10_000);
						}, () => this.plugin.isSyncReady()),
					},
					{
						name: "Sync now",
						desc: "Review changes before applying them. The first upload creates a local ZIP in .isomite-backups/. Isomite does not encrypt this ZIP.",
						aliases: ["manual sync", "sync now"],
						render: this.action(this.plugin.isSyncBusy() ? "Sync in progress…" : "Sync", "sync", async () => {
							const sync = this.plugin.reviewAndSync();
							this.update();
							await sync;
						}, () => this.plugin.isSyncReady()),
					},
					{
						name: "Verify all files",
						desc: "Read every file in scope before review. Use this after an external restore or if a change is missing. Large vaults take longer.",
						render: this.action("Verify and review", "sync", () => this.plugin.reviewAndSync(false, true), () => this.plugin.isSyncReady()),
					},
					{
						name: "Sync history",
						desc: "See when this vault changed and which device saved each revision.",
						visible: () => Boolean(this.plugin.settings.encryptedSyncBaseline),
						render: this.action("View history", "history", () => this.plugin.openSyncHistory(), () => this.plugin.isSyncReady()),
					},
					{
						name: "Check on startup",
						desc: "Check for changes when Obsidian starts. Matching files can update the local checkpoint. Select Sync to review and apply changes.",
						aliases: ["automatic sync", "sync on startup"],
						control: { type: "toggle", key: "syncOnStartup", disabled: this.busy },
					},
					{
						name: "Check after saves",
						desc: "Check for changes after 30 seconds without edits. Checks never write to R2 or change your notes.",
						aliases: ["save trigger", "automatic sync", "sync after saves"],
						control: { type: "toggle", key: "syncOnSave", disabled: this.busy },
					},
				],
			},
			{
				type: "group",
				heading: "Sync scope",
				visible: manual,
				items: [
					{
						name: "Shared by all paired devices",
						desc: "Update Isomite on every device before changing scope. Older versions may sync private plugin data or treat exclusions as deletions. Review and confirm changes in Sync.",
					},
					{
						name: "Rules not loaded",
						desc: "Select Sync to load the vault's current rules before editing them.",
						visible: () => !this.busy() && !this.plugin.canEditRules(),
					},
					{
						name: "Scope changes pending review",
						desc: "This device has a draft. Select Sync to review it before it takes effect on other devices.",
						visible: () => this.plugin.settings.ignorePatternsDirty,
					},
					...SCOPE_GROUPS.map((group, index): SettingDefinition => ({
						name: group.name,
						desc: scopeDescription(group, this.plugin.settings.customIgnorePatterns),
						control: { type: "toggle", key: `scope:${index}`, disabled: this.rulesLocked },
					})),
					{
						name: "Advanced exclusions",
						desc: "Enter one glob per line. These rules exclude files even if a scope switch is on. The switches manage their own patterns separately.",
						aliases: ["exclude files", "ignore folders", "glob", "global ignore patterns"],
						control: {
							type: "textarea",
							key: "customIgnorePatternsText",
							placeholder: "Private/**\nArchive/*.zip",
							rows: 4,
							disabled: this.rulesLocked,
							validate: (value) => {
								try { advancedPatterns(value); }
								catch (error) { return errorMessage(error); }
							},
						},
					},
				],
			},
		];
	}

	private setupEditors(): SettingDefinition[] {
		const editors = new Map<SetupField, { setting: Setting; text: TextComponent }>();
		const field = (key: SetupField, name: string, desc: string, placeholder: string): SettingDefinition => ({
			name, desc,
			render: (setting) => {
				setting.addText((text) => {
					editors.set(key, { setting, text });
					if (key !== "endpoint" && key !== "bucket") mask(text);
					text.inputEl.setAttribute("aria-label", name);
					text.setDisabled(this.busy()).setPlaceholder(placeholder).setValue(this.setupValue(key));
					text.onChange((raw) => {
						if (this.busy()) return text.setValue(this.setupValue(key));
						const value = key === "passphrase" ? raw : raw.trim();
						const parsed = key === "endpoint" ? parseR2Endpoint(value) : null;
						this.stage(key, parsed?.endpoint ?? value);
						if (parsed?.bucket) {
							this.stage("bucket", parsed.bucket);
							const bucket = editors.get("bucket");
							if (bucket) {
								bucket.text.setValue(parsed.bucket);
								showError(bucket.setting, bucket.text, null);
							}
						}
						showError(setting, text, setupError(key, value));
						this.refreshDomState();
					});
					text.inputEl.addEventListener("blur", () => { text.setValue(this.setupValue(key)); });
				});
				return () => { editors.delete(key); };
			},
		});
		return [
			field("endpoint", "S3 API endpoint", "Include the bucket name in the URL to fill the next field automatically.", "https://<ACCOUNT_ID>.r2.cloudflarestorage.com/<BUCKET>"),
			field("bucket", "R2 bucket name", "Use the exact name shown in Cloudflare R2.", "my-obsidian-vault"),
			field("accessKeyId", "Access key ID", "Use an R2 API token with Object Read & Write permission for this bucket only.", "R2 access key ID"),
			field("secretAccessKey", "Secret access key", "Cloudflare shows this key only when you create the token.", "R2 secret access key"),
			field("passphrase", "Vault passphrase", "Save a copy outside this vault. For an existing vault, enter its original passphrase or import a recovery key below. Editing this field does not rotate the vault key.", "Use a long, unique passphrase"),
			{
				name: "Unsaved setup changes",
				desc: "Save these details on this device before testing the connection or verifying encryption.",
				visible: this.hasDraft,
				render: (setting) => {
					setting.addButton((button) => {
						button.setButtonText("Save").setCta().setDisabled(this.busy());
						button.onClick(async () => {
							if (this.busy() || !this.hasDraft()) return;
							for (const key of SETUP_FIELDS) {
								const message = setupError(key, this.setupValue(key));
								const editor = editors.get(key);
								if (!message) continue;
								if (editor) {
									showError(editor.setting, editor.text, message);
									editor.text.inputEl.focus();
								} else new Notice(message);
								return;
							}
							this.working = true;
							setting.setDisabled(true);
							try {
								if (await this.saveSetup(this.draft)) this.draft = {};
							} finally {
								this.working = false;
								this.update();
							}
						});
					}).addButton((button) => {
						button.setButtonText("Discard").setDisabled(this.busy());
						button.onClick(() => {
							if (this.busy()) return;
							this.draft = {};
							this.update();
						});
					});
				},
			},
		];
	}

	private setupValue(key: SetupField): string {
		return this.draft[key] ?? this.plugin.settings[key];
	}

	private stage(key: SetupField, value: string): void {
		if (value === this.plugin.settings[key]) delete this.draft[key];
		else this.draft[key] = value;
	}

	private async saveSetup(changes: SetupDraft & { importedRecoveryKey?: string }): Promise<boolean> {
		try {
			await this.plugin.saveSettings({ ...changes, encryptionVerified: false });
			this.plugin.clearCachedEncryptionKeys();
			return true;
		} catch {
			new Notice("Setup was not saved. Check Obsidian secret storage and vault write access, then try again.", 10_000);
			return false;
		}
	}

	private secretImport(label: string, button: string, context: UserErrorContext, run: (code: string) => Promise<void>) {
		return (setting: Setting) => {
			setting.addText((text) => {
				mask(text);
				text.inputEl.setAttribute("aria-label", label);
				text.setPlaceholder(`Paste ${label.toLowerCase()}`).setDisabled(this.busy());
				text.onChange(() => showError(setting, text, null));
				this.action(button, context, () => run(text.getValue().trim()), () => true, () => {
					if (text.getValue().trim()) return true;
					showError(setting, text, `Paste a ${label.toLowerCase()} first.`);
					text.inputEl.focus();
					return false;
				})(setting);
			});
		};
	}

	private action(label: string, context: UserErrorContext, run: () => Promise<void>, ready = () => true, validate = () => true) {
		return (setting: Setting) => {
			setting.addButton((button) => {
				button.setButtonText(label).setDisabled(this.busy() || !ready());
				if (context === "sync" || context === "pairing-import") button.setCta();
				button.onClick(async () => {
					if (this.busy() || !ready()) return;
					if (this.hasDraft()) {
						new Notice("Save or discard your R2 and passphrase changes first.");
						return;
					}
					if (!validate()) return;
					this.working = true;
					setting.setErrorMessage(null).setDisabled(true);
					this.refreshDomState();
					try {
						await run();
					} catch (error) {
						const message = userErrorMessage(context, error);
						new Notice(message, 10_000);
						setting.setErrorMessage(message).setDisabled(false);
						setting.errorEl?.setAttribute("role", "alert");
						return;
					} finally {
						this.working = false;
						this.refreshDomState();
					}
					this.update();
				});
			});
		};
	}

	getControlValue(key: string): unknown {
		const settings = this.plugin.settings;
		switch (key) {
			case "setupMode":
			case "deviceName":
			case "syncOnStartup":
			case "syncOnSave":
				return settings[key];
			case "bucket":
			case "accessKeyId":
				return this.setupValue(key);
			case "customIgnorePatternsText":
				this.displayedGlobs = settings.customIgnorePatterns.filter((pattern) => !isScopePattern(pattern));
				return this.displayedGlobs.join("\n");
			default:
				return scopeForKey(key)?.patterns.every((pattern) => !settings.customIgnorePatterns.includes(pattern));
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (this.busy()) return;
		let patch: SettingsPatch;
		switch (key) {
			case "setupMode":
				if (this.hasDraft() || (value !== "initialize" && value !== "pair")) return;
				patch = { setupMode: value };
				break;
			case "bucket":
			case "accessKeyId":
				if (typeof value === "string") this.stage(key, value.trim());
				this.refreshDomState();
				return;
			case "deviceName":
				if (typeof value !== "string" || deviceNameError(value)) return;
				patch = { deviceName: value.trim() };
				break;
			case "syncOnStartup":
			case "syncOnSave":
				if (typeof value !== "boolean") return;
				patch = { [key]: value };
				break;
			default: {
				if (this.rulesLocked()) return;
				if (key === "customIgnorePatternsText" && typeof value === "string") {
					const previous = this.displayedGlobs;
					const updated = advancedPatterns(value);
					this.displayedGlobs = updated;
					patch = (current) => {
						if (previous && !sameRules(previous, current.customIgnorePatterns.filter((pattern) => !isScopePattern(pattern)))) {
							throw new SetupError("The shared exclusions changed. Review the updated list and enter your edit again.");
						}
						return rulePatch(current, [...current.customIgnorePatterns.filter(isScopePattern), ...updated]);
					};
				} else {
					const group = scopeForKey(key);
					if (!group || typeof value !== "boolean") return;
					patch = (current) => {
						const next = current.customIgnorePatterns.filter((pattern) => !group.patterns.includes(pattern));
						if (!value) next.push(...group.patterns);
						return rulePatch(current, next);
					};
				}
				break;
			}
		}
		try {
			await this.plugin.saveSettings(patch);
			this.refreshDomState();
		} catch (error) {
			this.update();
			new Notice(error instanceof SetupError ? error.message : "Could not save settings. Check Obsidian secret storage and vault write access.", 10_000);
		}
		if (key === "setupMode") this.update();
	}
}

function rulePatch(current: Readonly<IsomiteSettings>, next: string[]): Partial<IsomiteSettings> | undefined {
	if (!sameRules(current.customIgnorePatterns, next)) return { customIgnorePatterns: next.sort(), ignorePatternsDirty: true };
}

function scopeDescription(group: typeof SCOPE_GROUPS[number], current: string[]): string {
	const omitted = group.patterns.filter((pattern) => !current.includes(pattern));
	if (!omitted.length || omitted.length === group.patterns.length) return group.description;
	return `${group.description} Only some of these files are excluded. Turn this switch on and back off to exclude the whole group.`;
}

function advancedPatterns(text: string): string[] {
	const patterns = validateIgnorePatterns(text.split("\n"));
	if (patterns.some(isScopePattern)) throw new Error("Use the sync scope switches to change built-in exclusions.");
	return patterns;
}

function mask(text: TextComponent): void {
	text.inputEl.type = "password";
	text.inputEl.autocomplete = "off";
	text.inputEl.autocapitalize = "none";
	text.inputEl.spellcheck = false;
	text.inputEl.setAttribute("autocorrect", "off");
}

function showError(setting: Setting, text: TextComponent, message: string | null): void {
	setting.setErrorMessage(message);
	text.inputEl.setCustomValidity(message ?? "");
	text.inputEl.setAttribute("aria-invalid", String(Boolean(message)));
	if (message && setting.errorEl) {
		setting.errorEl.id ||= `isomite-error-${crypto.randomUUID()}`;
		setting.errorEl.setAttribute("role", "alert");
		text.inputEl.setAttribute("aria-errormessage", setting.errorEl.id);
	} else {
		text.inputEl.removeAttribute("aria-errormessage");
	}
}

function setupError(field: SetupField, value: string): string | null {
	switch (field) {
		case "endpoint": return parseR2Endpoint(value) ? null : "Enter the HTTPS S3 API endpoint shown in Cloudflare R2.";
		case "bucket": return isR2BucketName(value) ? null : "Enter a 3 to 63 character bucket name using lowercase letters, numbers and internal hyphens.";
		case "accessKeyId": return value ? null : "Enter the access key ID from your R2 token.";
		case "secretAccessKey": return value ? null : "Enter the secret access key from your R2 token.";
		case "passphrase": return value && !value.trim() ? "Enter a passphrase that contains more than spaces." : null;
	}
}

function deviceNameError(value: string): string | undefined {
	if (!value.trim() || value.trim().length > 80) return "Enter a device name between 1 and 80 characters.";
}

function encryptionStatusName(status: "missing" | "unverified" | "encrypted"): string {
	switch (status) {
		case "missing": return "Encryption not set up";
		case "unverified": return "Encryption needs verification";
		case "encrypted": return "Vault is encrypted";
	}
}

function encryptionStatusDescription(status: "missing" | "unverified" | "encrypted"): string {
	switch (status) {
		case "missing": return "Save a vault passphrase above or import a recovery key below. Sync is disabled until encryption is ready.";
		case "unverified": return "Verify the passphrase or recovery key before syncing.";
		case "encrypted": return "This device can unlock the vault. Files, filenames and sync history are encrypted before upload.";
	}
}
