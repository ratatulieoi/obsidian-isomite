import { DerivedKeys, keyedContentHash } from "../crypto/crypto";
import { SyncCancelledError, SyncProgressCallback } from "./progress";
import { FileState, SyncBaseline } from "./types";
import { SyncVaultAdapter } from "./vault-adapter";

export async function scanLocalFiles(
	vault: SyncVaultAdapter,
	keys: DerivedKeys,
	baseline?: SyncBaseline,
	ignorePatterns: string[] = [],
	onProgress?: SyncProgressCallback,
	signal?: AbortSignal,
	options: { dirty?: ReadonlySet<string>; useIndex?: boolean; excluded?: Set<string>; skipped?: Set<string> } = {}
): Promise<FileState[]> {
	const baselineByPath = new Map((baseline?.files ?? []).map((file) => [file.path, file]));
	const { dirty, useIndex, excluded } = options;
	const metadata = await vault.listFiles(ignorePatterns, signal, { index: useIndex ? baselineByPath : undefined, dirty, excluded, skipped: options.skipped });
	const states: FileState[] = [];

	let completedFiles = 0;
	for (const file of metadata) {
		if (signal?.aborted) throw new SyncCancelledError();
		const previous = baselineByPath.get(file.path);
		if (!file.uncertain && previous && previous.mtime === file.mtime && previous.size === file.size && !dirty?.has(file.path)) {
			states.push({ ...file, contentHash: previous.contentHash });
			completedFiles++;
			reportScanProgress(onProgress, completedFiles, metadata.length);
			continue;
		}
		const bytes = await vault.readFile(file.path);
		if (bytes.byteLength !== file.size) throw new StaleSyncPlanError(file.path);
		const { path, size, mtime } = file;
		states.push({ path, size, mtime, contentHash: await keyedContentHash(keys.contentHashKey, bytes) });
		completedFiles++;
		reportScanProgress(onProgress, completedFiles, metadata.length);
	}
	if (signal?.aborted) throw new SyncCancelledError();
	if (metadata.length === 0) reportScanProgress(onProgress, 0, 0);
	return states;
}

/** Exact stale-review check for every affected local path. */
export async function assertLocalPlanStillCurrent(
	vault: SyncVaultAdapter,
	keys: DerivedKeys,
	expectations: Array<{ path: string; state?: FileState; unchanged?: boolean }>,
	ignorePatterns: string[] = [],
	signal?: AbortSignal,
	preflight = false
): Promise<void> {
	const expectedByPath = new Map(expectations.map((expectation) => [expectation.path, expectation]));
	const destinations = new Set(expectations.filter(({ unchanged }) => !unchanged).map(({ path }) => path));
	// Before staging, use the host index for untouched files only. The final
	// check before publication always verifies actual metadata for the entire scope.
	const index = preflight ? new Map<string, FileState>() : undefined;
	if (index) for (const { path, state, unchanged } of expectations) if (state && unchanged) index.set(path, state);
	const currentFiles = await vault.listFiles(ignorePatterns, signal, { destinations, index });
	const currentByPath = new Map(currentFiles.map((file) => [file.path, file]));

	for (const [path, { state: expected, unchanged }] of expectedByPath) {
		if (signal?.aborted) throw new SyncCancelledError();
		const current = currentByPath.get(path);
		if (!expected) {
			// A second incomplete listing must not turn an existing file into a deletion.
			if (current || await vault.stat(path)) throw new StaleSyncPlanError(path);
			continue;
		}
		if (!current || current.size !== expected.size) throw new StaleSyncPlanError(path);
		// Untouched files are never overwritten. Changes to their observed metadata
		// invalidate the review; changed paths are always verified byte-for-byte.
		if (unchanged && !current.uncertain && expected.mtime !== undefined) {
			if (current.mtime !== expected.mtime) throw new StaleSyncPlanError(path);
			continue;
		}
		const bytes = await vault.readFile(path);
		const hash = await keyedContentHash(keys.contentHashKey, bytes);
		if (hash !== expected.contentHash) throw new StaleSyncPlanError(path);
	}

	for (const path of currentByPath.keys()) {
		if (!expectedByPath.has(path)) throw new StaleSyncPlanError(path);
	}
}

function reportScanProgress(callback: SyncProgressCallback | undefined, completed: number, total: number): void {
	callback?.({
		percent: total === 0 ? 30 : 15 + Math.round((completed / total) * 15),
		stage: total === 0 ? "Local scan complete" : `Scanning ${completed} of ${total} local files`,
	});
}

export class StaleSyncPlanError extends Error {
	constructor(readonly path: string) {
		super(`The reviewed sync plan is stale because this file changed: ${path}`);
		this.name = "StaleSyncPlanError";
	}
}
