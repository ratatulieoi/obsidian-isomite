import { assignConflictPaths, CommitContext, commitPreparedSync, DeleteVsEditDecision, prepareSync } from "./executor";
import { VaultIdentityMismatchError } from "./guards";
import { inspectLegacyPlan } from "./legacy-recovery";
import { sameRules } from "./ignore";
import { JournalPersistence, reconcileJournal, resumeSyncJournal } from "./journal";
import { SyncCancelledError, throwIfCancelled } from "./progress";
import { StaleSyncPlanError } from "./scanner";
import { createSyncPlan, matchingBaseline } from "./sync-service";
import { SyncBaseline, SyncJournal, SyncPlan } from "./types";

interface Checkpoints extends JournalPersistence {
	baseline(): Promise<SyncBaseline | undefined>;
	journal(): Promise<SyncJournal | undefined>;
	finish(baseline: SyncBaseline, approvedDraft?: string[]): Promise<void>;
}

export interface SyncTransaction extends CommitContext {
	checkpoints: Checkpoints;
	configDir: string;
	pluginDir?: string;
	vaultId: string;
	firstUploadId?: string;
	beginUpload: (vaultId: string) => Promise<void>;
	resetEmptySetup?: (rules: string[]) => Promise<void>;
	deviceId: string;
	deviceName: string;
	automatic: boolean;
	dirty: ReadonlySet<string>;
	fullScan?: boolean;
	onSkipped?: (paths: string[]) => void;
	onRecoveryCopy?: (path: string) => void;
	confirmedRules?: string[];
	draft?: string[];
	observeRules: (rules: string[]) => Promise<void>;
	review: (plan: SyncPlan) => Promise<{ approved: boolean; decisions: DeleteVsEditDecision[] }>;
	backup: (rules: string[]) => Promise<void>;
}

export type SyncResult = { kind: "pending"; count: number } | { kind: "synced"; count: number } |
	{ kind: "unchanged" | "resumed" | "interrupted" | "empty" };

