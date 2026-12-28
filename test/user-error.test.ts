import { describe, expect, it } from "vitest";
import { PassphraseMismatchError } from "../src/crypto/bucket-encryption";
import { R2HttpError } from "../src/r2/r2-client";
import { CheckpointError } from "../src/sync/checkpoints";
import { RemoteHeadChangedError } from "../src/sync/revision-store";
import { StaleSyncPlanError } from "../src/sync/scanner";
import { InvalidPairingError, InvalidRecoveryKeyError } from "../src/util/failures";
import { userErrorMessage } from "../src/util/error";

describe("user-facing errors", () => {
	it("explains credential and permission failures with a next step", () => {
		expect(userErrorMessage("connection", new R2HttpError("LIST", 403, "denied"))).toBe(
			"The R2 token does not have permission to use this bucket. Give the token Object Read & Write access to this bucket, then select Test connection again."
		);
		expect(userErrorMessage("sync", new R2HttpError("GET", 401, "invalid"))).toContain(
			"Re-enter the Access Key ID and Secret Access Key"
		);
	});

	it("explains stale local files and concurrent devices", () => {
		expect(userErrorMessage("sync", new StaleSyncPlanError("Note.md"))).toContain(
			"A local file changed"
		);
		expect(userErrorMessage("sync-commit", new RemoteHeadChangedError())).toContain(
			"Another device finished syncing first"
		);
	});

	it("gives safe guidance for unknown failures without exposing technical details", () => {
		const message = userErrorMessage("sync-after-commit", new TypeError("mysterious internal failure"));
		expect(message).toBe(
			"The approved revision is in R2, but this device could not finish applying it. Select Sync to resume before starting anything new."
		);
		expect(message).not.toContain("TypeError");
		expect(message).not.toContain("mysterious");
	});

	it("explains invalid pairing and recovery codes", () => {
		expect(userErrorMessage("pairing-import", new InvalidPairingError())).toContain(
			"Copy a new code"
		);
		expect(userErrorMessage("recovery-import", new InvalidRecoveryKeyError())).toContain(
			"Copy the complete recovery key"
		);
		expect(userErrorMessage("recovery-import", new PassphraseMismatchError())).toContain(
			"recovery key saved from this vault"
		);
	});

	it("gives a concrete recovery path for damaged local state", () => {
		expect(userErrorMessage("sync", new CheckpointError())).toBe(
			"This device's saved sync recovery state is damaged. Do not reset the R2 bucket; make a fresh vault copy, pair it from a working device, and sync there."
		);
	});
});
