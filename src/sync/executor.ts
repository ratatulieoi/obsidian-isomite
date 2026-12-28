import { DerivedKeys, keyedContentHash } from "../crypto/crypto";
import { assertLocalPlanStillCurrent, StaleSyncPlanError } from "./scanner";
import { JournalPersistence } from "./journal";
import { RemoteHeadChangedError, RevisionStore, StoredHead } from "./revision-store";
import { assertSafeTransition, copyPath, foldPath, isPortablePath } from "./path-guards";
import { reportProgress, SyncPhase, SyncProgressCallback, throwIfCancelled } from "./progress";
import {
	FileState,
	REMOTE_REVISION_FORMAT,
	RemoteRevision,
	RemoteRevisionFile,
	SYNC_JOURNAL_FORMAT,
	SyncJournal,
	SyncPlan,
} from "./types";
import { transferAll, transferWindows } from "./transfers";
import { createIgnoreMatcher, sameRules, WIRE_CONFIG } from "./ignore";
import { SyncVaultAdapter } from "./vault-adapter";

export interface DeleteVsEditDecision {
	path: string;
	winner: "delete" | "edit";
}

export interface PreparedSync {
	/** Undefined for pull/local-delete-only plans that do not change R2. */
	revision?: RemoteRevision;
	journal: SyncJournal;
	localExpectations: Array<{ path: string; state?: FileState; unchanged?: boolean }>;
	ignorePatterns: string[];
}

export interface PrepareSyncInput {
	plan: SyncPlan;
	vault: SyncVaultAdapter;
	store: RevisionStore;
	keys: DerivedKeys;
	vaultId: string;
	deviceId: string;
	deviceName: string;
	remoteFiles: RemoteRevisionFile[];
	remoteIgnorePatterns: string[];
	remoteHead?: StoredHead;
	ignorePatterns: string[];
	excluded?: Set<string>;
	configDir?: string;
	pluginDir?: string;
	decisions?: DeleteVsEditDecision[];
	now?: Date;
	revisionId?: string;
	onProgress?: SyncProgressCallback;
	signal?: AbortSignal;
}

/** Allocate before review so the destination on screen is the one we validate and write. */
export function assignConflictPaths(plan: SyncPlan, deviceId: string, now = new Date()): void {
	const occupied = new Set(plan.entries.map((entry) => foldPath(entry.path)));
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const device = deviceId.replace(/[^A-Za-z0-9_-]/g, "-");
	for (const entry of plan.entries) {
		if (entry.action !== "keepBoth") continue;
		const { path } = entry;
		const label = `conflict ${device} ${stamp}`;
		let n = 1;
		let copy = entry.conflictCopyPath ?? copyPath(path, label);
		while (occupied.has(foldPath(copy))) copy = copyPath(path, label, ++n);
		entry.conflictCopyPath = copy;
		occupied.add(foldPath(copy));
	}
}

