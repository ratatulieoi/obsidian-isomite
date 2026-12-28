import { throwIfCancelled } from "./progress";
import { RevisionStore } from "./revision-store";
import { cachedDownloads, transferAll } from "./transfers";
import { mergeText } from "./text-merge";
import { SyncPlan } from "./types";
import { SyncVaultAdapter } from "./vault-adapter";

/**
 * Resolves conservative text merges before review. The caller can display the
 * resulting bytes as a diff. Unsafe/malformed/binary content becomes keep-both.
 */
export async function resolvePlanMerges(
	plan: SyncPlan,
	vault: SyncVaultAdapter,
	store: RevisionStore,
	readBase: (path: string, contentHash: string) => Promise<Uint8Array | undefined>,
	signal?: AbortSignal
): Promise<SyncPlan> {
	const entries = [];
	const download = cachedDownloads((hash) => store.getBlob(hash));
	let bytesRemaining = 8 * 1024 * 1024;
	for (const entry of plan.entries) {
		throwIfCancelled(signal);
		if (entry.action !== "mergeText" || !entry.base || !entry.local || !entry.remote) {
			entries.push(entry);
			continue;
		}
		// Line-based merging is not suitable for unbounded attachments.
		if (!bytesRemaining || Math.max(entry.base.size, entry.local.size, entry.remote.size) > 1024 * 1024) {
			entries.push({ ...entry, action: "keepBoth" as const });
			continue;
		}
		const { path, base, remote } = entry;
		const [baseBytes, localBytes, remoteBytes] = await transferAll([
			() => readBase(path, base.contentHash),
			() => vault.readFile(path),
			() => download(remote.contentHash),
		], (read) => read(), signal);
		try {
			if (!baseBytes || !localBytes || !remoteBytes || [baseBytes, localBytes, remoteBytes].some((body) => body.includes(0))) {
				entries.push({ ...entry, action: "keepBoth" as const });
				continue;
			}
			const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
			const result = mergeText(decode(baseBytes), decode(localBytes), decode(remoteBytes));
			if (result.status === "merged") {
				const resolvedContent = new TextEncoder().encode(result.text);
				if (resolvedContent.byteLength <= bytesRemaining) {
					bytesRemaining -= resolvedContent.byteLength;
					entries.push({ ...entry, resolvedContent });
					continue;
				}
			}
			entries.push({ ...entry, action: "keepBoth" as const });
		} catch {
			entries.push({ ...entry, action: "keepBoth" as const });
		}
	}
	return { ...plan, entries };
}
