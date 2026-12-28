export interface ParsedR2Endpoint {
	endpoint: string;
	bucket?: string;
}

const R2_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/i;

export function isR2BucketName(value: string): boolean {
	return typeof value === "string" && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value);
}

/**
 * Normalizes an R2 S3 endpoint. Cloudflare sometimes presents the bucket URL
 * with the bucket name appended; Isomite stores endpoint and bucket
 * separately because SigV4 path-style requests need both values.
 */
export function parseR2Endpoint(value: string): ParsedR2Endpoint | null {
	// Match the pasted address before URL normalization can discard path
	// segments, credentials or an empty query. Only sign Cloudflare R2 URLs.
	if (typeof value !== "string") return null;
	const match = /^https:\/\/([^/]+)(?:\/([^/]+))?\/?$/i.exec(value.trim());
	if (!match || !R2_HOST.test(match[1])) return null;

	let bucket: string | undefined;
	if (match[2]) {
		try {
			bucket = decodeURIComponent(match[2]);
		} catch {
			return null;
		}
		if (!isR2BucketName(bucket)) return null;
	}
	return { endpoint: `https://${match[1].toLowerCase()}`, bucket };
}
