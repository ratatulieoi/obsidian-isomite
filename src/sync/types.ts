export const SYNC_BASELINE_FORMAT = "isomite-sync-baseline-v1" as const;
export const REMOTE_REVISION_FORMAT = "isomite-revision-v1" as const;
export const REMOTE_HEAD_FORMAT = "isomite-head-v1" as const;

export interface FileState {
	path: string;
	contentHash: string;
	size: number;
	mtime?: number;
}

export interface BaselineFileState extends FileState {
	/** Last local mtime observed after this revision was fully applied. */
	mtime?: number;
}

export interface SyncBaseline {
	format: typeof SYNC_BASELINE_FORMAT;
	vaultId: string;
	revisionId: string;
	generation: number;
	files: BaselineFileState[];
	/** Absent on legacy checkpoints whose mtimes have not been verified. */
	ignorePatterns?: string[];
	completedAt?: string;
}

export interface RemoteRevisionFile {
	path: string;
	contentHash: string;
	size: number;
}

export interface RevisionChangeSummary {
	added: number;
	updated: number;
	deleted: number;
	conflicts: number;
}

export interface RemoteRevision {
	format: typeof REMOTE_REVISION_FORMAT;
	vaultId: string;
	revisionId: string;
	parentRevisionId: string | null;
	generation: number;
	createdAt: string;
	deviceId: string;
	/** User-facing device name. Older revisions may not contain it. */
	deviceName?: string;
	/** User-facing summary. Older revisions may not contain it. */
	changes?: RevisionChangeSummary;
	files: RemoteRevisionFile[];
	ignorePatterns: string[];
}

export interface RemoteHeadHistoryEntry {
	deviceName?: string;
	deviceId?: string;
	changes?: RevisionChangeSummary;
	revisionId: string;
	generation: number;
	createdAt: string;
}

export interface RemoteHead {
	format: typeof REMOTE_HEAD_FORMAT;
	vaultId: string;
	revisionId: string;
	generation: number;
	/** Retained newest-first revisions; the first entry is always this head. */
	history: RemoteHeadHistoryEntry[];
}

export type SyncAction =
	| "noop"
	| "upload"
	| "download"
	| "deleteLocal"
	| "deleteRemote"
	| "mergeText"
	| "keepBoth"
	| "chooseDeleteOrEdit";

export type PlanReason =
	| "localCreated"
	| "remoteCreated"
	| "localChanged"
	| "remoteChanged"
	| "localDeleted"
	| "remoteDeleted"
	| "bothChanged"
	| "sameNewPath"
	| "deleteVsEdit"
	| "alreadyEqual"
	| "bothDeleted";

export interface SyncPlanEntry {
	path: string;
	action: SyncAction;
	reason: PlanReason;
	base?: BaselineFileState;
	local?: FileState;
	remote?: RemoteRevisionFile;
	/** Runtime-only merged bytes produced during planning and shown in review. */
	resolvedContent?: Uint8Array;
	conflictCopyPath?: string;
	/** Only set when we know which revision introduced this remote change. */
	remoteDevice?: string;
	scopeChange?: "included" | "excluded";
	/** The review must ask whether deletion or the edited content wins. */
	decision?: {
		deletedOn: "local" | "remote";
		editedOn: "local" | "remote";
	};
}

export type SyncPlanMode = "normal" | "initialUpload" | "initialDownload";

export interface SyncPlan {
	mode: SyncPlanMode;
	baseRevisionId: string | null;
	remoteRevisionId: string | null;
	entries: SyncPlanEntry[];
	ignoreRulesChanged?: boolean;
	retryingSetup?: boolean;
	legacyRecovery?: boolean;
	skippedPaths?: string[];
	ruleChanges?: {
		added: string[];
		removed: string[];
		includedPaths: string[];
		excludedPaths: string[];
		concurrent: boolean;
	};
	/** This device's saved checkpoint disagreed with R2, so both sides were compared from scratch. */
	rebuildingSyncState?: boolean;
}

export const SYNC_JOURNAL_FORMAT = "isomite-sync-journal-v1" as const;

export interface JournalOperation {
	type: "write" | "trash";
	path: string;
	contentHash?: string;
	expectedLocalHash?: string;
}

export interface SyncJournal {
	format: typeof SYNC_JOURNAL_FORMAT;
	phase: "prepared" | "committed";
	targetVaultId: string;
	targetRevisionId: string;
	targetGeneration: number;
	/** In-scope files only. Only verified local observations have mtimes. */
	targetFiles: BaselineFileState[];
	ignorePatterns?: string[];
	/** Preserve the actual reviewed draft as well as its merge with another device's edits. */
	approvedDraft?: string[];
	/** Absent on v1 journals. */
	commit?: { kind: "publish" | "pull"; previousRevisionId: string | null };
	completed?: number;
	operations: JournalOperation[];
	createdAt: string;
}
