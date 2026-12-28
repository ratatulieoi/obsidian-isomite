import { DerivedKeys } from "../crypto/crypto";
import { assertNoUnexpectedBucketObjects, assertRemoteDidNotRollback, assertRemoteIdentity, RemoteRollbackError, VaultIdentityMismatchError } from "./guards";
import { createIgnoreMatcher, DEFAULT_SCOPE_PATTERNS, reconcileRules, sameRules } from "./ignore";
import { isPortablePath } from "./path-guards";
import { buildSyncPlan } from "./planner";
import { resolvePlanMerges } from "./plan-resolver";
import { SyncProgressCallback, throwIfCancelled } from "./progress";
import { RevisionStore, StoredHead } from "./revision-store";
import { scanLocalFiles } from "./scanner";
import { RemoteRevisionFile, SyncBaseline, SyncPlan } from "./types";
import { SyncVaultAdapter } from "./vault-adapter";

export interface PlannedSync {
	plan: SyncPlan;
	remoteHead?: StoredHead;
	remoteFiles: RemoteRevisionFile[];
	remoteIgnorePatterns: string[];
	ignorePatterns: string[];
	excluded: Set<string>;
}

export interface CreatePlanInput {
	vault: SyncVaultAdapter;
	store: RevisionStore;
	keys: DerivedKeys;
	baseline?: SyncBaseline;
	localVaultId?: string;
	requestedIgnorePatterns?: string[];
	confirmedIgnorePatterns?: string[];
	configDir: string;
	pluginDir?: string;
	dirty?: ReadonlySet<string>;
	automatic?: boolean;
	fullScan?: boolean;
	firstUploadId?: string;
	readBase?: (path: string, contentHash: string) => Promise<Uint8Array | undefined>;
	onProgress?: SyncProgressCallback;
	signal?: AbortSignal;
}

