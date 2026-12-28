import { NetworkError, SetupError } from "../util/failures";
import { asBufferSource } from "../util/bytes";
import { isR2BucketName, parseR2Endpoint } from "./endpoint";

export interface R2Credentials {
	endpoint: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
}

export interface R2TransportResponse {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
	text: string;
}

export type R2Transport = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body?: Uint8Array;
	}
) => Promise<R2TransportResponse>;

export interface R2ConnectionResult {
	/** The connection probe is capped at one object, not a bucket total. */
	objectCount: number;
}

export interface R2GetResult {
	body: Uint8Array;
	etag: string;
}

export interface R2ListedObject {
	key: string;
	etag: string;
	size: number;
	lastModified: string;
}

export interface R2ListResult {
	objects: R2ListedObject[];
	isTruncated: boolean;
	nextContinuationToken?: string;
}

export type R2PutOptions = { contentType?: string; cacheControl?: string } & (
	{ ifNoneMatch: "*"; ifMatch?: never } | { ifMatch: string; ifNoneMatch?: never }
);

export interface R2PutResult {
	etag: string;
}

export class R2MissingEtagError extends Error {
	readonly writeMayHaveSucceeded: boolean;

	constructor(readonly operation: "GET" | "PUT" | "IF-MATCH", readonly key: string) {
		super(operation === "IF-MATCH"
			? `A conditional request for ${key} requires a valid ETag.`
			: `${operation} ${key} returned no usable ETag.${operation === "PUT" ? " R2 may have saved the object." : ""}`);
		this.name = "R2MissingEtagError";
		this.writeMayHaveSucceeded = operation === "PUT";
	}
}

export class R2HttpError extends Error {
	constructor(readonly operation: string, readonly status: number, message: string, readonly code = "") {
		super(message);
		this.name = "R2HttpError";
	}
}

export class R2NotFoundError extends R2HttpError {
	constructor(key: string) {
		super(`GET ${key}`, 404, `R2 object not found: ${key}`);
		this.name = "R2NotFoundError";
	}
}

export class R2PreconditionFailedError extends R2HttpError {
	constructor(operation = "Conditional request") {
		super(operation, 412, "R2 object changed before the conditional request completed.");
		this.name = "R2PreconditionFailedError";
	}
}

/**
 * Small Cloudflare R2 client that signs path-style S3 REST requests with AWS
 * Signature Version 4. It uses WebCrypto rather than the AWS SDK so the same
 * implementation works in Obsidian on desktop and mobile.
 */
export class R2Client {
	private readonly credentials: R2Credentials;

	constructor(credentials: R2Credentials, private readonly transport: R2Transport) {
		this.credentials = { ...credentials };
	}

	async testConnection(): Promise<R2ConnectionResult> {
		const response = await this.signedRequest({
			method: "GET",
			key: "",
			query: { "list-type": "2", "max-keys": "1" },
		});
		assertSuccess("LIST", response);
		return { objectCount: hasListedObjects(response.text) ? 1 : 0 };
	}

	async listObjects(prefix = "", continuationToken?: string): Promise<R2ListResult> {
		const query: Record<string, string> = { "list-type": "2", prefix };
		if (continuationToken) query["continuation-token"] = continuationToken;
		const response = await this.signedRequest({ method: "GET", key: "", query });
		assertSuccess("LIST", response);
		return parseListObjects(response.text);
	}

	async getObject(key: string): Promise<R2GetResult> {
		const response = await this.signedRequest({ method: "GET", key });
		if (response.status === 404) {
			const code = extractXml(response.text, "Code");
			if (!code || code === "NoSuchKey") throw new R2NotFoundError(key);
		}
		assertSuccess(`GET ${key}`, response);
		return {
			body: response.body,
			etag: requireEtag(getHeader(response.headers, "etag"), "GET", key),
		};
	}

	async putObject(key: string, body: Uint8Array, options: R2PutOptions, beforeSend?: () => Promise<void>): Promise<R2PutResult> {
		if (!options || ("ifMatch" in options) === ("ifNoneMatch" in options)) throw new Error("Invalid R2 write conditions.");
		const headers: Record<string, string> = {};
		if (options.contentType) headers["content-type"] = options.contentType;
		if (options.cacheControl) headers["cache-control"] = options.cacheControl;
		if ("ifMatch" in options) headers["if-match"] = requireEtag(options.ifMatch, "IF-MATCH", key);
		if ("ifNoneMatch" in options) {
			if (options.ifNoneMatch !== "*") throw new Error("Invalid R2 write conditions.");
			headers["if-none-match"] = options.ifNoneMatch;
		}

		const response = await this.signedRequest({ method: "PUT", key, headers, body, beforeSend });
		if (response.status === 412) throw new R2PreconditionFailedError(`PUT ${key}`);
		assertSuccess(`PUT ${key}`, response);
		return { etag: requireEtag(getHeader(response.headers, "etag"), "PUT", key) };
	}

