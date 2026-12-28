import { beforeAll, describe, expect, it } from "vitest";
import { initializeOrVerifyEncryption } from "../src/crypto/bucket-encryption";
import type { DerivedKeys } from "../src/crypto/crypto";
import { R2Client } from "../src/r2/r2-client";
import { RemoteHeadChangedError, type RevisionStore } from "../src/sync/revision-store";
import { runSync } from "../src/sync/transaction";
import { NetworkError } from "../src/util/failures";
import { credentials, FaultDevice } from "./fault-store";
import { memoryTransport } from "./memory-r2";

const initialized = memoryTransport();
let keys: DerivedKeys;
beforeAll(async () => {
	keys = await initializeOrVerifyEncryption(new R2Client(credentials, initialized.transport), "synthetic");
});

function freshBucket() {
	const bucket = memoryTransport();
	for (const [key, value] of initialized.objects) bucket.objects.set(key, value);
	return { ...bucket, keys };
}

const original = { "Delete.md": "to trash", "Note.md": "common ancestor" };
const cursor = (position: number) => `cursor ${position} in slot ${position % 2}`;
const publish = ["R2 blob 1", "R2 blob 2", "write plan", "publish plan", "R2 revision", "R2 head", cursor(0)];
const apply = ["trash Delete.md", cursor(1), "trash receipt", "create Download.md", cursor(2), "copy conflict", cursor(3), "replace Note.md", cursor(4)];
const finish = ["write baseline", "publish baseline"];
const cleanup = ["remove plan", "remove slot 0"];

function interruptions(steps: string[]) {
	return steps.flatMap((step, i) => [
		{ point: `before ${step}`, saved: steps.slice(0, i) },
		{ point: `after ${step}`, saved: steps.slice(0, i + 1) },
	]);
}

async function interrupt(device: FaultDevice, point: string, beforeHead?: () => Promise<void>) {
	const error = new Error(point);
	let stopped = false;
	const attempt = runSync(device.open((event) => {
		// Freeze subsequent writes too, even when cleanup swallows the error.
		if (event === point) stopped = true;
		if (stopped) throw error;
	}, beforeHead));
	if (point.includes("remove ")) await expect(attempt).resolves.toMatchObject({ kind: "synced" });
	else if (point.includes("R2 ")) await expect(attempt).rejects.toBeInstanceOf(NetworkError);
	else await expect(attempt).rejects.toBe(error);
	expect(stopped).toBe(true);
}

async function checkInterrupted(device: FaultDevice, saved: string[], local: number, remote: number) {
	const { store, checkpoints } = device.open();
	const head = await store.readHead();
	const baseline = await checkpoints.baseline();
	const journal = await checkpoints.journal();
	expect(head?.head.generation ?? 0).toBe(saved.includes("R2 head") ? remote + 1 : remote);
	expect(baseline?.generation ?? 0).toBe(saved.includes("publish baseline") ? remote + 1 : local);
	if (!saved.includes("publish plan") || saved.includes("publish baseline")) {
		expect(journal).toBeUndefined();
		return;
	}
	expect(journal?.targetGeneration).toBe(remote + 1);
	expect(journal?.phase).toBe(saved.includes(cursor(0)) ? "committed" : "prepared");
	expect(journal?.completed ?? 0).toBe(apply.filter((op) => op.startsWith("cursor") && saved.includes(op)).length);
	if (saved.includes("R2 revision")) expect((await store.readRevision(journal!.targetRevisionId)).generation).toBe(remote + 1);
	if (saved.includes("R2 head")) expect(journal?.targetRevisionId).toBe(head?.head.revisionId);
}

async function contents(store: RevisionStore, revisionId: string) {
	const revision = await store.readRevision(revisionId);
	const files: Record<string, string> = {};
	for (const { path, contentHash } of revision.files) files[path] = new TextDecoder().decode(await store.getBlob(contentHash));
	return files;
}

