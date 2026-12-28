import { App, PluginSettingTab, Setting, type SettingDefinition, type SettingDefinitionItem, type SettingDefinitionPage, setIcon, TextComponent } from "obsidian";
import type IsomitePlugin from "../main";
import { customRules, replaceCustomRules, rulePatch, scopePages, validateCustomRules } from "./exclusions";
import { notify } from "./notifications";
import { isR2BucketName, parseR2Endpoint } from "./r2/endpoint";
import type { SecretRefs } from "./secrets";
import { DEFAULT_SCOPE_PATTERNS, EXCLUSION_PRESETS, SCOPE_GROUPS } from "./sync/ignore";
import { SetupError } from "./util/failures";
import { type UserErrorContext, userErrorMessage } from "./util/error";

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
const scopeForKey = (key: string) => SCOPE_GROUPS.find((_, i) => key === `scope:${i}`);
const presetForKey = (key: string) => EXCLUSION_PRESETS.find((_, i) => key === `exclude:${i}`);
const methods = [
	{ id: "initialize", icon: "cloud", name: "New vault", desc: "Start with an empty R2 bucket." },
	{ id: "pair", icon: "link", name: "Pair device", desc: "Use a code from another device." },
	{ id: "recover", icon: "history", name: "Recover vault", desc: "Connect to R2 without a code." },
] as const;

export class IsomiteSettingTab extends PluginSettingTab {
	private draft: SetupDraft = {};
	private displayedGlobs?: string[];
	private checkedPath = "";
	private working = false;
	private recovering = false;
	private wasBusy = false;
	private refreshOverview?: () => void;

	constructor(app: App, private readonly plugin: IsomitePlugin) {
		super(app, plugin);
		this.icon = "refresh-cw";
	}

	private busy = () => this.working || this.plugin.isSyncBusy();
	private rulesLocked = () => this.busy() || !this.plugin.canEditRules();
	private hasDraft = () => Object.keys(this.draft).length > 0;
	private ready = () => this.plugin.isSyncReady();
	private connected = () => {
		const { vaultId, confirmedIgnorePatterns, encryptedSyncBaseline, encryptedSyncJournal } = this.plugin.settings;
		return Boolean((vaultId && confirmedIgnorePatterns) || encryptedSyncBaseline || encryptedSyncJournal);
	};

	refreshSyncState(): void {
		this.refreshOverview?.();
		const busy = this.plugin.isSyncBusy();
		if (this.wasBusy === busy) return;
		this.wasBusy = busy;
		if (this.containerEl?.isConnected && !this.working) this.refreshDomState();
	}