	async deleteObject(key: string, ifMatch: string): Promise<void> {
		const headers = { "if-match": requireEtag(ifMatch, "IF-MATCH", key) };
		const response = await this.signedRequest({ method: "DELETE", key, headers });
		if (response.status === 404) return;
		if (response.status === 412) throw new R2PreconditionFailedError(`DELETE ${key}`);
		assertSuccess(`DELETE ${key}`, response);
	}

	private async signedRequest(request: {
		method: string;
		key: string;
		query?: Record<string, string>;
		headers?: Record<string, string>;
		body?: Uint8Array;
		beforeSend?: () => Promise<void>;
	}): Promise<R2TransportResponse> {
		const credentials = validateCredentials(this.credentials);
		const endpoint = new URL(credentials.endpoint);
		const { amzDate, dateStamp } = createAmzDate(new Date());
		const body = request.body ?? new Uint8Array();
		const bodyHash = await sha256Hex(body);
		const canonicalUri = `/${encodePathSegment(credentials.bucket)}/${encodeObjectKey(request.key)}`;
		const canonicalQuery = canonicalizeQuery(request.query ?? {});

		const headers = normalizeHeaders({
			host: endpoint.host,
			"x-amz-content-sha256": bodyHash,
			"x-amz-date": amzDate,
			// Do not use a cached head, metadata object or empty-bucket probe.
			...(request.method === "GET" ? { "cache-control": "no-cache, no-store", pragma: "no-cache" } : {}),
			...(request.headers ?? {}),
		});
		const signedHeaderNames = Object.keys(headers).sort();
		const canonicalHeaders = signedHeaderNames
			.map((name) => `${name}:${normalizeHeaderValue(headers[name])}\n`)
			.join("");
		const signedHeaders = signedHeaderNames.join(";");
		const canonicalRequest = [
			request.method,
			canonicalUri,
			canonicalQuery,
			canonicalHeaders,
			signedHeaders,
			bodyHash,
		].join("\n");

		const scope = `${dateStamp}/auto/s3/aws4_request`;
		const stringToSign = [
			"AWS4-HMAC-SHA256",
			amzDate,
			scope,
			await sha256Hex(new TextEncoder().encode(canonicalRequest)),
		].join("\n");
		const signingKey = await deriveSigningKey(credentials.secretAccessKey, dateStamp);
		const signature = hex(await hmacSha256(signingKey, stringToSign));
		const authorization =
			`AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, ` +
			`SignedHeaders=${signedHeaders}, Signature=${signature}`;
		const url = `${endpoint.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;

		const transportHeaders: Record<string, string> = { ...headers, authorization };
		delete transportHeaders.host;
		// Compression can turn a strong object ETag into a weak one. Keep this
		// transport preference out of the signature and allow compressed listings.
		if (request.method === "GET" && request.key) transportHeaders["accept-encoding"] = "identity";
		const send = () => this.transport(url, {
			method: request.method,
			headers: transportHeaders,
			body: request.body,
		});
		// Run local validation after asynchronous signing. A rejection here is
		// not a transport failure and the conditional request has not been sent.
		await request.beforeSend?.();
		// A lost write response needs reconciliation, not a second write.
		try {
			return await (request.method === "GET" ? retryRead(send) : send());
		} catch (error) {
			if (error instanceof R2HttpError || (error instanceof Error && error.name === "AbortError")) throw error;
			throw new NetworkError("Network error");
		}
	}
}

async function retryRead(send: () => Promise<R2TransportResponse>): Promise<R2TransportResponse> {
	const schedule = typeof window === "undefined" ? setTimeout : window.setTimeout.bind(window);
	for (const delay of [200, 500]) {
		try {
			const response = await send();
			if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
		} catch (error) {
			// Only transport failures reach this catch. Validation, signing and
			// response parsing happen outside the retry loop.
			if (error instanceof R2HttpError || (error instanceof Error && error.name === "AbortError")) throw error;
		}
		await new Promise<void>((resolve) => schedule(resolve, delay));
	}
	return send();
}

function validateCredentials(credentials: R2Credentials): R2Credentials {
	if (!credentials.endpoint) throw new SetupError("Enter the R2 S3 API endpoint.");
	if (!isR2BucketName(credentials.bucket)) throw new SetupError("Enter the R2 bucket name.");
	if (!credentials.accessKeyId || /\s/.test(credentials.accessKeyId)) throw new SetupError("Enter the R2 Access Key ID.");
	if (!credentials.secretAccessKey || /\s/.test(credentials.secretAccessKey)) throw new SetupError("Enter the R2 Secret Access Key.");

	const parsed = parseR2Endpoint(credentials.endpoint);
	if (!parsed || parsed.bucket) throw new SetupError("The R2 endpoint must be a Cloudflare HTTPS S3 API endpoint without a bucket path.");
	return { ...credentials, endpoint: parsed.endpoint };
}

function createAmzDate(date: Date): { amzDate: string; dateStamp: string } {
	const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function awsEncode(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
		`%${character.charCodeAt(0).toString(16).toUpperCase()}`
	);
}

function encodePathSegment(value: string): string {
	return awsEncode(value);
}

function encodeObjectKey(key: string): string {
	return key.split("/").map(awsEncode).join("/");
}

function canonicalizeQuery(query: Record<string, string>): string {
	return Object.entries(query)
		.map(([key, value]) => [awsEncode(key), awsEncode(value)] as const)
		.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
			leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey)
		)
		.map(([key, value]) => `${key}=${value}`)
		.join("&");
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
	const normalized: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) normalized[name.toLowerCase()] = value;
	return normalized;
}

function normalizeHeaderValue(value: string): string {
	return value.trim().replace(/\s+/g, " ");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", asBufferSource(bytes)));
}

async function hmacSha256(key: Uint8Array | ArrayBuffer, message: string): Promise<ArrayBuffer> {
	const bytes = key instanceof Uint8Array ? key : new Uint8Array(key);
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		asBufferSource(bytes),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	return crypto.subtle.sign("HMAC", cryptoKey, asBufferSource(new TextEncoder().encode(message)));
}

async function deriveSigningKey(secretAccessKey: string, dateStamp: string): Promise<ArrayBuffer> {
	const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${secretAccessKey}`), dateStamp);
	const kRegion = await hmacSha256(kDate, "auto");
	const kService = await hmacSha256(kRegion, "s3");
	return hmacSha256(kService, "aws4_request");
}