/** Upload immutable bytes in bounded batches. Never change the head here. */
export async function prepareSync(input: PrepareSyncInput): Promise<PreparedSync> {
	const { plan, vault, keys, ignorePatterns, signal } = input;
	throwIfCancelled(signal);
	assertExpectedRemoteHead(input);
	const now = input.now ?? new Date();
	assignConflictPaths(plan, input.deviceId, now);
	const localExpectations: PreparedSync["localExpectations"] = plan.entries.map((entry) => ({
		path: entry.path, state: entry.local, unchanged: entry.action === "noop",
	}));
	const files = new Map(input.remoteFiles.map((file) => [file.path, file]));
	const observed = new Map(plan.entries.map((entry) => [entry.path, entry.local]));
	const decisions = new Map(input.decisions?.map(({ path, winner }) => [path, winner]));
	const operations: SyncJournal["operations"] = [];
	const uploads: Array<{ file: RemoteRevisionFile; source: string; bytes?: Uint8Array }> = [];
	const matcher = createIgnoreMatcher(ignorePatterns, input.configDir ?? WIRE_CONFIG, input.pluginDir);
	for (const entry of plan.entries) {
		const { path, local, remote, resolvedContent } = entry;
		let action = entry.action;
		if (action === "chooseDeleteOrEdit") {
			const decision = decisions.get(path);
			if (!decision) throw new Error(`Choose deletion or edited content before applying: ${path}`);
			action = decision === "delete" ? (local ? "deleteLocal" : "deleteRemote") : (local ? "upload" : "download");
		}
		if (action === "noop") continue;
		if (action === "deleteLocal" || action === "deleteRemote") {
			files.delete(path);
			if (action === "deleteLocal" && local) operations.push({ type: "trash", path, expectedLocalHash: local.contentHash });
			continue;
		}
		if (action === "upload" || action === "keepBoth" || action === "mergeText") {
			if (!local) throw invalidEntry(path);
			const target = action === "keepBoth" ? entry.conflictCopyPath : path;
			if (!target || (action === "keepBoth" && (files.has(target) || matcher.matches(target)))) throw invalidEntry(path);
			if (action === "keepBoth") localExpectations.push({ path: target });
			if (action === "mergeText" && !resolvedContent) throw invalidEntry(path);
			const bytes = action === "mergeText" ? resolvedContent : undefined;
			const file = {
				path: target, size: bytes?.length ?? local.size,
				contentHash: bytes ? await keyedContentHash(keys.contentHashKey, bytes) : local.contentHash,
			};
			files.set(target, file);
			uploads.push({ file, source: path, bytes });
			if (action !== "upload") operations.push({
				type: "write", path: target, contentHash: file.contentHash,
				expectedLocalHash: action === "mergeText" ? local.contentHash : undefined,
			});
		}
		if (action === "download" || action === "keepBoth") {
			if (!remote) throw invalidEntry(path);
			operations.push({ type: "write", path, contentHash: remote.contentHash, expectedLocalHash: local?.contentHash });
		}
	}

	const targetFiles = [...files.values()].sort(compareFiles);
	// Carry older nonportable paths forward unchanged, never as local operations.
	const portable = (file: RemoteRevisionFile) => !input.excluded?.has(file.path) || isPortablePath(file.path);
	const checked = targetFiles.filter(portable);
	assertSafeTransition(input.remoteFiles.filter(portable), checked);
	assertSafeTransition(plan.entries.flatMap(({ local }) => local ? [local] : []), checked);
	// Reject new, missing or changed paths before any transfers, then repeat at commit.
	await assertLocalPlanStillCurrent(vault, keys, localExpectations, ignorePatterns, signal, true);
	const known = new Set(input.remoteFiles.map((file) => `${file.contentHash}:${file.size}`));
	const unique = uploads.filter(({ file }) => {
		const key = `${file.contentHash}:${file.size}`;
		if (known.has(key)) return false;
		known.add(key);
		return true;
	});
	let completed = 0;
	for (const window of transferWindows(unique, ({ file }) => file.size)) {
		await transferAll(window, async ({ file, source, bytes }) => {
			const body = bytes ?? await vault.readFile(source);
			if (!bytes && await keyedContentHash(keys.contentHashKey, body) !== file.contentHash) throw new StaleSyncPlanError(source);
			throwIfCancelled(signal);
			const stored = await input.store.putBlob(body);
			if (stored.contentHash !== file.contentHash) throw new Error("An uploaded file failed content verification.");
			completed++;
			reportProgress(input.onProgress, 35 + 40 * completed / unique.length, `Uploaded ${completed} of ${unique.length} distinct files`);
		}, signal);
	}
	throwIfCancelled(signal);
	const remoteChanged = !sameRemoteFiles(targetFiles, input.remoteFiles) || !sameRules(ignorePatterns, input.remoteIgnorePatterns);
	const revision: RemoteRevision | undefined = remoteChanged ? {
		format: REMOTE_REVISION_FORMAT,
		vaultId: input.vaultId,
		revisionId: input.revisionId ?? randomId("revision"),
		parentRevisionId: input.remoteHead?.head.revisionId ?? null,
		generation: (input.remoteHead?.head.generation ?? 0) + 1,
		createdAt: now.toISOString(),
		deviceId: input.deviceId,
		deviceName: input.deviceName,
		changes: summarizeChanges(input.remoteFiles, targetFiles, plan),
		files: targetFiles,
		ignorePatterns: [...ignorePatterns].sort(),
	} : undefined;
	const targetRevisionId = revision?.revisionId ?? input.remoteHead?.head.revisionId;
	const targetGeneration = revision?.generation ?? input.remoteHead?.head.generation;
	if (!targetRevisionId || targetGeneration === undefined) throw new Error("A local-only apply requires an existing remote revision.");
	const journal: SyncJournal = {
		format: SYNC_JOURNAL_FORMAT, phase: "prepared", targetVaultId: input.vaultId, targetRevisionId, targetGeneration,
		commit: { kind: revision ? "publish" : "pull", previousRevisionId: plan.remoteRevisionId },
		targetFiles: targetFiles.filter(({ path }) => !input.excluded?.has(path)).map((file) => {
			const seen = observed.get(file.path);
			return seen?.contentHash === file.contentHash ? { ...file, mtime: seen.mtime } : file;
		}),
		ignorePatterns, operations, createdAt: now.toISOString(),
	};
	return { revision, journal, localExpectations, ignorePatterns };
}

