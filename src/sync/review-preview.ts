import { diffIndices } from "node-diff3";
import type { SyncPlanEntry } from "./types";

export interface ReviewOptions {
	readLocal?: (path: string) => Promise<Uint8Array>;
	readRemote?: (hash: string) => Promise<Uint8Array>;
	signal?: AbortSignal;
}

const MAX_BYTES = 1024 * 1024;
const MAX_CHARACTERS = 40_000;

interface Preview {
	label: string;
	text?: string;
	error?: string;
}

async function readText(label: string, size: number, read: () => Promise<Uint8Array>): Promise<Preview> {
	if (size > MAX_BYTES) return { label, error: "Text previews are limited to 1 MiB per version." };
	let data: Uint8Array;
	try {
		data = await read();
	} catch {
		return { label, error: "Could not read this version. Try again or cancel and rescan." };
	}
	if (data.byteLength !== size) return { label, error: "The size changed. Cancel and rescan before syncing." };
	if (!data.includes(0)) {
		try {
			return { label, text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
		} catch {
			// Keep binary attachments out of the text display.
		}
	}
	return { label, error: "This version is not UTF-8 text." };
}

/** Repeated lines can make a full diff expensive. Fall back to the first differing line. */
export function textChanges(before: string, after: string): string {
	if (before === after) return "No text differences.";
	const left = before.split("\n");
	const right = after.split("\n");
	if (left.length > 1000 || right.length > 1000) {
		let i = 0;
		while (left[i] === right[i]) i++;
		return `First difference at line ${i + 1}\n- ${left[i] ?? "(end of file)"}\n+ ${right[i] ?? "(end of file)"}`;
	}
	return diffIndices(left, right).map(({ buffer1, buffer2, buffer1Content, buffer2Content }) => [
		`@@ -${buffer1[0] + 1},${buffer1[1]} +${buffer2[0] + 1},${buffer2[1]} @@`,
		...buffer1Content.map((line) => `- ${line}`),
		...buffer2Content.map((line) => `+ ${line}`),
	].join("\n")).join("\n");
}

/** Called only on explicit preview. Compare the current destination to its proposed replacement. */
export async function textPreviews(entry: SyncPlanEntry, options: ReviewOptions): Promise<Preview[]> {
	const { readLocal, readRemote, signal } = options;
	if (signal?.aborted) return [];
	const { path, local, remote, resolvedContent } = entry;
	const [device, r2, merged] = await Promise.all([
		local && readLocal && readText("This device", local.size, () => readLocal(path)),
		remote && readRemote && readText("R2", remote.size, () => readRemote(remote.contentHash)),
		resolvedContent && readText("Merged", resolvedContent.byteLength, () => Promise.resolve(resolvedContent)),
	]);
	if (signal?.aborted) return [];
	const results: Preview[] = [];
	function compare(left?: Preview, right?: Preview) {
		if (left?.text === undefined || right?.text === undefined) return;
		results.push({ label: `Differences: ${left.label} (-), ${right.label} (+)`, text: textChanges(left.text, right.text) });
	}
	if (merged) {
		compare(device, merged);
		compare(r2, merged);
	} else if (entry.action === "upload") compare(r2, device);
	else compare(device, r2);
	for (const version of [merged, device, r2]) if (version) results.push(version);
	for (const result of results) {
		if (result.text && result.text.length > MAX_CHARACTERS) {
			result.text = `${result.text.slice(0, MAX_CHARACTERS)}\n[Preview truncated]`;
		}
	}
	return results;
}