	hide(): void {
		this.checkedPath = "";
		super.hide();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const s = this.plugin.settings;
		const paired = this.connected();
		const setup = !paired && (!this.ready() || this.recovering);
		const pairing = !paired && s.setupMode === "pair";
		const backup: SettingDefinition = {
			name: "Confirm your credential backup",
			desc: "Back up your R2 keys and passphrase or recovery key outside the vault. Restart and verify before clearing old credentials.",
			visible: () => this.plugin.migrationPending() && this.ready(),
			render: setting => {
				setting.setClass("isomite-warning");
				this.action("I have a backup", "encryption", () => this.plugin.confirmCredentialBackup(), this.ready)(setting);
			},
		};
		const pages = scopePages(this.plugin, {
			locked: this.rulesLocked,
			refresh: () => this.update(),
			path: this.checkedPath,
			onPath: path => { this.checkedPath = path; },
			bulk: setting => this.bulkRules(setting),
		});
		const connectionItems = this.connectionSettings(paired);
		const connection: SettingDefinitionPage = {
			type: "page", name: "Connection and security", visible: !setup,
			desc: this.hasDraft() ? "Save or discard your changes before syncing." : this.ready()
				? "R2 credentials, encryption and recovery key" : "Check your credentials and verify encryption here.",
			items: connectionItems,
		};
		if (setup) {
			const start: SettingDefinitionItem[] = [{
				type: "group", cls: "isomite-settings isomite-methods", heading: "Connect this device",
				items: [{ name: "Setup method", aliases: ["pairing", "recover", "new vault"], render: setting => this.setupPicker(setting) }],
			}];
			if (pairing) return [...start, {
				type: "group", cls: "isomite-settings", items: [{
					name: "Pairing code", desc: "On your other device, open Isomite and select Copy pairing code. Keep this code private.",
					render: this.secretImport("Pairing code", "Import and connect", "pairing-import", async code => {
						await this.plugin.importPairingCode(code);
						notify({ title: "Device paired", detail: "Select Sync to review files.", tone: "success" });
					}),
				}],
			}];
			// Keep the active connection subpage available if editing an unpaired
			// vault invalidated verification. The setup screen itself shows the form.
			return [...start, ...connectionItems, {
				type: "group", heading: "Files", cls: "isomite-settings", items: [...pages, connection],
			}];
		}
		return [
			{
				type: "group", cls: "isomite-settings isomite-home", items: [
					{ name: "Sync status", aliases: ["sync now", "sync history", "last sync"], render: setting => this.overview(setting) },
					backup,
				],
			},
			{
				type: "group", heading: "Files", cls: "isomite-settings", items: [
					...pages,
					{ name: "Changes waiting for review", desc: "Select Sync to review exclusions for all devices.", visible: () => this.plugin.settings.ignorePatternsDirty },
				],
			},
			{
				type: "group", heading: "This device", cls: "isomite-settings", items: [
					{ name: "Device name", desc: "Shown in sync history.", control: { type: "text", key: "deviceName", placeholder: "My laptop", disabled: this.busy, validate: deviceNameError } },
					{ name: "Check on startup", desc: "Look for changes when Obsidian opens.", aliases: ["automatic sync"], control: { type: "toggle", key: "syncOnStartup", disabled: this.busy } },
					{ name: "Check after saves", desc: "Wait 30 seconds after edits. Checks never change notes or R2.", aliases: ["automatic sync"], control: { type: "toggle", key: "syncOnSave", disabled: this.busy } },
				],
			},
			{
				type: "group", heading: "Vault", cls: "isomite-settings", items: [
					{
						name: "Pair another device", desc: "Anyone with this code can read and edit your vault.",
						visible: () => Boolean(this.plugin.settings.vaultId && this.plugin.settings.encryptedSyncBaseline),
						render: this.action("Copy pairing code", "pairing-export", async () => {
							await this.plugin.copyPairingCode();
							notify({ title: "Pairing code copied", detail: "Paste it on the other device, then clear clipboard history.", tone: "warning" });
						}, this.ready),
					},
					connection,
					{ name: "Verify all files", desc: "Recheck every file after a restore or missing edit.", render: this.action("Verify and review", "sync", () => this.plugin.reviewAndSync(false, true), this.ready) },
				],
			},
		];
	}

	private overview(setting: Setting): () => void {
		setting.setClass("isomite-overview");
		setting.infoEl.setAttr("role", "status");
		const icon = setting.settingEl.createSpan({ cls: "isomite-icon", attr: { "aria-hidden": true } });
		setting.settingEl.prepend(icon);
		if (this.ready()) this.action("Sync", "sync", () => this.plugin.reviewAndSync(), this.ready, true)(setting);
		if (this.ready() && this.plugin.settings.encryptedSyncBaseline) this.action("View history", "history", () => this.plugin.openSyncHistory(), this.ready)(setting);
		const render = () => {
			const { title, tone, detail } = this.plugin.getSyncSummary();
			const { lastSuccessfulSync, bucket } = this.plugin.settings;
			setting.settingEl.setAttr("data-tone", tone);
			setIcon(icon, tone === "error" || tone === "warning" ? "triangle-alert" : tone === "progress" ? "refresh-cw" : tone === "success" ? "cloud-check" : "cloud");
			setting.setName(title).setDisabled(this.busy());
			setting.descEl.empty();
			setting.descEl.createDiv({ text: [bucket, lastSuccessfulSync && `Last sync: ${new Date(lastSuccessfulSync).toLocaleString()}`].filter(Boolean).join(" · ") });
			if (detail) setting.descEl.createDiv({ text: detail, cls: "isomite-status-detail" });
		};
		render();
		this.refreshOverview = render;
		return () => {
			icon.remove();
			if (this.refreshOverview === render) this.refreshOverview = undefined;
		};
	}

