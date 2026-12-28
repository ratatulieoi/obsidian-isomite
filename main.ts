import { NetworkError, SetupError } from "./src/util/failures";
import { Plugin, setIcon } from "obsidian";
import { type Feedback, notify, SyncProgressNotice } from "./src/notifications";
import { DerivedKeys, exportRecoveryKey } from "./src/crypto/crypto";
import { EncryptionSession } from "./src/crypto/bucket-encryption";
import { obsidianR2Transport } from "./src/r2/obsidian-request";
import { R2Client, R2ConnectionResult, R2Credentials } from "./src/r2/r2-client";
import { LocalSecrets } from "./src/secrets";
import { SettingsStore } from "./src/settings-store";
import { restoredFilename } from "./src/sync/path-guards";
import { DEFAULT_SETTINGS, IsomiteSettings, IsomiteSettingTab, type SettingsPatch } from "./src/settings";
import { saveVaultZipBackup } from "./src/sync/backup";
import { LocalCheckpoints } from "./src/sync/checkpoints";
import { assertRemoteIdentity, VaultIdentityMismatchError } from "./src/sync/guards";
import { SyncHistoryModal } from "./src/sync/history-modal";
import { createIgnoreMatcher, DEFAULT_SCOPE_PATTERNS, reconcileRules, sameRules } from "./src/sync/ignore";
import { saveUniqueCopy } from "./src/sync/journal";
import { createPairingCode, parsePairingCode } from "./src/sync/pairing";
import { canCancel, SyncCancelledError, SyncPhase, SyncProgress } from "./src/sync/progress";
import { RecoverVaultModal } from "./src/sync/recovery-modal";
import { SyncReviewModal } from "./src/sync/review-modal";
import { RevisionStore } from "./src/sync/revision-store";
import { StaleSyncPlanError } from "./src/sync/scanner";
import { runSync, SyncResult } from "./src/sync/transaction";
import { RemoteRevision } from "./src/sync/types";
import { ObsidianSyncVaultAdapter } from "./src/sync/vault-adapter";
import { userErrorMessage, UserErrorContext } from "./src/util/error";

const phaseTitle: Record<SyncPhase, string> = {
	checking: "Checking files", reviewing: "Waiting for review", preparing: "Preparing changes",
	committing: "Saving changes", reconciling: "Checking interrupted sync", applying: "Updating files", complete: "Finishing sync",
};

export default class IsomitePlugin extends Plugin {
	settings: IsomiteSettings = { ...DEFAULT_SETTINGS };
	private secrets!: LocalSecrets;
	private settingsStore!: SettingsStore;
	private needsFullScan = true;
	private session = new EncryptionSession();
	private connection?: { credentials: R2Credentials; client: R2Client };
	private cachedStore?: { client: R2Client; keys: DerivedKeys; store: RevisionStore };
	private saveTail = Promise.resolve();
	private pendingSaves = 0;
	private phase?: SyncPhase;
	private controller?: AbortController;
	private setupBusy = false;
	private dirty = new Set<string>();
	private changes = 0;
	private rescanQueued = false;
	private saveTimer?: number;
	private startupTimer?: number;
	private ribbon?: HTMLElement;
	private statusBar?: HTMLElement;
	private settingsTab?: IsomiteSettingTab;
	private readonly progressNotice = new SyncProgressNotice(() => {
		if (this.phase && canCancel(this.phase)) this.controller?.abort();
	});
	private result?: Feedback;
	private lastAlert?: string;
	private syncNotice?: ReturnType<typeof notify>;
	private unloaded = false;

