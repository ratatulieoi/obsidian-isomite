import type { R2Transport } from "../src/r2/r2-client";

interface StoredObject {
	body: Uint8Array;
	etag: string;
}

export function memoryTransport(): {
	objects: Map<string, StoredObject>;
	requests: Array<{ url: string; init: Parameters<R2Transport>[1] }>;
	transport: R2Transport;
} {
	const objects = new Map<string, StoredObject>();
	const requests: Array<{ url: string; init: Parameters<R2Transport>[1] }> = [];
	let etagSequence = 0;
	const transport: R2Transport = async (url, init) => {
		requests.push({ url, init });
		const key = decodeURIComponent(new URL(url).pathname.replace(/^\/vault\/?/, ""));
		const existing = objects.get(key);
		if (init.method === "GET") {
			if (new URL(url).searchParams.has("list-type")) {
				const count = Number(new URL(url).searchParams.get("max-keys")) || objects.size;
				const entries = [...objects].slice(0, count).map(([name, item]) =>
					`<Contents><Key>${name}</Key><Size>${item.body.length}</Size><ETag>${item.etag}</ETag></Contents>`
				);
				const xml = `<ListBucketResult><KeyCount>${entries.length}</KeyCount>${entries.join("")}</ListBucketResult>`;
				return response(200, new TextEncoder().encode(xml));
			}
			if (!existing) return response(404);
			return response(200, existing.body, { etag: `"${existing.etag}"` });
		}
		if (init.method === "PUT") {
			if (init.headers["if-none-match"] === "*" && existing) return response(412);
			if (init.headers["if-match"] && init.headers["if-match"] !== existing?.etag) return response(412);
			const stored = { body: init.body ?? new Uint8Array(), etag: `etag-${++etagSequence}` };
			objects.set(key, stored);
			return response(200, new Uint8Array(), { etag: `"${stored.etag}"` });
		}
		return response(405);
	};
	return { objects, requests, transport };
}

function response(status: number, body: Uint8Array = new Uint8Array(), headers: Record<string, string> = {}) {
	return { status, body, headers, text: new TextDecoder().decode(body) };
}