	private setupPicker(setting: Setting): void {
		setting.setClass("isomite-picker");
		const active = this.recovering ? "recover" : this.plugin.settings.setupMode;
		const choices = setting.controlEl;
		choices.setAttrs({ role: "group", "aria-label": "Connect this device" });
		for (const method of methods) {
			setting.addButton(button => {
				const item = button.buttonEl;
				item.setAttr("aria-pressed", method.id === active ? "true" : "false");
				setIcon(item.createSpan({ attr: { "aria-hidden": true } }), method.icon);
				item.createEl("strong", { text: method.name });
				item.createSpan({ text: method.desc });
				button.onClick(async () => {
					if (this.busy() || this.connected() || method.id === active) return;
					if (this.hasDraft()) return this.unsaved();
					const mode = method.id === "pair" ? "pair" : "initialize";
					this.working = true;
					setting.setDisabled(true);
					try {
						if (mode !== this.plugin.settings.setupMode) await this.plugin.saveSettings({ setupMode: mode });
						this.recovering = method.id === "recover";
					} catch (error) {
						this.saveError(error);
					} finally {
						this.working = false;
						this.update();
						choices.querySelector<HTMLButtonElement>("button[aria-pressed=true]")?.focus({ preventScroll: true });
					}
				});
			});
		}
	}

	private connectionSettings(paired: boolean): SettingDefinitionItem[] {
		const settings = this.plugin.settings;
		const recovering = !paired && this.recovering;
		const saved = () => !!(settings.endpoint && settings.bucket && settings.accessKeyId && settings.secretAccessKey);
		const hasKey = () => Boolean(settings.passphrase || settings.importedRecoveryKey);
		const recover = {
			name: "Recover an existing vault", desc: "Check the vault identity before connecting. Nothing is uploaded.",
			render: this.action("Recover vault", "encryption", async () => {
				await this.plugin.recoverExistingVault();
				if (this.connected()) {
					this.recovering = false;
					notify({ title: "Vault connected", detail: "Select Sync to review files.", tone: "success" });
				}
			}, () => saved() && hasKey(), true),
		};
		const verify = {
			name: this.ready() ? "Encryption verified" : "Vault encryption",
			desc: paired || this.ready() ? "Check that your saved key unlocks this vault." : "Set up encryption in an empty bucket or verify your saved key.",
			render: this.action("Verify encryption", "encryption", async () => {
				await this.plugin.initializeOrVerifyEncryption();
				notify({ tone: "success", title: "Encryption verified", detail: paired ? undefined : "Select Sync to review files." });
			}, () => saved() && hasKey(), !this.ready()),
		};
		return [
			{
				type: "group", heading: "Cloudflare R2", cls: "isomite-settings isomite-connection", items: [
					...this.setupEditors(recovering || paired || this.ready()),
					{
						name: "Bucket access", desc: "Test read access without changing R2.", visible: () => saved() && !this.hasDraft(),
						render: this.action("Test connection", "connection", async () => {
							const result = await this.plugin.testR2Connection();
							notify({ tone: "success", title: "Connected to R2", detail: result.objectCount ? "The bucket contains files." : "The bucket is empty." });
						}),
					},
					{ ...(recovering ? recover : verify), visible: () => saved() && hasKey() && !this.hasDraft() },
					...(!paired && !recovering && this.ready() ? [recover] : []),
				],
			},
			{
				type: "group", heading: "Recovery key", cls: "isomite-settings", visible: () => saved() && !this.hasDraft(), items: [
					{
						name: "Back up your key", desc: "Keep it outside the vault. It unlocks your files without the passphrase.", visible: this.ready,
						render: this.action("Copy recovery key", "recovery-export", async () => {
							await this.plugin.copyRecoveryKey();
							notify({ title: "Recovery key copied", detail: "Save it securely, then clear clipboard history.", tone: "warning" });
						}, this.ready),
					},
					{
						name: "Using a recovery key", desc: "To switch back to your passphrase, back up this key before clearing it.", visible: () => !!settings.importedRecoveryKey,
						render: this.action("Clear recovery key", "recovery-import", () => this.saveSetup({ importedRecoveryKey: "" })),
					},
					{
						name: "Unlock with recovery key", desc: "Use the original key instead of a forgotten passphrase.", visible: () => !settings.importedRecoveryKey,
						render: this.secretImport("Recovery key", "Import", "recovery-import", async key => {
							await this.plugin.importAndVerifyRecoveryKey(key);
							notify({ title: "Recovery key verified", tone: "success" });
						}),
					},
				],
			},
		];
	}

