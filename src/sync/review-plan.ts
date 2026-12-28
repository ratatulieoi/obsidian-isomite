import type { DeleteVsEditDecision } from "./executor";
import type { SyncPlan, SyncPlanEntry } from "./types";

export type Choice = DeleteVsEditDecision["winner"];
export interface ReviewRow {
	path: string;
	entry?: SyncPlanEntry;
	scope?: SyncPlanEntry["scopeChange"];
}

/** Excluded paths may have no planner entry. Never invent a file operation for them. */
export function reviewRows(plan: SyncPlan): ReviewRow[] {
	const scope = new Map<string, ReviewRow["scope"]>();
	for (const path of plan.ruleChanges?.includedPaths ?? []) scope.set(path, "included");
	for (const path of plan.ruleChanges?.excludedPaths ?? []) scope.set(path, "excluded");
	const rows: ReviewRow[] = [];
	for (const entry of plan.entries) {
		const change = entry.scopeChange ?? scope.get(entry.path);
		if (entry.action !== "noop" || change) rows.push({ path: entry.path, entry, scope: change });
		scope.delete(entry.path);
	}
	for (const [path, change] of scope) rows.push({ path, scope: change });
	return rows.sort((a, b) => priority(a) - priority(b));
}

function priority({ entry, scope }: ReviewRow): number {
	if (entry?.action === "chooseDeleteOrEdit") return 0;
	if (entry?.action === "deleteLocal" || entry?.action === "deleteRemote") return 1;
	if (entry?.local && entry.remote && entry.action !== "noop") return 2;
	return scope ? 3 : 4;
}

export function rowLabel({ entry, scope }: ReviewRow, choice?: Choice): string {
	if (scope === "excluded") return "Newly excluded, no deletion";
	const prefix = scope === "included" ? "Newly included · " : "";
	if (!entry || entry.action === "noop") return prefix + "No file change";
	switch (entry.action) {
		case "upload": return prefix + (entry.remote ? "Replace the R2 file with this device's version" : "Upload to R2");
		case "download": return prefix + (entry.local ? "Replace this device's file with the R2 version" : "Download from R2");
		case "deleteLocal": return "Deleted in R2 · Move to this device's trash";
		case "deleteRemote": return "Deleted on this device · Remove from R2";
		case "mergeText": return prefix + "Merge edits and replace both versions";
		case "keepBoth": return prefix + "Keep both versions";
		case "chooseDeleteOrEdit": {
			const sides = entry.decision?.deletedOn === "local"
				? "Deleted on this device, edited in R2"
				: "Deleted in R2, edited on this device";
			const outcome = choice === "delete" ? "Delete" : choice === "edit" ? "Keep edit" : "Choice required";
			return `${prefix}${outcome} · ${sides}`;
		}
	}
}

type Tone = "warning" | "deletion" | "upload" | "download" | "scope";

function chosenAction(entry: SyncPlanEntry, choice?: Choice) {
	if (entry.action !== "chooseDeleteOrEdit" || !choice) return entry.action;
	if (choice === "delete") return entry.local ? "deleteLocal" : "deleteRemote";
	return entry.local ? "upload" : "download";
}

export function rowTone({ entry }: ReviewRow, choice?: Choice): Tone {
	if (!entry || entry.action === "noop") return "scope";
	const action = chosenAction(entry, choice);
	if (action === "deleteLocal" || action === "deleteRemote") return "deletion";
	if (action === "upload" && !entry.remote) return "upload";
	if (action === "download" && !entry.local) return "download";
	return "warning";
}

export function pathCount(start: number, end: number, total: number): string {
	if (!total) return "No matching paths.";
	if (!start && end === total) return total === 1 ? "1 path" : `${total} paths`;
	return `Paths ${start + 1} to ${end} of ${total}`;
}

export function bytes(size: number): string {
	if (size < 1024) return `${size.toLocaleString()} ${size === 1 ? "byte" : "bytes"}`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let index = 0;
	size /= 1024;
	while (size >= 1024 && index < units.length - 1) {
		size /= 1024;
		index++;
	}
	return `${size.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[index]}`;
}

/** Count planned file writes, not network requests. R2 may reuse identical content. */
export function reviewCounts(rows: ReviewRow[], decisions: ReadonlyMap<string, Choice>) {
	let choices = 0, replacements = 0, trash = 0, remove = 0, copies = 0, merges = 0;
	let included = 0, excluded = 0, uploads = 0, downloads = 0, upBytes = 0, downBytes = 0;
	for (const { entry, scope } of rows) {
		if (scope === "included") included++;
		if (scope === "excluded") excluded++;
		if (!entry || entry.action === "noop") continue;
		const { local, remote } = entry;
		const action = chosenAction(entry, decisions.get(entry.path));
		if (action === "chooseDeleteOrEdit") {
			choices++;
			continue;
		}
		if (action === "deleteLocal") trash++;
		if (action === "deleteRemote") remove++;
		if ((action === "upload" && remote) || (action === "download" && local)) replacements++;
		if (action === "upload" || action === "keepBoth") {
			uploads++;
			upBytes += local?.size ?? 0;
		}
		if (action === "download" || action === "keepBoth") {
			downloads++;
			downBytes += remote?.size ?? 0;
		}
		if (action === "keepBoth") {
			copies++;
			// The local conflict copy is restored from its staged R2 content.
			downloads++;
			downBytes += local?.size ?? 0;
		}
		if (action === "mergeText") {
			merges++;
			uploads++;
			downloads++;
			upBytes += entry.resolvedContent?.byteLength ?? 0;
			downBytes += entry.resolvedContent?.byteLength ?? 0;
		}
	}
	const counts: { text: string; tone: Tone }[] = [];
	function add(label: string, count: number, tone: Tone, size?: number) {
		if (count) counts.push({ text: `${label}: ${count}${size === undefined ? "" : ` (${bytes(size)})`}`, tone });
	}
	add("Choices left", choices, "warning");
	add("Replacements", replacements, "warning");
	add("Move to local trash", trash, "deletion");
	add("Remove from R2", remove, "deletion");
	add("Conflict copies", copies, "warning");
	add("Merges", merges, "warning");
	add("Newly included", included, "scope");
	add("Newly excluded", excluded, "scope");
	add("Uploads to R2", uploads, "upload", upBytes);
	add("Downloads to this device", downloads, "download", downBytes);
	return counts;
}
