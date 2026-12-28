import { R2NotFoundError } from "../r2/r2-client";
import type { DerivedKeys } from "../crypto/crypto";
import { assertRemoteDidNotRollback } from "./guards";
import { createIgnoreMatcher } from "./ignore";
import { reconcileJournal, UnknownCommitError } from "./journal";
import { isPortablePath } from "./path-guards";
import { remoteBlobObjectKey, remoteRevisionObjectKey } from "./revision-codec";
import type { RevisionStore } from "./revision-store";
import type { RemoteRevision, SyncBaseline, SyncJournal } from "./types";

function verifyTarget(journal: SyncJournal, revision: RemoteRevision): void {
	const targets = new Map(journal.targetFiles.map((file) => [file.path, file]));
	if (revision.vaultId !== journal.targetVaultId || revision.generation !== journal.targetGeneration ||
		revision.files.length !== journal.targetFiles.length || revision.files.some((file) => {
			const target = targets.get(file.path);
			return !target || file.contentHash !== target.contentHash || file.size !== target.size;
		})) throw new UnknownCommitError();
}

/** 0.6.2 saved no parent or operation kind. Never infer publication from a staged revision. */
export async function inspectLegacyPlan(
	journal: SyncJournal, store: RevisionStore, baseline: SyncBaseline | undefined,
	keys: DerivedKeys, deviceId: string, configDir: string, confirmed?: string[], pluginDir?: string
): Promise<"resume" | "review" | "retry" | "first"> {
	const current = await store.readHead();
	assertRemoteDidNotRollback(baseline, current?.head);
	if (current && current.head.vaultId !== journal.targetVaultId) throw new UnknownCommitError();
	if (current && current.head.generation >= journal.targetGeneration) {
		if (!await reconcileJournal(journal, store, current)) return "retry";
		const target = await store.readRevision(journal.targetRevisionId);
		verifyTarget(journal, target);
		const rules = createIgnoreMatcher(target.ignorePatterns, configDir, pluginDir);
		// Old pairings could silently adopt R2. Never replay a replacement,
		// deletion, case-only move or protected path from such a plan. Compare
		// both sides from scratch and keep the old intent until approval.
		if (current.head.revisionId !== target.revisionId || journal.operations.some((op) =>
			op.type === "trash" || op.expectedLocalHash || !isPortablePath(op.path) || rules.matches(op.path))) return "review";
		// 0.6.2 removed completed operations from its journal. Restore their
		// verification step so a missing file cannot become a remote deletion.
		const remaining = new Set(journal.operations.map(op => op.path));
		journal.targetFiles = journal.targetFiles.filter(({ path }) => isPortablePath(path) && !rules.matches(path));
		const completed = journal.targetFiles.filter(file => !remaining.has(file.path)).map(({ path, contentHash }) => ({
			type: "write" as const, path, contentHash,
		}));
		journal.operations = [...completed, ...journal.operations];
		journal.completed = completed.length;
		journal.ignorePatterns = target.ignorePatterns;
		// Publish the verified migration before touching the vault. A second
		// interruption must resume captures even if another device syncs first.
		journal.commit = { kind: "pull", previousRevisionId: target.revisionId };
		return "resume";
	}
	if (journal.phase !== "prepared" || (current?.head.generation ?? 0) + 1 !== journal.targetGeneration) {
		throw new UnknownCommitError();
	}
	let staged: RemoteRevision | undefined;
	try {
		staged = await store.readRevision(journal.targetRevisionId);
	} catch (error) {
		// The old writer saved the plan before uploading its immutable revision.
		if (!(error instanceof R2NotFoundError)) throw error;
	}
	if (staged) {
		verifyTarget(journal, staged);
		if (staged.deviceId !== deviceId || staged.createdAt !== journal.createdAt ||
			staged.parentRevisionId !== (current?.head.revisionId ?? null)) throw new UnknownCommitError();
	}
	if (current) {
		// Another device may have advanced the head since our last sync.
		// Without the staged parent, compare from scratch rather than replaying
		// or treating either side's missing paths as reviewed deletions.
		if (!staged && current.head.revisionId !== baseline?.revisionId) return "review";
		return "retry";
	}
	if (baseline || confirmed || journal.operations.length || (!staged && !journal.targetFiles.length)) throw new UnknownCommitError();
	// A missing first head is not a general license to reuse a populated bucket.
	const allowed = new Set(["_isomite/encryption-v1.json"]);
	if (staged) allowed.add(await remoteRevisionObjectKey(keys, staged.revisionId));
	for (const hash of new Set(journal.targetFiles.map((file) => file.contentHash))) {
		allowed.add(await remoteBlobObjectKey(keys, hash));
	}
	for await (const page of store.listPages()) {
		for (const { key } of page) if (!allowed.delete(key)) throw new UnknownCommitError();
	}
	if (allowed.size) throw new UnknownCommitError();
	return "first";
}