	private bulkRules(setting: Setting): void {
		setting.setClass("isomite-bulk");
		const details = setting.controlEl.createEl("details");
		details.createEl("summary", { text: "Edit patterns as text" });
		details.createEl("p", { text: "One custom pattern per line. Presets are managed separately." });
		const input = details.createEl("textarea", {
			attr: { "aria-label": "Custom exclusions, one pattern per line" }, placeholder: "One pattern per line",
		});
		input.spellcheck = false;
		const apply = details.createEl("button", { text: "Save rules", type: "button", cls: "mod-cta" });
		const discard = details.createEl("button", { text: "Discard", type: "button" });
		const reset = () => {
			input.value = String(this.getControlValue("customIgnorePatternsText"));
			input.disabled = apply.disabled = this.rulesLocked();
			setting.setErrorMessage(null);
		};
		reset();
		discard.addEventListener("click", () => { reset(); details.open = false; });
		apply.addEventListener("click", () => {
			if (this.rulesLocked()) return;
			const lines = input.value.split("\n");
			try {
				const rules = validateCustomRules(lines);
				if (rules.some(rule => rule.startsWith("!") && !this.displayedGlobs?.includes(rule))) {
					throw new SetupError("A leading ! can exclude every other file. Enter only paths to exclude.");
				}
			} catch (error) {
				setting.setErrorMessage(error instanceof SetupError ? error.message : "Use vault paths without a leading / or ..");
				setting.errorEl?.setAttr("role", "alert");
				input.focus();
				return;
			}
			apply.disabled = true;
			void this.setControlValue("customIgnorePatternsText", input.value);
		});
	}

