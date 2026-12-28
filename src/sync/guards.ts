import { SetupError } from "../util/failures";
import { RemoteHead, SyncBaseline } from "./types";

export class PairingRequiredError extends Error {
	constructor() {
		super("This bucket already contains an Isomite vault. Pair this device before syncing.");
		this.name = "PairingRequiredError";
	}
}

export class VaultIdentityMismatchError extends Error {
	constructor() {
		super("This R2 bucket belongs to a different Isomite vault.");
		this.name = "VaultIdentityMismatchError";
	}
}

export class RemoteRollbackError extends Error {
	constructor() {
		super("R2 points to an older or divergent revision. Sync stopped for recovery.");
		this.name = "RemoteRollbackError";
	}
}

export function assertRemoteIdentity(localVaultId: string | undefined, remoteHead: RemoteHead | undefined): void {
	if (!remoteHead) return;
	if (!localVaultId) throw new PairingRequiredError();
	if (localVaultId !== remoteHead.vaultId) throw new VaultIdentityMismatchError();
}

export function assertRemoteDidNotRollback(baseline: SyncBaseline | undefined, remoteHead: RemoteHead | undefined): void {
	if (!baseline) return;
	if (!remoteHead) throw new RemoteRollbackError();
	if (remoteHead.vaultId !== baseline.vaultId) throw new VaultIdentityMismatchError();
	const ancestor = remoteHead.history.find((item) => item.generation === baseline.generation);
	if (ancestor && ancestor.revisionId !== baseline.revisionId) throw new RemoteRollbackError();
	if (remoteHead.generation < baseline.generation) throw new RemoteRollbackError();
	if (remoteHead.generation === baseline.generation && remoteHead.revisionId !== baseline.revisionId) {
		throw new RemoteRollbackError();
	}
}

export function assertNoUnexpectedBucketObjects(keys: string[], allowStaged = false): void {
	const staged = /^_isomite\/(?:blobs|revisions)\/[0-9a-f]{64}$/;
	if (keys.some((key) => key !== "_isomite/encryption-v1.json" && !(allowStaged && staged.test(key)))) {
		throw new SetupError("The bucket contains other objects but no current revision. Restore its history or use a dedicated empty bucket.");
	}
}
