import { DerivedKeys, hmacObjectKey, keyedContentHash } from "../crypto/crypto";
import { VaultIdentityMismatchError } from "./guards";
import { createIgnoreMatcher, WIRE_CONFIG } from "./ignore";
import { assertSafePath, assertSafeTransition, copyPath, isPortablePath } from "./path-guards";
import { reportProgress, SyncProgressCallback, throwIfCancelled } from "./progress";
import { RevisionStore, StoredHead } from "./revision-store";
import { cachedDownloads, transferAll, transferWindows } from "./transfers";
import { JournalOperation, SYNC_JOURNAL_FORMAT, SyncBaseline, SyncJournal } from "./types";
import { SyncVaultAdapter } from "./vault-adapter";

export interface JournalPersistence {
	save(journal: SyncJournal | undefined): Promise<void>;
	readonly pendingRepair?: number;
	setRepair?(index?: number): Promise<void>;
}

export class UnknownCommitError extends Error {}
export class LocalApplyError extends Error {}

/** Only the published chain proves a commit. A staged immutable revision alone does not. */
export async function reconcileJournal(journal: SyncJournal, store: RevisionStore, observed?: StoredHead): Promise<boolean> {
	// Even an acknowledged apply must still point into this bucket's history.
	const committed = journal.phase === "committed";
	const current = observed ?? await store.readHead();
	if (!current) {
		if (!committed && journal.commit?.kind === "publish" && journal.commit.previousRevisionId === null) return false;
		throw new UnknownCommitError();
	}
	const { head } = current;
	if (head.vaultId !== journal.targetVaultId) throw new VaultIdentityMismatchError();
	if (!committed && journal.commit?.kind === "pull") {
		if (head.generation < journal.targetGeneration) throw new UnknownCommitError();
		return head.revisionId === journal.targetRevisionId && head.generation === journal.targetGeneration;
	}
	if (!committed && head.revisionId === journal.commit?.previousRevisionId && head.generation + 1 === journal.targetGeneration) return false;
	if (head.generation < journal.targetGeneration) throw new UnknownCommitError();
	const known = head.history.find((entry) => entry.generation === journal.targetGeneration);
	let id = known?.revisionId ?? head.revisionId;
	for (let generation = known?.generation ?? head.generation; generation > journal.targetGeneration; generation--) {
		const revision = await store.readRevision(id);
		if (revision.generation !== generation || revision.vaultId !== head.vaultId || !revision.parentRevisionId) {
			throw new UnknownCommitError();
		}
		id = revision.parentRevisionId;
	}
	if (id === journal.targetRevisionId) return true;
	if (committed) throw new UnknownCommitError();
	return false;
}