/** Purely observational: startup and save checks must not initialize a bucket. */
export async function createSyncPlan(input: CreatePlanInput): Promise<PlannedSync> {
	const remoteHead = await input.store.readHead();
	assertRemoteIdentity(input.localVaultId, remoteHead?.head);
	// 0.6.2 assigned an ID before approval, including when a first upload was cancelled.
	const retryingSetup = !remoteHead && !!input.localVaultId && !input.baseline;
	if (!remoteHead && !input.baseline) {
		if (input.confirmedIgnorePatterns) throw new RemoteRollbackError();
		let hasMetadata = false;
		for await (const page of input.store.listPages()) {
			throwIfCancelled(input.signal);
			const keys = page.map((item) => item.key);
			assertNoUnexpectedBucketObjects(keys, !!input.firstUploadId);
			hasMetadata ||= keys.includes("_isomite/encryption-v1.json");
		}
		if (!hasMetadata) throw new RemoteRollbackError();
	}
	let baseline = input.baseline;
	let rebuildingSyncState = false;
	try {
		assertRemoteDidNotRollback(baseline, remoteHead?.head);
	} catch (error) {
		if (!(error instanceof RemoteRollbackError) || !remoteHead) throw error;
		baseline = undefined;
		rebuildingSyncState = true;
	}

	const revision = remoteHead ? await input.store.readRevision(remoteHead.head.revisionId) : undefined;
	if (remoteHead && (revision?.vaultId !== remoteHead.head.vaultId || revision.generation !== remoteHead.head.generation)) {
		throw new VaultIdentityMismatchError();
	}
	const remoteFiles = revision?.files ?? [];
	const remoteIgnorePatterns = revision?.ignorePatterns ?? [];
	const confirmed = input.confirmedIgnorePatterns ?? baseline?.ignorePatterns;
	const ignorePatterns = reconcileRules(remoteIgnorePatterns, confirmed,
		retryingSetup ? [...new Set([...DEFAULT_SCOPE_PATTERNS, ...(input.requestedIgnorePatterns ?? [])])] : input.requestedIgnorePatterns);
	const current = createIgnoreMatcher(ignorePatterns, input.configDir, input.pluginDir);
	// A device must see new inclusions even if another device already published
	// the rule change. Cancelling review must not erase the old comparison point.
	const priorRules = baseline?.ignorePatterns ?? confirmed ?? remoteIgnorePatterns;
	const scopeChanged = !sameRules(ignorePatterns, remoteIgnorePatterns);
	const reviewScope = scopeChanged || !sameRules(priorRules, ignorePatterns);
	const excluded = new Set<string>();
	const skipped = new Set<string>();
	const localFiles = await scanLocalFiles(
		input.vault, input.keys, input.fullScan ? undefined : baseline, ignorePatterns, input.onProgress, input.signal, {
			dirty: input.dirty, skipped,
			useIndex: !input.fullScan && input.automatic && !!baseline?.ignorePatterns && baseline.revisionId === revision?.revisionId &&
				!input.requestedIgnorePatterns && !reviewScope,
			excluded: reviewScope && remoteHead ? excluded : undefined,
		}
	);
	const paths = new Set([...remoteFiles, ...(baseline?.files ?? [])].map((file) => file.path));
	for (const path of paths) {
		if (current.matches(path)) excluded.add(path);
		else if (!isPortablePath(path)) skipped.add(path);
	}
	let plan = buildSyncPlan({
		baseline, localFiles, remoteFiles,
		remoteRevisionId: remoteHead?.head.revisionId ?? null,
		ignoredRemotePaths: [...excluded, ...skipped],
	});
	if (revision && (revision.generation === 1 || revision.parentRevisionId === baseline?.revisionId)) {
		const sameScope = baseline?.ignorePatterns && sameRules(baseline.ignorePatterns, remoteIgnorePatterns);
		for (const entry of plan.entries) {
			const changed = entry.remote?.contentHash !== entry.base?.contentHash;
			if (changed && (entry.base || revision.generation === 1 || sameScope)) {
				entry.remoteDevice = revision.deviceName ?? revision.deviceId;
			}
		}
	}
	if (input.readBase) plan = await resolvePlanMerges(plan, input.vault, input.store, input.readBase, input.signal);
	throwIfCancelled(input.signal);
	if (skipped.size) plan.skippedPaths = [...skipped].sort();
	plan.rebuildingSyncState = rebuildingSyncState;
	plan.retryingSetup = retryingSetup && !input.firstUploadId;
	plan.ignoreRulesChanged = reviewScope;
	if (reviewScope) {
		const previous = createIgnoreMatcher(priorRules, input.configDir, input.pluginDir);
		const published = createIgnoreMatcher(remoteIgnorePatterns, input.configDir, input.pluginDir);
		const includedPaths = plan.entries.filter((entry) => previous.matches(entry.path) || published.matches(entry.path));
		for (const entry of includedPaths) entry.scopeChange = "included";
		plan.ruleChanges = {
			added: ignorePatterns.filter((rule) => !priorRules.includes(rule) || !remoteIgnorePatterns.includes(rule)),
			removed: [...new Set([...priorRules, ...remoteIgnorePatterns])].filter((rule) => !ignorePatterns.includes(rule)),
			includedPaths: includedPaths.map((entry) => entry.path),
			excludedPaths: [...excluded].filter((path) => !previous.matches(path) || !published.matches(path)),
			concurrent: !!remoteHead && (!confirmed || !sameRules(confirmed, remoteIgnorePatterns)),
		};
	}
	for (const path of skipped) excluded.add(path);
	return { plan, remoteHead, remoteFiles, remoteIgnorePatterns, ignorePatterns, excluded };
}

/** A matching pair, a restored checkpoint or two matching edits still advance the common ancestor. */
export function matchingBaseline(planned: PlannedSync): SyncBaseline | undefined {
	const { plan, remoteHead, ignorePatterns } = planned;
	if (!remoteHead || plan.ignoreRulesChanged || plan.entries.some((entry) => entry.action !== "noop")) return;
	const { vaultId, generation, revisionId } = remoteHead.head;
	return {
		format: "isomite-sync-baseline-v1", vaultId, generation, revisionId, ignorePatterns,
		files: plan.entries.flatMap(({ local }) => local ? [local] : []),
	};
}
