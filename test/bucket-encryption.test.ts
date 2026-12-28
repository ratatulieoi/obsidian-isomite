import { describe, expect, it } from "vitest";
import {
	EncryptionSession,
	initializeOrVerifyEncryption,
	PassphraseMismatchError,
	verifyPassphrase,
	verifyRecoveryKey,
} from "../src/crypto/bucket-encryption";
import { exportRecoveryKey, generateSaltBase64 } from "../src/crypto/crypto";
import { R2Client, R2Transport, R2TransportResponse } from "../src/r2/r2-client";

const credentials = {
	endpoint: "https://abc123.r2.cloudflarestorage.com",
	bucket: "vault",
	accessKeyId: "access-key",
	secretAccessKey: "secret-key",
};

const metadataKey = "_isomite/encryption-v1.json";

class MemoryR2 {
	readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
	readonly requests: Array<Parameters<R2Transport>[1]> = [];
	private nextEtag = 1;

	readonly transport: R2Transport = async (url, init) => {
		this.requests.push(init);
		const key = decodeURIComponent(new URL(url).pathname.replace(/^\/vault\//, ""));
		const existing = this.objects.get(key);

		if (init.method === "GET") {
			if (new URL(url).searchParams.get("list-type") === "2") {
				const contents = [...this.objects.entries()].map(([objectKey, object]) =>
					`<Contents><Key>${objectKey}</Key><LastModified>2026-08-01T00:00:00.000Z</LastModified><ETag>"${object.etag}"</ETag><Size>${object.body.byteLength}</Size></Contents>`
				).join("");
				return makeResponse(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
			}
			if (!existing) return makeResponse(404, "<Error><Code>NoSuchKey</Code></Error>");
			return makeResponse(200, new TextDecoder().decode(existing.body), { etag: `"${existing.etag}"` });
		}

		if (init.method === "PUT") {
			if (init.headers["if-none-match"] === "*" && existing) return makeResponse(412);
			if (init.headers["if-match"] && init.headers["if-match"] !== existing?.etag) return makeResponse(412);
			const etag = String(this.nextEtag++);
			this.objects.set(key, { body: init.body?.slice() ?? new Uint8Array(), etag });
			return makeResponse(200, "", { etag: `"${etag}"` });
		}

		return makeResponse(405);
	};

	keys(): string[] {
		return [...this.objects.keys()];
	}
}

describe("bucket encryption metadata", () => {
	it("initializes one Isomite metadata object and verifies the same passphrase", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);

		await initializeOrVerifyEncryption(client, "correct passphrase");
		await expect(initializeOrVerifyEncryption(client, "correct passphrase")).resolves.toBeDefined();
		expect(bucket.keys()).toEqual([metadataKey]);
		const puts = bucket.requests.filter((request) => request.method === "PUT");
		expect(puts).toHaveLength(1);
		expect(puts[0].headers["if-none-match"]).toBe("*");
		expect(puts[0].headers["if-match"]).toBeUndefined();
	});

	it("refuses to initialize encryption in a non-empty bucket", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		await client.putObject("unrelated.txt", new TextEncoder().encode("data"), { ifNoneMatch: "*" });

		await expect(initializeOrVerifyEncryption(client, "correct passphrase")).rejects.toThrow("dedicated empty bucket");
		expect(bucket.keys()).toEqual(["unrelated.txt"]);
	});

	it("verifies a pairing passphrase without writing", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		await initializeOrVerifyEncryption(client, "correct passphrase");

		await expect(verifyPassphrase(client, "correct passphrase")).resolves.toBeDefined();
		expect(bucket.keys()).toEqual(["_isomite/encryption-v1.json"]);
	});