/** Application is ordered. Only downloading immutable, verified content can overlap. */
export async function resumeSyncJournal(
	journal: SyncJournal,
	vault: SyncVaultAdapter,
	store: RevisionStore,
	keys: DerivedKeys,
	persistence: JournalPersistence,
	onProgress?: SyncProgressCallback,
	{ configDir = WIRE_CONFIG, pluginDir, recovering = false, signal, onRecoveryCopy }: {
		configDir?: string; pluginDir?: string; recovering?: boolean; signal?: AbortSignal; onRecoveryCopy?: (path: string) => void;
	} = {}
): Promise<SyncBaseline> {
	if (journal.format !== SYNC_JOURNAL_FORMAT || journal.phase !== "committed") throw new UnknownCommitError();
	const { operations } = journal;
	const matcher = createIgnoreMatcher(journal.ignorePatterns ?? [], configDir, pluginDir);
	const targetFiles = journal.commit ? journal.targetFiles : journal.targetFiles.filter(({ path }) => isPortablePath(path) && !matcher.matches(path));
	const targets = new Map(targetFiles.map((file) => [file.path, { ...file }]));
	const touched = new Set<string>();
	for (const op of operations) {
		assertSafePath(op.path);
		const target = targets.get(op.path);
		if (matcher.matches(op.path) || touched.has(op.path) || (op.type === "trash" ? !!target : !target || target.contentHash !== op.contentHash)) {
			throw new LocalApplyError();
		}
		touched.add(op.path);
	}
	// Legacy plans may include case-only moves or file/folder transitions.
	assertSafeTransition(operations.filter((op) => op.type === "trash" || op.expectedLocalHash), targetFiles);
	const download = cachedDownloads((hash) => store.getBlob(hash));
	const size = (op: JournalOperation) => targets.get(op.path)?.size ?? 0;
	const resumedAt = journal.completed ?? 0;
	const capturedDeletions = new Set<string>();
	const preserve = async (op: JournalOperation, bytes: Uint8Array) => {
		const hash = await keyedContentHash(keys.contentHashKey, bytes);
		if (hash === op.expectedLocalHash || hash === op.contentHash) return;
		const label = "recovery conflict " + journal.createdAt.replace(/[:.]/g, "-");
		throwIfCancelled(signal);
		const path = await saveUniqueCopy(vault, op.path, bytes, label, true);
		onRecoveryCopy?.(path);
	};
	const context = { journal, vault, keys, preserve, signal };
	// The newest cursor can be missing. Look for a capture at every replayed
	// operation, not only at the position recorded by the surviving cursor.
	const captureAt = async (op: JournalOperation) => {
		if (!recovering || !vault.readCapture) return;
		const id = await captureId(journal, op, keys);
		const bytes = await vault.readCapture(op.path, id);
		if (!bytes) return;
		await preserve(op, bytes);
		return id;
	};
	const retire = async (op: JournalOperation, id?: string) => {
		if (!id) return;
		throwIfCancelled(signal);
		await vault.retireCapture!(op.path, id);
	};
	const repair = async (index: number, pending: boolean) => {
		// The reviewed pre-merge bytes were already replaced. From this point
		// only the target is expected. A restored draft is a new local edit.
		const op = { ...operations[index], expectedLocalHash: undefined };
		const body = await download(op.contentHash!);
		throwIfCancelled(signal);
		if (body.length !== size(op)) throw new LocalApplyError();
		// A file recreated during the download belongs to the user. Start a
		// repair only with an exclusive create and durable, separate intent.
		if (!pending && await vault.stat(op.path)) return;
		// A previous attempt may have stopped between the two markers. Both
		// must be durable before any attempt can leave a partial file.
		await persistence.setRepair?.(index);
		throwIfCancelled(signal);
		const result = await applyOperation(op, body, context, pending ? await captureAt(op) : undefined, !pending);
		targets.get(op.path)!.mtime = result.mtime;
		await retire(op, result.capture);
		await persistence.setRepair?.();
	};
	if (persistence.pendingRepair !== undefined) await repair(persistence.pendingRepair, true);
	// Completed writes may disappear before the next launch. Repair only
	// missing files. A completed deletion must never trash a restored note.
	for (let i = 0; i < resumedAt; i++) {
		throwIfCancelled(signal);
		const op = operations[i];
		const capture = await captureAt(op);
		if (capture && op.type === "trash" && i === resumedAt - 1) await persistence.save(journal);
		if (op.type === "write" && !(await vault.stat(op.path))) await repair(i, false);
		await retire(op, capture);
	}
	for (const window of transferWindows(operations, size, resumedAt)) {
		const bodies = await transferAll(window, async (op) => op.type === "write" ? download(op.contentHash!) : undefined, signal);
		for (const [i, op] of window.entries()) {
			throwIfCancelled(signal);
			const target = targets.get(op.path);
			const body = bodies[i];
			if (body && body.byteLength !== target?.size) throw new LocalApplyError();
			const pending = await captureAt(op);
			if (pending && op.type === "trash") capturedDeletions.add(op.path);
			const { mtime, capture } = await applyOperation(op, body, context, pending);
			if (target) target.mtime = mtime;
			throwIfCancelled(signal);
			journal.completed = (journal.completed ?? 0) + 1;
			await persistence.save(journal);
			await retire(op, capture);
			reportProgress(onProgress, 85 + 14 * journal.completed / operations.length,
				`Applying ${journal.completed} of ${operations.length} local changes`);
		}
	}
	throwIfCancelled(signal);
	// Never pair fresh mtimes with old hashes. After restart, earlier writes have no
	// observation in the immutable plan and will simply be hashed on the next scan.
	if (vault.existsExact) {
		for (const [i, op] of operations.entries()) {
			if (op.type === "trash" && (i < resumedAt || capturedDeletions.has(op.path))) continue;
			if ((await vault.existsExact(op.path)) !== (op.type === "write")) throw new LocalApplyError();
		}
	}
	return {
		format: "isomite-sync-baseline-v1",
		vaultId: journal.targetVaultId, revisionId: journal.targetRevisionId, generation: journal.targetGeneration,
		files: [...targets.values()], ignorePatterns: journal.ignorePatterns,
	};
}

