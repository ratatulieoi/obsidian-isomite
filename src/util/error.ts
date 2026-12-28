import { PassphraseMismatchError } from "../crypto/bucket-encryption";
import { R2HttpError, R2MissingEtagError, R2NotFoundError } from "../r2/r2-client";
import { CheckpointError, CheckpointReadError } from "../sync/checkpoints";
import { PairingRequiredError, RemoteRollbackError, VaultIdentityMismatchError } from "../sync/guards";
import { LocalApplyError, UnknownCommitError } from "../sync/journal";
import { VaultPathError } from "../sync/path-guards";
import { RemoteHeadChangedError } from "../sync/revision-store";
import { StaleSyncPlanError } from "../sync/scanner";
import { BackupError, InvalidPairingError, InvalidRecoveryKeyError, InvalidRemoteDataError, NetworkError, SetupError } from "./failures";

export type UserErrorContext =
	| "connection"
	| "encryption"
	| "pairing-import"
	| "pairing-export"
	| "recovery-import"
	| "recovery-export"
	| "history"
	| "sync"
	| "sync-commit"
	| "sync-after-commit";

/** Removes JavaScript error-class prefixes from text shown outside diagnostics. */
export function errorMessage(error: unknown): string {
	return String(error).replace(/^[A-Za-z][A-Za-z0-9]*Error:\s*/, "").trim();
}

/** Operation and transaction state are authoritative, never text in a server response. */
export function userErrorMessage(context: UserErrorContext, error: unknown): string {
	if (error instanceof RemoteHeadChangedError) {
		return "Another device finished syncing first. Select Sync to review the latest version.";
	}
	if (error instanceof UnknownCommitError) {
		return "Isomite cannot verify the interrupted sync against R2. Keep the recovery files, check the bucket and restore its missing history before retrying.";
	}
	if (error instanceof StaleSyncPlanError && context !== "sync-after-commit") {
		return "A local file changed during review. Wait for edits to finish, then select Sync again.";
	}
	if (context === "sync-commit") return fallbackMessage(context);
	if (context === "sync-after-commit") {
		if (error instanceof NetworkError) return "The approved revision is in R2. Reconnect, then select Sync to finish applying the remaining files.";
		if (error instanceof StaleSyncPlanError) return "A file changed while Isomite was applying the approved revision. Wait for saves to finish, then select Sync to preserve the edit and resume.";
		if (error instanceof LocalApplyError) return "The approved sync is saved, but local verification failed. Check the affected files and available storage, then select Sync again.";
		return fallbackMessage(context);
	}
	if (error instanceof VaultPathError) return `${error.message}. Rename the file or folder to a distinct, portable name and sync again.`;
	if (error instanceof SetupError) return error.message;
	if (error instanceof NetworkError) return `Can't reach R2. Check your connection, then ${retryAction(context)}.`;
	if (error instanceof R2MissingEtagError) {
		return error.writeMayHaveSucceeded
			? "R2 may have accepted a write without returning its version. Verify the bucket and retry the operation."
			: "R2 didn't send a reliable file version. To avoid overwriting changes, Isomite stopped. Check your connection and retry.";
	}
	if (error instanceof R2NotFoundError) return "Part of the sync history is missing from R2. Check the bucket and restore missing objects before syncing.";
	if (error instanceof R2HttpError) {
		if (error.status === 401 || ["InvalidAccessKeyId", "SignatureDoesNotMatch"].includes(error.code)) {
			return `R2 rejected the credentials. Re-enter the Access Key ID and Secret Access Key from a bucket-scoped token, then ${retryAction(context)}.`;
		}
		if (error.status === 403) {
			return `The R2 token does not have permission to use this bucket. Give the token Object Read & Write access to this bucket, then ${retryAction(context)}.`;
		}
		if (error.status === 429 || error.status >= 500) return `R2 is temporarily unavailable. Wait a moment, then ${retryAction(context)}.`;
	}
	if (error instanceof RemoteRollbackError) return "R2 no longer contains the expected revision. Check the bucket and its history before syncing again.";
	if (error instanceof VaultIdentityMismatchError) return "This device is connected to a different Isomite vault. Verify the bucket or recover in a new vault.";
	if (error instanceof PairingRequiredError) return "This bucket already has a vault. Open Connection and security → Recover vault, or use a pairing code.";
	if (error instanceof PassphraseMismatchError) {
		if (context === "recovery-import") return "This key cannot unlock the selected bucket. Use the recovery key saved from this vault.";
		if (context === "pairing-import") return "This code cannot unlock the bucket. Copy a new code from a connected device.";
		return "Can't unlock this vault. Use its original passphrase or import the recovery key.";
	}
	if (error instanceof InvalidPairingError) return "Invalid pairing code. Copy a new code and paste it in full.";
	if (error instanceof InvalidRecoveryKeyError) return "Invalid key. Copy the complete recovery key and try again.";
	if (error instanceof CheckpointReadError) return "Isomite could not read local sync progress. Keep the plugin folder intact, check storage access and select Sync again.";
	if (error instanceof CheckpointError) return "This device's saved sync recovery state is damaged. Do not reset the R2 bucket; make a fresh vault copy, pair it from a working device, and sync there.";
	if (error instanceof InvalidRemoteDataError || (error instanceof DOMException && error.name === "OperationError")) {
		return "Isomite could not verify the encrypted data. Stop syncing and check your bucket, keys and backups.";
	}
	if (error instanceof BackupError) return "The first backup ZIP could not be saved. Check free space, write access and ZIP size limits.";
	if (error instanceof DOMException && error.name === "NotAllowedError" && (context === "pairing-export" || context === "recovery-export")) {
		return `Allow Obsidian to use the clipboard, then ${retryAction(context)}.`;
	}
	return fallbackMessage(context);
}

function fallbackMessage(context: UserErrorContext): string {
	switch (context) {
		case "connection":
			return "Check the endpoint, bucket and access keys, then select Test connection.";
		case "encryption":
			return "Check the bucket and passphrase, then verify encryption again.";
		case "pairing-import":
			return "Copy a fresh pairing code from a connected device and paste it in full.";
		case "pairing-export":
			return "The pairing code could not be created. Sync this device and verify vault encryption, then select Copy pairing code again.";
		case "recovery-import":
			return "Check that this recovery key belongs to the vault, then paste it again.";
		case "recovery-export":
			return "The recovery key could not be copied. Verify vault encryption, then select Copy recovery key again.";
		case "history":
			return "Check the R2 connection, then select View history again.";
		case "sync-commit":
			return "Isomite could not confirm whether R2 saved this sync. Select Sync again; Isomite will verify the current state before changing anything.";
		case "sync-after-commit":
			return "The approved revision is in R2, but this device could not finish applying it. Select Sync to resume before starting anything new.";
		case "sync":
			return "Sync stopped before saving a revision. Restart Obsidian and try again.";
	}
}

function retryAction(context: UserErrorContext): string {
	switch (context) {
		case "connection": return "select Test connection again";
		case "encryption": return "select Verify encryption again";
		case "pairing-import": return "import the pairing code again";
		case "pairing-export": return "select Copy pairing code again";
		case "recovery-import": return "import the recovery key again";
		case "recovery-export": return "select Copy recovery key again";
		case "history": return "select View history again";
		case "sync":
		case "sync-commit":
		case "sync-after-commit": return "select Sync again";
	}
}
