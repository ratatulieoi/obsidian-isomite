import { throwIfCancelled } from "./progress";

const WINDOW_BYTES = 8 * 1024 * 1024;

/** Keep a bounded window of files in memory. Oversized files run alone. */
export function* transferWindows<T>(items: readonly T[], size: (item: T) => number, start = 0) {
	for (let i = start; i < items.length;) {
		const first = i;
		let bytes = 0;
		while (i < items.length && i - first < 4) {
			const length = size(items[i]);
			if (i !== first && bytes + length > WINDOW_BYTES) break;
			bytes += length;
			i++;
		}
		yield items.slice(first, i);
	}
}

/** Drain the whole window on failure; no orphan requests after a sync finishes. */
export async function transferAll<T, R>(items: T[], task: (item: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
	throwIfCancelled(signal);
	const results = await Promise.allSettled(items.map(task));
	throwIfCancelled(signal);
	return results.map((result) => {
		if (result.status === "rejected") throw result.reason;
		return result.value;
	});
}

/** Scope this cache to a single transaction. Don't keep large attachments alive. */
export function cachedDownloads(read: (hash: string) => Promise<Uint8Array>) {
	const cache = new Map<string, Uint8Array>();
	const pending = new Map<string, Promise<Uint8Array>>();
	let bytes = 0;
	return async (hash: string): Promise<Uint8Array> => {
		const hit = cache.get(hash);
		if (hit) return hit;
		const request = pending.get(hash);
		if (request) return request;
		const promise = read(hash);
		pending.set(hash, promise);
		try {
			const data = await promise;
			if (data.length <= WINDOW_BYTES) {
				while (cache.size >= 128 || bytes + data.length > WINDOW_BYTES) {
					const key = cache.keys().next().value;
					if (!key) break;
					bytes -= cache.get(key)!.length;
					cache.delete(key);
				}
				cache.set(hash, data);
				bytes += data.length;
			}
			return data;
		} finally {
			pending.delete(hash);
		}
	};
}