/** Identify a capture from the immutable plan, even after a restart. */
function captureId(journal: SyncJournal, op: JournalOperation, keys: DerivedKeys): Promise<string> {
	return hmacObjectKey(keys.pathHmacKey, JSON.stringify(["apply", journal.targetRevisionId, journal.createdAt, op.path]));
}

interface ApplyContext {
	journal: SyncJournal;
	vault: SyncVaultAdapter;
	keys: DerivedKeys;
	preserve: (op: JournalOperation, bytes: Uint8Array) => Promise<void>;
	signal?: AbortSignal;
}

async function applyOperation(
	op: JournalOperation, body: Uint8Array | undefined, context: ApplyContext,
	capture?: string, exclusive = false
): Promise<{ mtime?: number; capture?: string }> {
	const { journal, vault, keys, preserve, signal } = context;
	throwIfCancelled(signal);
	// An outstanding capture proves the deletion already moved the original.
	if (op.type === "trash" && capture) return { capture };
	const before = exclusive ? undefined : await vault.stat(op.path);
	const bytes = before ? await vault.readFile(op.path) : undefined;
	if (before && bytes) {
		if (body && await keyedContentHash(keys.contentHashKey, bytes) === op.contentHash) return { mtime: before.mtime, capture };
		// A different file appeared while a replacement was interrupted. We
		// already checked and preserved the first capture. Free its slot before
		// capturing the new file, never rename over the old copy.
		throwIfCancelled(signal);
		if (capture) {
			await vault.retireCapture!(op.path, capture);
			capture = undefined;
		}
		if (vault.capture && vault.retireCapture && (!body || !vault.canProcess?.(bytes, body))) {
			// Inspect the file actually moved, not a pre-move snapshot. Until we
			// checkpoint the operation its location is derivable from this plan.
			capture = await captureId(journal, op, keys);
			throwIfCancelled(signal);
			const moved = await vault.capture(op.path, capture);
			if (!moved) throw new LocalApplyError();
			await preserve(op, moved);
		} else {
			await preserve(op, bytes);
			const current = await vault.stat(op.path);
			if (!current || before.mtime !== current.mtime || before.size !== current.size) throw new LocalApplyError();
		}
	}
	throwIfCancelled(signal);
	if (op.type === "trash") {
		if (!capture && bytes) await vault.trashFile(op.path, bytes);
		if (await vault.stat(op.path)) throw new LocalApplyError();
		return { capture };
	}
	if (!body) throw new LocalApplyError();
	if ((!before || capture) && vault.createCopy) await vault.createCopy(op.path, body);
	else await vault.writeFile(op.path, body, capture ? undefined : bytes);
	const written = await vault.stat(op.path);
	if (!written || written.size !== body.length ||
		await keyedContentHash(keys.contentHashKey, await vault.readFile(op.path)) !== op.contentHash) throw new LocalApplyError();
	return { mtime: written.mtime, capture };
}

/** All user-visible copies have a unique name. Never overwrite an existing restore. */
export async function saveUniqueCopy(
	vault: SyncVaultAdapter, path: string, bytes: Uint8Array, label: string, reuseVerifiedCopy = false
): Promise<string> {
	assertSafePath(path);
	for (let i = 1; i < 10_000; i++) {
		const copy = copyPath(path, label, i);
		const existing = await vault.stat(copy);
		// A prior attempt may have saved the recovery copy but not the replacement.
		// User-initiated history restores, in contrast, always create a new name.
		if (existing && (!reuseVerifiedCopy || existing.size !== bytes.length)) continue;
		if (!existing) {
			if (vault.createCopy) await vault.createCopy(copy, bytes);
			else await vault.writeFile(copy, bytes);
		}
		const saved = await vault.readFile(copy);
		if (saved.length === bytes.length && saved.every((byte, index) => byte === bytes[index])) return copy;
		if (!existing) throw new LocalApplyError();
	}
	throw new LocalApplyError();
}
