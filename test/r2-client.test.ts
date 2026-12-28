import type { RequestUrlParam } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { obsidianR2Transport } from "../src/r2/obsidian-request";
import { R2Client, R2HttpError, R2MissingEtagError, R2PreconditionFailedError, R2Transport } from "../src/r2/r2-client";

const requestUrl = vi.hoisted(() => vi.fn<(request: RequestUrlParam) => Promise<unknown>>());
vi.mock("obsidian", () => ({ requestUrl }));

const credentials = {
	endpoint: "https://abc123.r2.cloudflarestorage.com",
	bucket: "my-vault",
	accessKeyId: "access-key",
	secretAccessKey: "secret-key",
};

function response(status: number, text = "", headers: Record<string, string> = {}): Awaited<ReturnType<R2Transport>> {
	return {
		status,
		headers,
		body: new TextEncoder().encode(text),
		text,
	};
}

describe("R2Client", () => {
	it("uses a signed, read-only ListObjectsV2 request for connection tests", async () => {
		let capturedUrl = "";
		let capturedInit: Parameters<R2Transport>[1] | undefined;
		const transport: R2Transport = async (url, init) => {
			capturedUrl = url;
			capturedInit = init;
			return response(200, "<ListBucketResult><KeyCount>1</KeyCount><Contents></Contents></ListBucketResult>");
		};

		const result = await new R2Client(credentials, transport).testConnection();

		expect(result.objectCount).toBe(1);
		expect(capturedUrl).toContain("/my-vault/?list-type=2&max-keys=1");
		expect(capturedInit?.method).toBe("GET");
		expect(capturedInit?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=access-key\//);
		expect(capturedInit?.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
		expect(capturedInit?.body).toBeUndefined();
	});

	it.each([
		["<KeyCount>0</KeyCount>", 0],
		["<Contents><Key>first</Key></Contents>", 1],
		["<KeyCount>99</KeyCount>", 1],
		["<IsTruncated>true</IsTruncated>", 1],
	] as const)("reports presence, not the total, for %s", async (listing, count) => {
		const transport: R2Transport = async () => response(200, `<ListBucketResult>${listing}</ListBucketResult>`);
		await expect(new R2Client(credentials, transport).testConnection()).resolves.toEqual({ objectCount: count });
	});

	it("does not mistake an invalid response for an empty bucket", async () => {
		const transport: R2Transport = async () => response(200, "<Error>Invalid response</Error>");
		await expect(new R2Client(credentials, transport).testConnection()).rejects.toThrow("invalid bucket listing");
	});

	it("bypasses caches when reading mutable R2 objects", async () => {
		let capturedInit: Parameters<R2Transport>[1] | undefined;
		const transport: R2Transport = async (_url, init) => {
			capturedInit = init;
			return response(200, "object", { etag: '"etag-1"' });
		};

		await new R2Client(credentials, transport).getObject("_isomite/head-v1");

		expect(capturedInit?.headers["cache-control"]).toBe("no-cache, no-store");
		expect(capturedInit?.headers.pragma).toBe("no-cache");
		expect(capturedInit?.headers.authorization).toContain(
			"SignedHeaders=cache-control;host;pragma;x-amz-content-sha256;x-amz-date"
		);
	});

	it("surfaces Cloudflare's XML error code and message", async () => {
		const transport: R2Transport = async () =>
			response(403, "<Error><Code>AccessDenied</Code><Message>Access denied</Message></Error>");

		await expect(new R2Client(credentials, transport).testConnection()).rejects.toThrow(
			"LIST failed with HTTP 403 (AccessDenied: Access denied)"
		);
	});

	it("validates all required connection fields before making a request", async () => {
		let called = false;
		const transport: R2Transport = async () => {
			called = true;
			return response(200);
		};

		await expect(new R2Client({ ...credentials, bucket: "" }, transport).testConnection()).rejects.toThrow(
			"Enter the R2 bucket name."
		);
		expect(called).toBe(false);
	});

	it("does not send signed requests to invalid destinations, even when supplied directly", async () => {
		const transport = vi.fn<R2Transport>();
		for (const invalid of [
			{ endpoint: "https://example.com" },
			{ endpoint: `${credentials.endpoint}/another-bucket` },
			{ endpoint: `${credentials.endpoint}/?query` },
			{ bucket: ".." },
			{ bucket: "my vault" },
			{ accessKeyId: " " },
		]) {
			await expect(new R2Client({ ...credentials, ...invalid }, transport).testConnection()).rejects.toThrow();
		}
		expect(transport).not.toHaveBeenCalled();
	});

	it("lists object metadata and continuation state", async () => {
		const transport: R2Transport = async () =>
			response(
				200,
				"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next&amp;token</NextContinuationToken>" +
					'<Contents><Key>_isomite%2Fignored</Key><LastModified>2026-08-01T00:00:00.000Z</LastModified><ETag>"etag-1"</ETag><Size>42</Size></Contents>' +
					"</ListBucketResult>"
			);

		const result = await new R2Client(credentials, transport).listObjects("_isomite/");

		expect(result).toEqual({
			objects: [
				{
					key: "_isomite%2Fignored",
					etag: "etag-1",
					size: 42,
					lastModified: "2026-08-01T00:00:00.000Z",
				},
			],
			isTruncated: true,
			nextContinuationToken: "next&token",
		});
	});

	it("signs conditional object writes and returns a normalized ETag", async () => {
		let capturedInit: Parameters<R2Transport>[1] | undefined;
		const transport: R2Transport = async (_url, init) => {
			capturedInit = init;
			return response(200, "", { etag: '"abc123"' });
		};

		const result = await new R2Client(credentials, transport).putObject("_isomite/meta.json", new Uint8Array([1]), {
			contentType: "application/json",
			ifNoneMatch: "*",
		});

		expect(result.etag).toBe("abc123");
		expect(capturedInit?.headers["content-type"]).toBe("application/json");
		expect(capturedInit?.headers["if-none-match"]).toBe("*");
		expect(capturedInit?.headers.authorization).toContain(
			"SignedHeaders=content-type;host;if-none-match;x-amz-content-sha256;x-amz-date"
		);
	});

	it("rejects unusable replacement ETags before signing or sending a write", async () => {
		const transport = vi.fn<R2Transport>();
		const client = new R2Client(credentials, transport);
		for (const ifMatch of [undefined, "", "  ", '""', "*", 'W/"weak"', "one,two"]) {
			await expect(client.putObject("head", new Uint8Array(), { ifMatch: ifMatch! })).rejects.toBeInstanceOf(R2MissingEtagError);
			await expect(client.deleteObject("head", ifMatch!)).rejects.toBeInstanceOf(R2MissingEtagError);
		}
		for (const invalid of [{}, { ifMatch: "one", ifNoneMatch: "*" }]) {
			await expect(client.putObject("head", new Uint8Array(), invalid as never)).rejects.toThrow("Invalid R2 write conditions");
		}
		expect(transport).not.toHaveBeenCalled();
	});

	it("distinguishes a missing GET token from a potentially successful PUT", async () => {
		const transport = vi.fn<R2Transport>().mockResolvedValue(response(200));
		const client = new R2Client(credentials, transport);
		await expect(client.getObject("head")).rejects.toMatchObject({
			name: "R2MissingEtagError", operation: "GET", writeMayHaveSucceeded: false,
		});
		await expect(client.putObject("head", new Uint8Array(), { ifMatch: "abc" })).rejects.toMatchObject({
			name: "R2MissingEtagError", operation: "PUT", writeMayHaveSucceeded: true,
		});
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("retries transient HTTP and transport read failures within a fixed budget", async () => {
		const transport = vi.fn<R2Transport>()
			.mockRejectedValueOnce(new Error("Network error"))
			.mockResolvedValueOnce(response(503))
			.mockResolvedValue(response(200, "data", { ETag: '"version"' }));
		await expect(new R2Client(credentials, transport).getObject("head")).resolves.toMatchObject({ etag: "version" });
		expect(transport).toHaveBeenCalledTimes(3);
	});

	it("stops retrying busy listings and exposes the final HTTP status", async () => {
		const transport = vi.fn<R2Transport>().mockResolvedValue(response(429));
		await expect(new R2Client(credentials, transport).testConnection()).rejects.toMatchObject({
			name: "R2HttpError", operation: "LIST", status: 429,
		});
		expect(transport).toHaveBeenCalledTimes(3);
	});

	it("never retries permanent failures, rejected writes or uncertain writes", async () => {
		const transport = vi.fn<R2Transport>()
			.mockResolvedValueOnce(response(403))
			.mockResolvedValueOnce(response(404, "<Error><Code>NoSuchBucket</Code></Error>"))
			.mockResolvedValueOnce(response(412))
			.mockResolvedValueOnce(response(503))
			.mockRejectedValueOnce(new Error("Network error"));
		const client = new R2Client(credentials, transport);
		await expect(client.getObject("head")).rejects.toBeInstanceOf(R2HttpError);
		await expect(client.getObject("head")).rejects.toMatchObject({ name: "R2HttpError", status: 404 });
		const put = () => client.putObject("head", new Uint8Array(), { ifMatch: "one" });
		await expect(put()).rejects.toBeInstanceOf(R2PreconditionFailedError);
		await expect(put()).rejects.toMatchObject({ status: 503 });
		await expect(put()).rejects.toThrow("Network error");
		expect(transport).toHaveBeenCalledTimes(5);
	});

	it("passes whole binary buffers through Obsidian without decoding and isolates partial views", async () => {
		const data = new Uint8Array([1, 2, 3, 4]);
		requestUrl.mockResolvedValue({
			status: 200,
			headers: { ETag: "etag" },
			arrayBuffer: data.buffer,
			get text(): string { throw new Error("Decoded binary response"); },
		});
		const client = new R2Client(credentials, obsidianR2Transport);
		const result = await client.getObject("blob");
		expect(result.body.buffer).toBe(data.buffer);
		await client.putObject("blob", data, { ifNoneMatch: "*" });
		expect(requestUrl.mock.calls[1][0].body).toBe(data.buffer);
		await client.putObject("blob2", data.subarray(1, 3), { ifNoneMatch: "*" });
		expect(requestUrl.mock.calls[2][0].body).toEqual(new Uint8Array([2, 3]).buffer);
	});

	it("signs conditional deletes", async () => {
		let capturedInit: Parameters<R2Transport>[1] | undefined;
		const transport: R2Transport = async (_url, init) => {
			capturedInit = init;
			return response(204);
		};

		await new R2Client(credentials, transport).deleteObject("_isomite/old", "etag-1");

		expect(capturedInit?.method).toBe("DELETE");
		expect(capturedInit?.headers["if-match"]).toBe("etag-1");
	});
});