	async onload(): Promise<void> {
		this.unloaded = false;
		this.secrets = new LocalSecrets(this.app.secretStorage);
		this.settingsStore = new SettingsStore(this, this.pluginDirectory());
		this.needsFullScan = true;
		try {
			await this.loadSettings();
			if (this.settingsStore.cleanupWarning) notify({ tone: "warning", title: "Check your settings backup", detail: this.settingsStore.cleanupWarning });
		} catch (error) {
			notify({ tone: "error", title: "Could not verify settings", detail: "Keep the plugin folder intact. Check vault permissions, then restart Obsidian." });
			throw error;
		}
		this.settingsTab = new IsomiteSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);
		this.ribbon = this.addRibbonIcon("refresh-cw", "Sync Isomite", () => {
			if (!this.phase) void this.reviewAndSync();
			else if (canCancel(this.phase)) this.controller?.abort();
			else notify({ tone: "info", title: "Finishing sync", detail: "Keep Obsidian open." });
		});
		this.statusBar = this.addStatusBarItem();
		this.refreshStatus();
		this.addCommand({ id: "sync-review", name: "Sync vault", callback: () => void this.reviewAndSync() });
		this.addCommand({ id: "sync-verify", name: "Verify all files and review sync", callback: () => void this.reviewAndSync(false, true) });
		this.addCommand({ id: "sync-history", name: "View sync history", callback: () => {
			void this.openSyncHistory().catch((error) => notify({ tone: "error", title: "Could not open history", detail: userErrorMessage("history", error) }));
		} });
		// A mobile suspension can hide external edits, even with preserved timestamps.
		if (typeof document !== "undefined") this.registerDomEvent(document, "visibilitychange", () => {
			this.needsFullScan = true;
		});
		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			const changed = (file: { path: string }) => {
				this.markChanged(file.path, "children" in file);
			};
			this.registerEvent(this.app.vault.on("modify", changed));
			this.registerEvent(this.app.vault.on("create", changed));
			this.registerEvent(this.app.vault.on("delete", changed));
			this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
				this.markChanged(oldPath);
				changed(file);
			}));
			if (this.settings.syncOnStartup) this.startupTimer = window.setTimeout(() => void this.reviewAndSync(true), 2000);
		});
	}

	onunload(): void {
		this.unloaded = true;
		window.clearTimeout(this.saveTimer);
		window.clearTimeout(this.startupTimer);
		// A host unload is not a user cancellation. Leave any committed plan
		// on disk and stop the old instance at the next safe boundary.
		this.controller?.abort();
		this.progressNotice.hide();
		this.syncNotice?.hide();
		this.resetSession();
	}

	isSyncBusy(): boolean {
		return this.setupBusy || this.phase !== undefined;
	}

	canEditRules(): boolean {
		return !this.isSyncBusy() && !this.settings.encryptedSyncJournal && (!this.settings.vaultId || this.settings.confirmedIgnorePatterns !== undefined);
	}

	getSyncSummary(): Feedback {
		if (this.phase) return { title: phaseTitle[this.phase], tone: "progress" };
		if (!this.isSyncReady()) return { title: "Finish setup", detail: "Check your connection and verify encryption.", tone: "info" };
		if (this.result?.tone === "error") return this.result;
		if (this.settings.encryptedSyncJournal) return { title: "Sync interrupted", detail: "Select Sync to resume.", tone: "warning" };
		if (this.result) return this.result;
		return { title: this.settings.encryptedSyncBaseline ? "Ready to sync" : "Ready for your first sync", tone: "info" };
	}

	getSyncStatus(): string {
		const { title, detail } = this.getSyncSummary();
		const last = this.settings.lastSuccessfulSync;
		return [title, detail, last && `Last sync: ${new Date(last).toLocaleString()}`].filter(Boolean).join(" · ");
	}

	private pluginDirectory(): string {
		return this.manifest?.dir ?? `${this.app.vault.configDir}/plugins/isomite`;
	}

	migrationPending(): boolean {
		return this.secrets.pending;
	}

	async confirmCredentialBackup(): Promise<void> {
		if (!this.isSyncReady() || this.isSyncBusy() || this.pendingSaves) throw new SetupError("Finish setup and verify encryption first.");
		await this.updateSettings({}, true);
		const warning = this.settingsStore.cleanupWarning;
		notify(warning ? { title: "Check your settings backup", detail: warning, tone: "warning" } :
			{ title: "Backup confirmed", detail: "Previous credentials removed from settings.", tone: "success" });
	}

	/** UI edits become active only after a verified write. Never queue a stale
	 * snapshot of the journal behind a pending checkpoint publication. */
	async saveSettings(patch: SettingsPatch = {}): Promise<void> {
		if (this.isSyncBusy()) throw new SetupError("Wait for the current operation before saving settings.");
		await this.updateSettings(patch);
	}

	private async updateSettings(patch: SettingsPatch, confirmBackup = false): Promise<void> {
		this.pendingSaves++;
		const write = this.saveTail.then(async () => {
			const changes = typeof patch === "function" ? patch(this.settings) : patch;
			if (!changes) return;
			const next = { ...this.settings, ...changes };
			const staged = this.secrets.stage(next, confirmBackup);
			await this.settingsStore.save(staged.data);
			staged.commit();
			this.settings = next;
		});
		this.saveTail = write.catch(() => undefined);
		try {
			await write;
		} finally {
			this.pendingSaves--;
			this.refreshStatus();
		}
	}

	async testR2Connection(): Promise<R2ConnectionResult> {
		return this.createR2Client().testConnection();
	}

	async initializeOrVerifyEncryption(): Promise<void> {
		await this.withSetup(async () => {
			const { vaultId, encryptedSyncBaseline, encryptedSyncJournal } = this.settings;
			await this.unlock(!vaultId && !encryptedSyncBaseline && !encryptedSyncJournal);
			await this.updateSettings({ encryptionVerified: true });
		});
	}

	private async withSetup(action: () => Promise<void>): Promise<void> {
		if (this.isSyncBusy() || this.pendingSaves || this.unloaded) throw new SetupError("Wait for the current operation to finish.");
		this.setupBusy = true;
		try {
			await action();
		} finally {
			this.setupBusy = false;
			this.refreshStatus();
		}
	}

	async copyRecoveryKey(): Promise<void> {
		await navigator.clipboard.writeText(await exportRecoveryKey((await this.unlock()).keys));
	}

	async copyPairingCode(): Promise<void> {
		const { vaultId, encryptedSyncBaseline, importedRecoveryKey, passphrase } = this.settings;
		if (!vaultId || !encryptedSyncBaseline) throw new SetupError("Complete the first sync before pairing another device.");
		const { store } = await this.unlock();
		const head = await store.readHead();
		if (head?.head.vaultId !== vaultId) throw new VaultIdentityMismatchError();
		const code = createPairingCode({
			...this.credentials(), vaultId,
			encryption: importedRecoveryKey ? { type: "recoveryKey", value: importedRecoveryKey } : { type: "passphrase", value: passphrase },
		});
		await navigator.clipboard.writeText(code);
	}

	async importPairingCode(value: string): Promise<void> {
		const pairing = parsePairingCode(value);
		await this.connectExisting({
			endpoint: pairing.endpoint, bucket: pairing.bucket,
			accessKeyId: pairing.accessKeyId, secretAccessKey: pairing.secretAccessKey,
			passphrase: pairing.encryption.type === "passphrase" ? pairing.encryption.value : "",
			importedRecoveryKey: pairing.encryption.type === "recoveryKey" ? pairing.encryption.value : "",
		}, pairing.vaultId);
	}

	async recoverExistingVault(): Promise<void> {
		await this.connectExisting({ ...this.credentials(), passphrase: this.settings.passphrase, importedRecoveryKey: this.settings.importedRecoveryKey });
	}

	private async connectExisting(candidate: R2Credentials & { passphrase: string; importedRecoveryKey: string }, expected?: string): Promise<void> {
		if (this.settings.encryptedSyncBaseline || this.settings.encryptedSyncJournal) {
			throw new SetupError("This device already has sync state and cannot import a pairing code.");
		}
		await this.withSetup(async () => {
			const client = new R2Client(candidate, obsidianR2Transport);
			const keys = await this.session.unlock(client, candidate.passphrase, candidate.importedRecoveryKey);
			const store = new RevisionStore(client, keys);
			const remote = await store.readHead();
			if (!remote) throw new SetupError("The pairing bucket is empty.");
			if (expected && remote.head.vaultId !== expected) throw new VaultIdentityMismatchError();
			const revision = await store.readRevision(remote.head.revisionId);
			if (revision.vaultId !== remote.head.vaultId || revision.generation !== remote.head.generation) throw new VaultIdentityMismatchError();
			if (!expected && !await this.confirmRecovery(candidate.bucket, revision)) return;
			await store.revalidateHead(remote);
			if (this.unloaded) throw new SyncCancelledError();
			// An unpublished device draft may add exclusions but cannot remove
			// any protections from a vault it has never reviewed.
			const rules = reconcileRules(revision.ignorePatterns, undefined,
				this.settings.ignorePatternsDirty ? this.settings.customIgnorePatterns : undefined);
			await this.updateSettings({
				...candidate, vaultId: revision.vaultId, firstUpload: undefined, encryptionVerified: true, setupMode: "initialize",
				customIgnorePatterns: [...rules], confirmedIgnorePatterns: [...revision.ignorePatterns],
				ignorePatternsDirty: !sameRules(rules, revision.ignorePatterns),
			});
			this.connection = { client, credentials: this.credentials() };
			this.cachedStore = { client, keys, store };
		});
	}

	private confirmRecovery(bucket: string, revision: RemoteRevision): Promise<boolean> {
		return new RecoverVaultModal(this.app, bucket, revision).confirm();
	}

	async importAndVerifyRecoveryKey(value: string): Promise<void> {
		if (!value) throw new SetupError("Paste a recovery key first.");
		await this.withSetup(async () => {
			await this.session.unlock(this.createR2Client(), this.settings.passphrase, value);
			if (this.unloaded) throw new SyncCancelledError();
			await this.updateSettings({ importedRecoveryKey: value, encryptionVerified: true });
		});
	}

	clearCachedEncryptionKeys(): void {
		this.resetSession();
		this.settings.encryptionVerified = false;
		this.result = undefined;
		this.refreshStatus();
	}

	private resetSession(): void {
		this.session.clear();
		this.connection = undefined;
		this.cachedStore = undefined;
	}

	isSyncReady(): boolean {
		const s = this.settings;
		return !!(s.setupMode !== "pair" && s.endpoint && s.bucket && s.accessKeyId && s.secretAccessKey &&
			(s.passphrase || s.importedRecoveryKey) && s.encryptionVerified);
	}

	async openSyncHistory(): Promise<void> {
		if (!this.isSyncReady()) throw new SetupError("Complete R2 setup and verify vault encryption first.");
		const { store } = await this.unlock();
		const remote = await store.readHead();
		if (!remote) throw new SetupError("Sync once before viewing history.");
		assertRemoteIdentity(this.settings.vaultId, remote.head);
		const canRestore = () => !this.isSyncBusy() && !this.unloaded && !this.settings.encryptedSyncJournal &&
			this.cachedStore?.store === store && this.settings.vaultId === remote.head.vaultId;
		new SyncHistoryModal(this.app, remote.head, store, {
			canRestore,
			restore: async (file, bytes) => {
				if (!canRestore()) throw new SetupError("Finish syncing and reopen history first.");
				this.setupBusy = true;
				try {
					const name = restoredFilename(file.path);
					return await saveUniqueCopy(new ObsidianSyncVaultAdapter(this.app, this.pluginDirectory()), `Restored/${name}`, bytes, "restored");
				} finally {
					this.setupBusy = false;
				}
			},
		}).open();
	}

	async reviewAndSync(automatic = false, verifyAll = false): Promise<void> {
		if (this.pendingSaves) await this.saveTail;
		if (this.unloaded) return;
		if (!this.isSyncReady()) {
			if (!automatic) notify({ tone: "info", title: "Finish setup", detail: "Open Settings → Isomite to connect and verify encryption." });
			return;
		}
		if (this.pendingSaves || this.isSyncBusy()) {
			if (automatic) this.rescanQueued = true;
			else notify({ tone: "info", title: "Already working", detail: "Wait for the current task to finish." });
			return;
		}
		if (!automatic) this.syncNotice?.hide();
		this.controller = new AbortController();
		this.setPhase("checking");
		const signal = this.controller.signal;
		const progress = (value: SyncProgress) => {
			if (!automatic && !this.unloaded && this.phase && this.phase !== "reviewing") {
				this.progressNotice.show(value, canCancel(this.phase));
			}
		};
		const dirty = this.dirty;
		this.dirty = new Set();
		const start = this.changes;
		const fullScan = verifyAll || this.needsFullScan || !this.app.workspace.layoutReady;
		this.needsFullScan = false;
		let completed = false;
		try {
			progress({ percent: 5, stage: "Verifying encryption" });
			const { store, keys } = await this.unlock();
			const pluginDir = this.pluginDirectory();
			const vault = new ObsidianSyncVaultAdapter(this.app, pluginDir);
			const s = this.settings;
			const initial = !s.vaultId && !s.encryptedSyncBaseline;
			const firstUploadId = !s.encryptedSyncBaseline && s.firstUpload?.endpoint === s.endpoint && s.firstUpload.bucket === s.bucket
				? s.firstUpload.vaultId : undefined;
			const draft = initial || s.ignorePatternsDirty ? [...s.customIgnorePatterns] : undefined;
			const configDir = this.app.vault.configDir;
			const checkpoints = new LocalCheckpoints(this.app.vault.adapter, this.pluginDirectory(), keys, s,
				async (refs, baseline, approvedDraft) => {
					const patch: Partial<IsomiteSettings> = { ...refs };
					if (baseline) {
						patch.vaultId = baseline.vaultId;
						patch.firstUpload = undefined;
						patch.lastSuccessfulSync = baseline.completedAt;
						if (baseline.ignorePatterns) {
							patch.confirmedIgnorePatterns = [...baseline.ignorePatterns];
							const pending = this.settings.ignorePatternsDirty ? this.settings.customIgnorePatterns : undefined;
							patch.customIgnorePatterns = reconcileRules(baseline.ignorePatterns, approvedDraft, pending);
							patch.ignorePatternsDirty = !sameRules(patch.customIgnorePatterns, baseline.ignorePatterns);
						}
					}
					await this.updateSettings(patch);
				});
			let skipped: string[] = [];
			const recovered = new Set<string>();
			const result = await this.settingsStore.withSyncLock(() => runSync({
				onSkipped: (paths) => { skipped = paths; },
				onRecoveryCopy: (path) => recovered.add(path),
				vault, store, keys, configDir, pluginDir, checkpoints, draft, progress, signal, automatic, dirty, fullScan,
				vaultId: s.vaultId, firstUploadId, deviceId: s.deviceId, deviceName: s.deviceName, confirmedRules: s.confirmedIgnorePatterns,
				resetEmptySetup: (rules) => this.updateSettings({ vaultId: "", customIgnorePatterns: [...rules] }),
				beginUpload: (vaultId) => this.updateSettings({
					firstUpload: { endpoint: s.endpoint, bucket: s.bucket, vaultId },
					// After a fresh review, retry this approved first upload instead of
					// rechecking an older embedded plan against newly staged blobs.
					encryptedSyncJournal: "",
				}),
				phase: (phase) => this.setPhase(phase),
				assertCurrent: () => {
					if (this.needsFullScan || this.changes !== start || store !== this.cachedStore?.store ||
						(draft && !sameRules(draft, this.settings.customIgnorePatterns))) throw new StaleSyncPlanError("vault");
				},
				observeRules: async (rules) => {
					if (s.confirmedIgnorePatterns && sameRules(s.confirmedIgnorePatterns, rules) && !s.ignorePatternsDirty) return;
					await this.updateSettings({ customIgnorePatterns: [...rules], confirmedIgnorePatterns: [...rules], ignorePatternsDirty: false });
				},
				review: (plan) => new SyncReviewModal(this.app, plan, {
					readLocal: (path) => vault.readFile(path), readRemote: (hash) => store.getBlob(hash), signal,
				}).openAndWait(),
				backup: async (rules) => {
					const path = await saveVaultZipBackup(vault, this.app.vault.adapter, this.app.vault.getName(), rules, progress, signal);
					notify({ tone: "warning", title: "Unencrypted backup saved", detail: path });
				},
			}));
			completed = result.kind === "unchanged" || result.kind === "synced";
			this.showResult(result, automatic, skipped, [...recovered]);
		} catch (error) {
			if (error instanceof SyncCancelledError) {
				this.report({ tone: "info", title: "Sync cancelled", detail: "No notes changed." }, automatic);
			} else {
				if (error instanceof StaleSyncPlanError) this.dirty.add(error.path);
				const context: UserErrorContext = this.phase === "applying" ? "sync-after-commit" :
					this.phase === "committing" || this.phase === "reconciling" ? "sync-commit" : "sync";
				const message = userErrorMessage(context, error);
				this.report({ tone: "error", title: error instanceof NetworkError ? "Offline" : "Sync needs attention", detail: message }, automatic);
			}
		} finally {
			if (!completed) {
				this.needsFullScan ||= fullScan;
				for (const path of dirty) this.dirty.add(path);
			}
			this.controller = undefined;
			this.phase = undefined;
			this.progressNotice.hide();
			this.refreshStatus();
			if (this.rescanQueued && !this.unloaded) {
				this.rescanQueued = false;
				void this.reviewAndSync(true);
			}
		}
	}

	private showResult(result: SyncResult, automatic: boolean, skipped: string[], recovered: string[]): void {
		let feedback: Feedback;
		switch (result.kind) {
			case "interrupted": feedback = { tone: "warning", title: "Sync interrupted", detail: "Select Sync to resume." }; break;
			case "resumed": feedback = { tone: "success", title: "Interrupted sync finished", detail: "Sync again to check for newer changes." }; break;
			case "empty": feedback = { tone: "info", title: "Nothing to upload", detail: "Add a file or check your exclusions." }; break;
			case "unchanged": feedback = { tone: "success", title: "Up to date" }; break;
			case "pending": feedback = { tone: "info", title: `${result.count} pending change${result.count === 1 ? "" : "s"}`, detail: "Select Sync to review." }; break;
			case "synced": feedback = { tone: "success", title: `Applied ${result.count} change${result.count === 1 ? "" : "s"}` }; break;
		}
		if (skipped.length) {
			if (result.kind === "unchanged") feedback.title = "Other files match";
			const paths = skipped.length === 1 ? skipped[0] : `${skipped.length} paths, including ${skipped[0]}`;
			feedback.tone = "warning";
			feedback.detail = [feedback.detail, `Skipped ${paths}. Rename locally or restore a copy from history.`].filter(Boolean).join(" ");
		}
		if (recovered.length) {
			const copies = recovered.length === 1 ? recovered[0] : `${recovered.length} copies, including ${recovered[0]}`;
			feedback.tone = "warning";
			feedback.detail = [feedback.detail, `Unexpected edits saved in ${copies}. Review before syncing again.`].filter(Boolean).join(" ");
		}
		this.report(feedback, automatic, result.kind === "unchanged" || result.kind === "empty");
	}

	private report(feedback: Feedback, automatic: boolean, quiet = false): void {
		this.progressNotice.hide();
		this.result = feedback;
		const key = feedback.title + "\n" + (feedback.detail ?? "");
		if (!this.unloaded && (!automatic || (!quiet && this.lastAlert !== key))) {
			this.syncNotice?.hide();
			this.syncNotice = notify(feedback);
		}
		this.lastAlert = quiet ? undefined : key;
	}

	private setPhase(phase: SyncPhase): void {
		this.phase = phase;
		if (phase === "reviewing") this.progressNotice.hide();
		this.refreshStatus();
	}

	private refreshStatus(): void {
		if (this.unloaded) return;
		const cancel = this.phase && canCancel(this.phase);
		const { title } = this.getSyncSummary();
		this.statusBar?.setText(`Isomite · ${title}`);
		this.statusBar?.setAttribute("aria-label", this.getSyncStatus());
		this.settingsTab?.refreshSyncState();
		if (!this.ribbon) return;
		const disabled = this.phase ? !cancel : !this.isSyncReady();
		this.ribbon.toggleClass("is-disabled", disabled);
		this.ribbon.setAttribute("aria-disabled", String(disabled));
		this.ribbon.setAttribute("aria-label", cancel ? "Cancel sync before commit" : `${this.phase ? "Isomite" : "Sync Isomite"} · ${title}`);
		setIcon(this.ribbon, !this.phase ? "refresh-cw" : cancel ? "square" : "loader-circle");
	}

	private markChanged(path: string, folder = false): void {
		if (createIgnoreMatcher([], this.app.vault.configDir, this.pluginDirectory()).matches(path)) return;
		if (folder) this.needsFullScan = true;
		this.changes++;
		this.dirty.add(path);
		if (!this.phase) {
			this.result = { tone: "info", title: "Local changes" };
			this.refreshStatus();
		}
		if (!this.settings.syncOnSave) return;
		window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			if (this.settings.syncOnSave) void this.reviewAndSync(true);
		}, 30000);
	}

	private credentials(): R2Credentials {
		const { endpoint, bucket, accessKeyId, secretAccessKey } = this.settings;
		return { endpoint, bucket, accessKeyId, secretAccessKey };
	}

	private createR2Client(): R2Client {
		const credentials = this.credentials();
		const old = this.connection?.credentials;
		if (!old || old.endpoint !== credentials.endpoint || old.bucket !== credentials.bucket ||
			old.accessKeyId !== credentials.accessKeyId || old.secretAccessKey !== credentials.secretAccessKey) {
			this.resetSession();
			this.connection = { credentials, client: new R2Client(credentials, obsidianR2Transport) };
		}
		return this.connection!.client;
	}

	private async unlock(initialize = false) {
		const client = this.createR2Client();
		const { passphrase, importedRecoveryKey } = this.settings;
		const keys = await this.session.unlock(client, passphrase, importedRecoveryKey, initialize);
		if (this.unloaded || this.connection?.client !== client || this.settings.passphrase !== passphrase ||
			this.settings.importedRecoveryKey !== importedRecoveryKey) throw new SyncCancelledError();
		if (this.cachedStore?.keys !== keys || this.cachedStore.client !== client) {
			this.cachedStore = { client, keys, store: new RevisionStore(client, keys) };
		}
		return this.cachedStore;
	}

	private async loadSettings(): Promise<void> {
		const saved = await this.settingsStore.load();
		this.settings = { ...DEFAULT_SETTINGS, ...this.secrets.load(saved) };
		const s = this.settings;
		if (!s.deviceId) s.deviceId = `device-${crypto.randomUUID()}`;
		if (typeof s.deviceName !== "string" || !s.deviceName.trim()) s.deviceName = "My device";
		if (!["initialize", "pair"].includes(s.setupMode)) s.setupMode = "initialize";
		if (!Array.isArray(s.customIgnorePatterns)) s.customIgnorePatterns = [...DEFAULT_SCOPE_PATTERNS];
		// A legacy pre-sync draft predates the privacy switches. Keep its custom
		// exclusions but never infer an opt-in from the absence of new rules.
		if (!s.vaultId && !s.encryptedSyncBaseline && !s.confirmedIgnorePatterns && saved.scopeVersion !== 1) {
			s.customIgnorePatterns = [...new Set([...DEFAULT_SCOPE_PATTERNS, ...s.customIgnorePatterns])].sort();
		}
		if (typeof s.encryptionVerified !== "boolean") s.encryptionVerified = false;
		if (typeof s.ignorePatternsDirty !== "boolean") s.ignorePatternsDirty = false;
		if (this.secrets.missingSecrets) notify({ tone: "error", title: "Saved secrets unavailable", detail: "Re-enter your credentials in Isomite settings." });
		s.scopeVersion = 1;
		if (!saved.deviceId || saved.deviceName !== s.deviceName || this.secrets.needsMigration || saved.scopeVersion !== 1) {
			try {
				await this.saveSettings();
				if (this.migrationPending()) notify({ tone: "warning", title: "Back up your credentials", detail: "Old plaintext credentials stay in settings until you confirm your backup." });
			} catch {
				s.encryptionVerified = false;
				notify({ tone: "error", title: "Could not save settings", detail: "Check secret storage and vault write permissions." });
			}
		}
	}
}
