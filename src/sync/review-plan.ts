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

export function bytes(size: number): string {
	return `${size.toLocaleString()} ${size === 1 ? "byte" : "bytes"}`;
}

/** Count planned file writes, not network requests. R2 may reuse identical content. */
export function reviewSummary(rows: ReviewRow[], decisions: ReadonlyMap<string, Choice>): string {
	let choices = 0, replacements = 0, trash = 0, remove = 0, copies = 0, merges = 0;
	let included = 0, excluded = 0, uploads = 0, downloads = 0, upBytes = 0, downBytes = 0;
	for (const { entry, scope } of rows) {
		if (scope === "included") included++;
		if (scope === "excluded") excluded++;
		if (!entry || entry.action === "noop") continue;
		const { local, remote } = entry;
		let action = entry.action;
		if (action === "chooseDeleteOrEdit") {
			const choice = decisions.get(entry.path);
			if (!choice) {
				choices++;
				continue;
			}
			action = choice === "delete" ? (local ? "deleteLocal" : "deleteRemote") : (local ? "upload" : "download");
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
	const risks = [
		["Choices left", choices], ["Replacements", replacements], ["Move to local trash", trash],
		["Remove from R2", remove], ["Conflict copies", copies], ["Merges", merges],
		["Newly included", included], ["Newly excluded", excluded],
	].filter(([, count]) => count).map(([label, count]) => `${label}: ${count}`);
	if (uploads) risks.push(`Uploads to R2: ${uploads} (${bytes(upBytes)})`);
	if (downloads) risks.push(`Downloads to this device: ${downloads} (${bytes(downBytes)})`);
	return risks.join(" · ") || "No file changes.";
}