async function converge(left: FaultDevice, right: FaultDevice, generation: number) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const a = await runSync(left.open());
		const b = await runSync(right.open());
		if (a.kind === "unchanged" && b.kind === "unchanged") break;
		if (attempt === 2) throw new Error("Devices did not converge");
	}
	const { store } = left.open();
	const { head } = (await store.readHead())!;
	expect(head.generation).toBe(generation);
	const revision = await store.readRevision(head.revisionId);
	const files = await contents(store, head.revisionId);
	for (const device of [left, right]) {
		const { checkpoints } = device.open();
		expect(await checkpoints.journal()).toBeUndefined();
		expect(await checkpoints.baseline()).toMatchObject({ vaultId: head.vaultId, generation, revisionId: head.revisionId, files: revision.files });
		expect(device.files).toEqual(files);
	}
	expect(await contents(store, head.history.at(-1)!.revisionId)).toEqual(original);
	return files;
}

function firstDevice(bucket: ReturnType<typeof freshBucket>) {
	const first = new FaultDevice(bucket, "first");
	for (const [path, text] of Object.entries(original)) first.put(path, text);
	return first;
}

async function diverge() {
	const bucket = freshBucket();
	const first = firstDevice(bucket);
	await runSync(first.open());
	const second = new FaultDevice(bucket, "second", first.vaultId);
	await runSync(second.open());
	delete first.files["Delete.md"];
	first.put("Download.md", "remote addition");
	first.put("Note.md", "remote edit");
	await runSync(first.open());
	second.put("Note.md", "local edit");
	second.put("Upload.md", "local addition");
	return { first, second };
}

function expectedFiles(second: FaultDevice) {
	const copy = second.approvedCopies.at(-1)!;
	expect(copy).toMatch(/^Note \(conflict device-second .+\)\.md$/);
	return { "Note.md": "remote edit", [copy]: "local edit", "Download.md": "remote addition", "Upload.md": "local addition" };
}

describe("durable sync boundaries", () => {
	it.each(interruptions(["backup", "begin upload", ...publish, ...finish, ...cleanup]))("restarts first upload $point", async ({ point, saved }) => {
		const bucket = freshBucket();
		const first = firstDevice(bucket);
		await interrupt(first, point);
		await checkInterrupted(first, saved, 0, 0);
		expect(first.files).toEqual(original);
		const staged = [...bucket.objects].filter(([key]) => key.includes("/blobs/"));
		if (saved.includes("R2 blob 1")) expect(staged.length).toBeGreaterThan(0);
		await runSync(first.open());
		expect(first.backup).toEqual(original);
		expect(first.firstUploadId).toBeUndefined();
		const second = new FaultDevice(bucket, "second", first.vaultId);
		expect(await converge(first, second, 1)).toEqual(original);
		for (const [key, object] of staged) expect(bucket.objects.get(key)).toBe(object);
	});

	it.each(interruptions([...publish, ...apply, ...finish, "remove baseline", ...cleanup, "remove slot 1", "remove trash receipt"]))(
		"restarts a conflicting sync $point", async ({ point, saved }) => {
			const { first, second } = await diverge();
			await interrupt(second, point);
			await checkInterrupted(second, saved, 1, 2);
			expect(second.trash).toEqual(saved.includes("trash Delete.md") ? [original["Delete.md"]] : []);
			expect(second.files["Note.md"]).toBe(saved.includes("replace Note.md") ? "remote edit" : "local edit");
			expect(second.files[second.approvedCopies[0]]).toBe(saved.includes("copy conflict") ? "local edit" : undefined);
			const files = await converge(second, first, 3);
			expect(files).toEqual(expectedFiles(second));
			expect(second.trash).toEqual([original["Delete.md"]]);
			expect(second.approvedCopies).toHaveLength(saved.includes("R2 head") ? 1 : 2);
		}
	);

	it.each(["no fault", "before discard plan", "after discard plan"])("never applies a rejected conditional write: %s", async (point) => {
		const { first, second } = await diverge();
		const winRace = async () => {
			first.put("Concurrent.md", "published first");
			await runSync(first.open());
		};
		const local = { ...second.files };
		if (point === "no fault") await expect(runSync(second.open(undefined, winRace))).rejects.toBeInstanceOf(RemoteHeadChangedError);
		else await interrupt(second, point, winRace);
		expect(second.files).toEqual(local);
		expect(second.trash).toEqual([]);
		const journal = await second.open().checkpoints.journal();
		expect(journal?.phase).toBe(point === "before discard plan" ? "prepared" : undefined);
		const files = await converge(second, first, 4);
		expect(files).toEqual({ ...expectedFiles(second), "Concurrent.md": "published first" });
		expect(second.trash).toEqual([original["Delete.md"]]);
	});
});