	private setupEditors(existing: boolean): SettingDefinition[] {
		const editors = new Map<SetupField, { setting: Setting; text: TextComponent }>();
		const field = (key: SetupField, name: string, desc: string, placeholder: string): SettingDefinition => ({
			name, desc,
			render: (setting) => {
				setting.setClass("isomite-field");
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
						showError(setting, text, null);
						this.refreshDomState();
					});
					text.inputEl.addEventListener("blur", () => {
						text.setValue(this.setupValue(key));
						if (this.setupValue(key)) showError(setting, text, setupError(key, this.setupValue(key)));
					});
				});
				return () => { editors.delete(key); };
			},
		});
		return [
			field("endpoint", "S3 API endpoint", "Paste the bucket URL to fill both fields.", "https://…r2.cloudflarestorage.com"),
			field("bucket", "R2 bucket name", "", "my-vault"),
			field("accessKeyId", "Access key ID", "Use an R2 token with Object Read & Write access to this bucket only.", "Access key ID"),
			field("secretAccessKey", "Secret access key", "", "Secret access key"),
			field("passphrase", "Vault passphrase", this.plugin.settings.importedRecoveryKey ? "Your imported recovery key takes priority." : existing ? "Use the original passphrase, or leave blank to import a recovery key after saving." : "Use a unique passphrase. Keep a copy outside your vault.", existing ? "Original passphrase" : "New passphrase"),
			{
				name: "Save on this device",
				desc: "Obsidian stores your keys. Other plugins can access them.",
				visible: () => this.hasDraft() || !this.plugin.settings.endpoint,
				render: (setting) => {
					setting.addButton((button) => {
						button.setButtonText("Save").setCta().setDisabled(this.busy());
						button.onClick(async () => {
							if (this.busy()) return;
							for (const key of SETUP_FIELDS) {
								const message = key === "passphrase" && !existing && !this.setupValue(key) && !this.plugin.settings.importedRecoveryKey
									? "Create a passphrase, or choose Recover vault." : setupError(key, this.setupValue(key));
								const editor = editors.get(key);
								if (!message) continue;
								if (editor) {
									showError(editor.setting, editor.text, message);
									editor.text.inputEl.focus();
								} else notify({ title: "Check your details", detail: message, tone: "warning" });
								return;
							}
							this.working = true;
							setting.setDisabled(true);
							try {
								await this.saveSetup(this.draft);
								this.draft = {};
								const next = this.recovering ? "Select Recover vault to check the vault identity." : "Select Verify encryption to continue.";
								const hasKey = this.setupValue("passphrase") || this.plugin.settings.importedRecoveryKey;
								notify({ title: "Connection details saved", detail: hasKey ? next : "Import your recovery key.", tone: "success" });
							} catch (error) {
								this.saveError(error);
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

	private async saveSetup(changes: SetupDraft & { importedRecoveryKey?: string }): Promise<void> {
		await this.plugin.saveSettings({ ...changes, encryptionVerified: false });
		this.plugin.clearCachedEncryptionKeys();
	}

	private saveError(error: unknown): void {
		const detail = error instanceof SetupError ? error.message : "Check secret storage and vault write access.";
		notify({ title: "Settings not saved", detail, tone: "error" });
	}

	private unsaved(): void {
		notify({ title: "Unsaved changes", detail: "Save or discard your connection changes first.", tone: "info" });
	}

	private secretImport(label: string, button: string, context: UserErrorContext, run: (code: string) => Promise<void>) {
		return (setting: Setting) => {
			setting.setClass("isomite-secret");
			setting.addText((text) => {
				mask(text);
				text.inputEl.setAttribute("aria-label", label);
				text.setPlaceholder(`Paste ${label.toLowerCase()}`).setDisabled(this.busy());
				text.onChange(() => showError(setting, text, null));
				this.action(button, context, () => run(text.getValue().trim()), () => true, true, () => {
					if (text.getValue().trim()) return true;
					showError(setting, text, `Paste a ${label.toLowerCase()} first.`);
					text.inputEl.focus();
					return false;
				})(setting);
			});
		};
	}

	private action(label: string, context: UserErrorContext, run: () => Promise<void>, ready = () => true, primary = false, validate = () => true) {
		return (setting: Setting) => {
			setting.addButton(button => {
				button.setButtonText(label).setDisabled(this.busy() || !ready());
				if (primary) button.setCta();
				button.onClick(async () => {
					if (this.busy() || !ready()) return;
					if (this.hasDraft()) return this.unsaved();
					if (!validate()) return;
					this.working = true;
					setting.setErrorMessage(null).setDisabled(true);
					button.setButtonText("Working…");
					this.refreshDomState();
					try {
						await run();
					} catch (error) {
						setting.setErrorMessage(userErrorMessage(context, error));
						setting.errorEl?.setAttr("role", "alert");
						return;
					} finally {
						this.working = false;
						setting.setDisabled(false);
						button.setButtonText(label);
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
			case "deviceName":
			case "syncOnStartup":
			case "syncOnSave":
				return settings[key];
			case "customIgnorePatternsText":
				this.displayedGlobs = customRules(settings.customIgnorePatterns);
				return this.displayedGlobs.join("\n");
			default: {
				const preset = presetForKey(key);
				return preset ? settings.customIgnorePatterns.includes(preset.pattern) :
					scopeForKey(key)?.patterns.every((pattern) => !settings.customIgnorePatterns.includes(pattern));
			}
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (this.busy()) {
			this.update();
			return;
		}
		let patch: SettingsPatch;
		switch (key) {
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
					const previous = this.displayedGlobs ?? customRules(this.plugin.settings.customIgnorePatterns);
					const updated = validateCustomRules(value.split("\n"));
					patch = replaceCustomRules(previous, updated);
					this.displayedGlobs = updated;
				} else {
					const preset = presetForKey(key);
					const patterns = preset ? [preset.pattern] : scopeForKey(key)?.patterns;
					if (!patterns || typeof value !== "boolean") return;
					patch = current => {
						const next = current.customIgnorePatterns.filter(rule => !patterns.includes(rule));
						if (preset ? value : !value) next.push(...patterns);
						return rulePatch(current, next);
					};
				}
				break;
			}
		}
		try {
			await this.plugin.saveSettings(patch);
			if (key !== "deviceName") this.update();
		} catch (error) {
			this.displayedGlobs = undefined;
			this.update();
			this.saveError(error);
		}
	}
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