export interface CommitContext {
	vault: SyncVaultAdapter;
	store: RevisionStore;
	keys: DerivedKeys;
	checkpoints: JournalPersistence;
	signal: AbortSignal;
	assertCurrent: () => void;
	phase: (phase: SyncPhase) => void;
	progress: SyncProgressCallback;
}

/** A timeout or a failed local save is not proof that R2 rejected a conditional write. */
export async function commitPreparedSync(
	prepared: PreparedSync, context: CommitContext, expectedHead?: StoredHead
): Promise<void> {
	const { vault, keys, signal, store, checkpoints, assertCurrent, phase, progress } = context;
	let rejectedLocally = false;
	const verifyLocal = async () => {
		try {
			assertCurrent();
			await assertLocalPlanStillCurrent(vault, keys, prepared.localExpectations, prepared.ignorePatterns, signal);
			assertCurrent();
		} catch (error) {
			rejectedLocally = true;
			throw error;
		}
	};
	throwIfCancelled(signal);
	assertCurrent();
	phase("committing");
	progress({ percent: 78, stage: "Saving the approved plan and checking R2" });
	// A pull changes nothing remotely. Publish it as already validated only
	// after the last local and remote checks. Losing its first cursor can
	// then never make an interrupted local apply look uncommitted.
	if (prepared.revision) await checkpoints.save(prepared.journal);
	try {
		assertCurrent();
		if (prepared.revision) {
			await store.commitRevision(prepared.revision, expectedHead, verifyLocal);
		} else if (expectedHead) {
			await verifyLocal();
			await store.revalidateHead(expectedHead);
			assertCurrent();
		} else throw new Error("A local-only apply requires an existing remote head.");
	} catch (error) {
		// The final local guard runs outside the transport. An unreadable path
		// there cannot turn into permission to apply a stale pull on restart.
		if (!prepared.revision || rejectedLocally || error instanceof RemoteHeadChangedError || error instanceof StaleSyncPlanError) {
			if (prepared.revision) await checkpoints.save(undefined);
			phase("preparing");
		}
		throw error;
	}
	throwIfCancelled(signal);
	phase("applying");
	prepared.journal.phase = "committed";
	await checkpoints.save(prepared.journal);
}

function assertExpectedRemoteHead(input: PrepareSyncInput): void {
	const expectedRevisionId = input.remoteHead?.head.revisionId ?? null;
	if (input.plan.remoteRevisionId !== expectedRevisionId) {
		throw new Error("The reviewed plan does not match the expected remote head.");
	}
	if (input.remoteHead && input.remoteHead.head.vaultId !== input.vaultId) {
		throw new Error("The expected remote head belongs to another vault.");
	}
}

function summarizeChanges(
	before: RemoteRevisionFile[],
	after: RemoteRevisionFile[],
	plan: SyncPlan
): RemoteRevision["changes"] {
	const beforeByPath = new Map(before.map((file) => [file.path, file]));
	const afterByPath = new Map(after.map((file) => [file.path, file]));
	let added = 0;
	let updated = 0;
	let deleted = 0;
	for (const [path, file] of afterByPath) {
		const previous = beforeByPath.get(path);
		if (!previous) added++;
		else if (previous.contentHash !== file.contentHash) updated++;
	}
	for (const path of beforeByPath.keys()) {
		if (!afterByPath.has(path)) deleted++;
	}
	const conflicts = plan.entries.filter((entry) =>
		entry.action === "keepBoth" || entry.action === "mergeText" || entry.action === "chooseDeleteOrEdit"
	).length;
	return { added, updated, deleted, conflicts };
}

function sameRemoteFiles(left: RemoteRevisionFile[], right: RemoteRevisionFile[]): boolean {
	const sortedRight = [...right].sort(compareFiles);
	return left.length === sortedRight.length && left.every((file, index) =>
		file.path === sortedRight[index].path &&
		file.contentHash === sortedRight[index].contentHash &&
		file.size === sortedRight[index].size
	);
}

function invalidEntry(path: string): Error {
	return new Error(`The sync plan entry is incomplete: ${path}`);
}

function randomId(prefix: string): string {
	return `${prefix}-${crypto.randomUUID()}`;
}

function compareFiles(left: RemoteRevisionFile, right: RemoteRevisionFile): number {
	return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}