	it("never initializes a bucket while verifying a pairing passphrase", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		await client.putObject("unrelated.txt", new TextEncoder().encode("data"), { ifNoneMatch: "*" });

		await expect(verifyPassphrase(client, "correct passphrase")).rejects.toThrow("does not contain initialized");
		expect(bucket.keys()).toEqual(["unrelated.txt"]);
	});

	it("completes salt-only metadata from older clients only on an explicit conditional update", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		const partial = { format: "isomite-encryption-v1", saltBase64: generateSaltBase64() };
		bucket.objects.set(metadataKey, { body: new TextEncoder().encode(JSON.stringify(partial)), etag: "old" });
		const session = new EncryptionSession();
		await expect(session.unlock(client, "pass", "")).rejects.toThrow("does not contain initialized");
		expect(bucket.requests.map(({ method }) => method)).toEqual(["GET"]);
		await session.unlock(client, "pass", "", true);
		const puts = bucket.requests.filter((request) => request.method === "PUT");
		expect(puts).toHaveLength(1);
		expect(puts[0].headers["if-match"]).toBe("old");
		expect(puts[0].headers["if-none-match"]).toBeUndefined();
	});

	it("does not reinitialize a damaged vault containing salt-only metadata and other data", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		const partial = { format: "isomite-encryption-v1", saltBase64: generateSaltBase64() };
		bucket.objects.set(metadataKey, { body: new TextEncoder().encode(JSON.stringify(partial)), etag: "old" });
		bucket.objects.set("_isomite/head-v1", { body: new Uint8Array(), etag: "head" });
		await expect(initializeOrVerifyEncryption(client, "pass")).rejects.toThrow("incomplete");
		expect(bucket.requests.every(({ method }) => method === "GET")).toBe(true);
	});

	it("stops on a missing metadata GET token and never replays a PUT without a response token", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, async (url, init) => {
			const response = await bucket.transport(url, init);
			return { ...response, headers: {} };
		});
		const session = new EncryptionSession();
		await expect(session.unlock(client, "pass", "", true)).rejects.toMatchObject({
			name: "R2MissingEtagError", operation: "PUT", writeMayHaveSucceeded: true,
		});
		await expect(session.unlock(client, "pass", "", true)).rejects.toMatchObject({
			name: "R2MissingEtagError", operation: "GET", writeMayHaveSucceeded: false,
		});
		expect(bucket.requests.map(({ method }) => method)).toEqual(["GET", "GET", "PUT", "GET"]);
	});

	it("verifies the winning salt and key check when a concurrent creator wins", async () => {
		const bucket = new MemoryR2();
		const winner = new R2Client(credentials, bucket.transport);
		const loser = new R2Client(credentials, async (url, init) => {
			if (init.method === "PUT") await initializeOrVerifyEncryption(winner, "pass");
			return bucket.transport(url, init);
		});
		const keys = await initializeOrVerifyEncryption(loser, "pass");
		await expect(verifyRecoveryKey(winner, keys)).resolves.toBeUndefined();
		expect(bucket.requests.filter(({ method }) => method === "PUT")).toHaveLength(2);
	});

	it("rejects the wrong passphrase without creating another object", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		await initializeOrVerifyEncryption(client, "correct passphrase");

		await expect(initializeOrVerifyEncryption(client, "wrong passphrase")).rejects.toThrow(
			PassphraseMismatchError
		);
		expect(bucket.keys()).toEqual(["_isomite/encryption-v1.json"]);
	});
});

describe("EncryptionSession", () => {
	it("checks metadata on every call and reuses keys only for the same client, secret and version", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		const session = new EncryptionSession();
		const original = await session.unlock(client, "pass", "", true);
		bucket.requests.length = 0;
		expect(await session.unlock(client, "pass", "")).toBe(original);
		const stored = bucket.objects.get(metadataKey);
		if (!stored) throw new Error("Missing test metadata");
		stored.etag = "changed";
		const refreshed = await session.unlock(client, "pass", "");
		expect(refreshed).not.toBe(original);
		const other = new R2Client(credentials, bucket.transport);
		const switched = await session.unlock(other, "pass", "");
		expect(switched).not.toBe(refreshed);
		session.clear();
		expect(await session.unlock(other, "pass", "")).not.toBe(switched);
		await expect(session.unlock(other, "incorrect", "")).rejects.toBeInstanceOf(PassphraseMismatchError);
		expect(bucket.requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET", "GET"]);
	});

	it("rejects changed key material even if the ETag stays the same and never repairs missing metadata", async () => {
		const bucket = new MemoryR2();
		const client = new R2Client(credentials, bucket.transport);
		const session = new EncryptionSession();
		const keys = await session.unlock(client, "pass", "", true);
		const recovery = await exportRecoveryKey(keys);
		const imported = await session.unlock(client, "", recovery);
		expect(await session.unlock(client, "", recovery)).toBe(imported);
		bucket.requests.length = 0;
		const stored = bucket.objects.get(metadataKey);
		if (!stored) throw new Error("Missing test metadata");
		const corrupted = new TextDecoder().decode(stored.body).replace(/"keyCheck":"[^"]+"/, '"keyCheck":"invalid"');
		stored.body = new TextEncoder().encode(corrupted);
		await expect(session.unlock(client, "", recovery)).rejects.toBeInstanceOf(PassphraseMismatchError);
		bucket.objects.clear();
		await expect(session.unlock(client, "pass", "")).rejects.toThrow("does not contain initialized");
		await expect(session.unlock(client, "pass", recovery, true)).rejects.toThrow("does not contain initialized");
		expect(bucket.requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET"]);
	});
});

function makeResponse(
	status: number,
	text = "",
	headers: Record<string, string> = {}
): R2TransportResponse {
	return {
		status,
		headers,
		body: new TextEncoder().encode(text),
		text,
	};
}
