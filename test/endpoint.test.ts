import { describe, expect, it } from "vitest";
import { parseR2Endpoint } from "../src/r2/endpoint";

describe("parseR2Endpoint", () => {
	it("accepts a bare Cloudflare R2 endpoint", () => {
		expect(parseR2Endpoint("https://abc.r2.cloudflarestorage.com")).toEqual({
			endpoint: "https://abc.r2.cloudflarestorage.com",
			bucket: undefined,
		});
	});

	it("splits an endpoint that includes a bucket", () => {
		expect(parseR2Endpoint("https://abc.r2.cloudflarestorage.com/my-vault/")).toEqual({
			endpoint: "https://abc.r2.cloudflarestorage.com",
			bucket: "my-vault",
		});
	});

	it.each(["eu", "fedramp"])("accepts the %s jurisdiction and normalizes pasted input", (jurisdiction) => {
		const host = `abc.${jurisdiction}.r2.cloudflarestorage.com`;
		expect(parseR2Endpoint(`  HTTPS://${host.toUpperCase()}/my%2Dvault  `)).toEqual({
			endpoint: `https://${host}`,
			bucket: "my-vault",
		});
	});

	it.each([
		"not a URL",
		"http://abc.r2.cloudflarestorage.com",
		"https://example.com",
		"https://abc.r2.cloudflarestorage.com.example.com",
		"https://abc.other.r2.cloudflarestorage.com",
		"https://abc.r2.cloudflarestorage.com:1234",
		"https://user:pass@abc.r2.cloudflarestorage.com",
		"https://abc.r2.cloudflarestorage.com?token=secret",
		"https://abc.r2.cloudflarestorage.com/vault#fragment",
		"https://abc.r2.cloudflarestorage.com/first/../second",
		"https://abc.r2.cloudflarestorage.com/first%2Fsecond",
		"https://abc.r2.cloudflarestorage.com/first/second",
		"https://abc.r2.cloudflarestorage.com/%zz",
		"https://abc.r2.cloudflarestorage.com/Bucket",
		"https://abc.r2.cloudflarestorage.com/-bucket",
		"https://abc.r2.cloudflarestorage.com/ab",
		`https://abc.r2.cloudflarestorage.com/${"a".repeat(64)}`,
	])("rejects %s without throwing", (value) => {
		expect(parseR2Endpoint(value)).toBeNull();
	});
});