function hex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

function hasListedObjects(xml: string): boolean {
	const count = extractXml(xml, "KeyCount").trim();
	if (!/<ListBucketResult\b[^>]*>[\s\S]*<\/ListBucketResult>\s*$/.test(xml) || (count && !/^\d+$/.test(count))) {
		throw new Error("R2 returned an invalid bucket listing.");
	}
	return Number(count) > 0 || /<Contents\b/.test(xml) || extractXml(xml, "IsTruncated").trim().toLowerCase() === "true";
}

function parseListObjects(xml: string): R2ListResult {
	hasListedObjects(xml); // Validate the ListBucketResult envelope before trusting its contents.
	const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((match) => {
		const content = match[1];
		const key = decodeXml(extractXml(content, "Key"));
		const rawSize = extractXml(content, "Size").trim();
		const size = Number(rawSize);
		if (!key || !/^\d+$/.test(rawSize) || !Number.isSafeInteger(size)) throw new Error("R2 returned invalid object metadata.");
		return {
			key,
			etag: normalizeEtag(decodeXml(extractXml(content, "ETag"))),
			size,
			lastModified: decodeXml(extractXml(content, "LastModified")),
		};
	});
	const count = extractXml(xml, "KeyCount").trim();
	if (count && Number(count) !== objects.length) throw new Error("R2 returned an incomplete listing.");
	const isTruncated = extractXml(xml, "IsTruncated").trim().toLowerCase() === "true";
	const nextContinuationToken = decodeXml(extractXml(xml, "NextContinuationToken")) || undefined;
	if (isTruncated && !nextContinuationToken) throw new Error("R2 truncated an object listing without a continuation token.");
	return { objects, isTruncated, nextContinuationToken };
}

function assertSuccess(operation: string, response: R2TransportResponse): void {
	if (response.status >= 200 && response.status < 300) return;
	const { status, text: body } = response;
	const code = decodeXml(extractXml(body, "Code"));
	const message = decodeXml(extractXml(body, "Message"));
	const details = [code, message].filter(Boolean).join(": ");
	throw new R2HttpError(operation, status, `${operation} failed with HTTP ${status}${details ? ` (${details})` : ""}`, code);
}

function extractXml(xml: string, element: string): string {
	const escaped = element.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return xml.match(new RegExp(`<${escaped}>([\\s\\S]*?)<\\/${escaped}>`))?.[1] ?? "";
}

function decodeXml(value: string): string {
	return value
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'");
}

function getHeader(headers: Record<string, string>, requestedName: string): string {
	const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === requestedName.toLowerCase());
	return entry?.[1] ?? "";
}

function normalizeEtag(value: string): string {
	return value.trim().replace(/&quot;/g, '"').replace(/^"(.*)"$/, "$1");
}

function requireEtag(value: string | undefined, operation: R2MissingEtagError["operation"], key: string): string {
	const etag = normalizeEtag(value ?? "");
	// R2 supplies one strong, opaque token. Never accept a wildcard or a
	// list that could let another object's version satisfy If-Match.
	if (!/^[!-~]+$/.test(etag) || etag === "*" || etag.startsWith("W/") || /[",]/.test(etag)) {
		throw new R2MissingEtagError(operation, key);
	}
	return etag;
}