/** One transaction owns the review, conditional head change and durable local checkpoint. */
export async function runSync(input: SyncTransaction): Promise<SyncResult> {
	const { checkpoints, vault, store, keys, signal, phase, progress, configDir, pluginDir } = input;
	const finish = async (baseline: SyncBaseline, approvedDraft?: string[]) => {
		throwIfCancelled(signal);
		baseline.completedAt = new Date().toISOString();
		await checkpoints.finish(baseline, approvedDraft);
		phase("complete");
	};
	throwIfCancelled(signal);
	const interrupted = await checkpoints.journal();
	const apply = async (journal: SyncJournal, recovering = false) => {
		progress({ percent: 85, stage: "Finishing approved changes on this device" });
		const applied = await resumeSyncJournal(journal, vault, store, keys, checkpoints, progress, {
			configDir, pluginDir, recovering, signal, onRecoveryCopy: input.onRecoveryCopy,
		});
		await finish(applied, journal.approvedDraft);
	};
	let legacyReview = false;
	let firstUploadId = input.firstUploadId;
	throwIfCancelled(signal);
	if (interrupted) {
		if (input.automatic) return { kind: "interrupted" };
		if (input.vaultId && input.vaultId !== interrupted.targetVaultId) throw new VaultIdentityMismatchError();
		phase("reconciling");
		progress({ percent: 10, stage: "Checking the interrupted sync against R2" });
		const legacy = !interrupted.commit;
		const action = interrupted.commit
			? (await reconcileJournal(interrupted, store) ? "resume" : "discard")
			: await inspectLegacyPlan(interrupted, store, await checkpoints.baseline(), keys, input.deviceId, configDir, input.confirmedRules, pluginDir);
		throwIfCancelled(signal);
		if (action === "resume") {
			phase("applying");
			// File events may have been missed while the plugin was stopped. Never
			// pair pre-crash timestamps with edits made before replay.
			for (const file of interrupted.targetFiles) delete file.mtime;
			const journal = legacy ? { ...interrupted } : interrupted;
			if (legacy || journal.phase === "prepared") {
				journal.phase = "committed";
				await checkpoints.save(journal);
			}
			await apply(journal, true);
			return { kind: "resumed" };
		}
		// Keep a legacy plan through cancellation or a failed rescan. Its replacement
		// will retire it only after a fresh review or verified equality.
		if (action === "discard") await checkpoints.save(undefined);
		if (action === "first") firstUploadId = interrupted.targetVaultId;
		legacyReview = action === "review";
		phase("checking");
	}
	const baseline = legacyReview ? undefined : await checkpoints.baseline();
	progress({ percent: 15, stage: "Checking local files and the latest revision" });
	const planned = await createSyncPlan({
		vault, store, keys, configDir, pluginDir, baseline, localVaultId: input.vaultId, firstUploadId, signal,
		automatic: input.automatic, dirty: input.dirty, fullScan: input.fullScan,
		confirmedIgnorePatterns: input.confirmedRules, requestedIgnorePatterns: input.draft,
		readBase: input.automatic ? undefined : (_path, hash) => store.getBlob(hash), onProgress: progress,
	});
	const { plan, remoteHead, ignorePatterns } = planned;
	if (interrupted && !interrupted.commit) plan.legacyRecovery = true;
	if (plan.skippedPaths) input.onSkipped?.(plan.skippedPaths);
	input.assertCurrent();
	// Don't publish a rules-only revision that would bypass backup on the first upload.
	if (!remoteHead && !plan.entries.length) {
		// An unused ID from 0.6.2 locks the scope editor. Clear it only
		// after verifying a metadata-only bucket, never during recovery.
		if (!input.automatic && !interrupted && plan.retryingSetup) await input.resetEmptySetup?.(ignorePatterns);
		return { kind: "empty" };
	}
	const count = plan.entries.filter((entry) => entry.action !== "noop").length + Number(!!plan.ignoreRulesChanged);
	if (input.automatic && count) return { kind: "pending", count };
	if (!count) {
		const matching = matchingBaseline(planned);
		if (matching && (interrupted || baseline?.revisionId !== matching.revisionId || !baseline.ignorePatterns ||
			!sameRules(baseline.ignorePatterns, matching.ignorePatterns ?? []) || plan.rebuildingSyncState ||
			baseline.files.length !== matching.files.length || baseline.files.some((file, i) =>
				file.path !== matching.files[i].path || file.mtime !== matching.files[i].mtime))) {
			// A partial listing is not proof that matching local deletions happened.
			for (const entry of plan.entries) {
				if (!entry.local && entry.base && await vault.stat(entry.path)) throw new StaleSyncPlanError(entry.path);
			}
			if (remoteHead) await store.revalidateHead(remoteHead);
			throwIfCancelled(signal);
			input.assertCurrent();
			await finish(matching, input.draft);
		} else if (remoteHead && !input.automatic) await input.observeRules(planned.remoteIgnorePatterns);
		return { kind: "unchanged" };
	}
	// Old devices can start without any known rules. Populate an empty
	// editor once, but never accept a change merely by opening review.
	if (remoteHead && !input.draft && !input.confirmedRules && !baseline?.ignorePatterns) {
		await input.observeRules(planned.remoteIgnorePatterns);
	}
	assignConflictPaths(plan, input.deviceId);
	phase("reviewing");
	progress({ percent: 30, stage: "Waiting for confirmation" });
	const review = await input.review(plan);
	if (!review.approved) throw new SyncCancelledError();
	throwIfCancelled(signal);
	input.assertCurrent();
	phase("preparing");
	const vaultId = input.vaultId || firstUploadId || `vault-${crypto.randomUUID()}`;
	if (plan.mode === "initialUpload") {
		progress({ percent: 30, stage: "Creating the first-sync backup" });
		await input.backup(ignorePatterns);
		throwIfCancelled(signal);
		input.assertCurrent();
		if (!input.firstUploadId) await input.beginUpload(vaultId);
	}
	progress({ percent: 35, stage: "Checking the approved changes" });
	const prepared = await prepareSync({
		...planned, vault, store, keys, configDir, pluginDir, vaultId,
		deviceId: input.deviceId, deviceName: input.deviceName, decisions: review.decisions, onProgress: progress, signal,
	});
	prepared.journal.approvedDraft = input.draft;
	await commitPreparedSync(prepared, input, remoteHead);
	await apply(prepared.journal);
	return { kind: "synced", count };
}
