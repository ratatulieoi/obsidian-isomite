import { requestUrl } from "obsidian";
import type { R2Transport } from "./r2-client";

/**
 * Obsidian's requestUrl API works on desktop and mobile and is not blocked by
 * browser CORS rules, unlike renderer-level fetch requests to private R2
 * endpoints.
 */
export const obsidianR2Transport: R2Transport = async (url, init) => {
	const response = await requestUrl({
		url,
		method: init.method,
		headers: init.headers,
		body: init.body ? toArrayBuffer(init.body) : undefined,
		throw: false,
	});

	return {
		status: response.status,
		headers: response.headers,
		body: new Uint8Array(response.arrayBuffer),
		// Only listings and errors need text. Never decode encrypted blobs.
		get text() { return response.text; },
	};
};

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes.buffer;
	}
	return new Uint8Array(bytes).buffer;
}
