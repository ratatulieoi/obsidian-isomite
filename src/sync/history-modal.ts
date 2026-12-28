import { App, Modal } from "obsidian";
import { userErrorMessage } from "../util/error";
import { SetupError } from "../util/failures";
import {
	estimateStorage, HISTORY_PAGE_SIZE, HISTORY_PREVIEW_BYTES, type HistoryFile, isDirectChange,
	previewHistoryFile, readHistoryFile, RevisionHistory,
} from "./history";
import { restoredFilename } from "./path-guards";
import { HISTORY_MIN_REVISIONS, HISTORY_RETENTION_DAYS } from "./retention";
import { bytes } from "./review-plan";
import { textChanges } from "./review-preview";
import type { RevisionStore } from "./revision-store";
import type { RemoteHead, RemoteHeadHistoryEntry, RemoteRevision, RemoteRevisionFile, RevisionChangeSummary } from "./types";

interface HistoryOptions {
	restore: (file: RemoteRevisionFile, bytes: Uint8Array) => Promise<string>;
	canRestore: () => boolean;
}

const FILE_PAGE_SIZE = 20;

export class SyncHistoryModal extends Modal {
	private readonly history: RevisionHistory;
	private readonly controller = new AbortController();
	private controls!: HTMLFieldSetElement;
	private status!: HTMLElement;

	constructor(
		app: App,
		private readonly head: RemoteHead,
		private readonly store: Pick<RevisionStore, "readRevision" | "getBlob" | "listPages">,
		private readonly options: HistoryOptions,
	) {
		super(app);
		this.history = new RevisionHistory(head, store);
	}

	onOpen(): void {
		this.titleEl.setText("Sync history");
		this.status = this.contentEl.createEl("p", { attr: { role: "status", tabindex: -1 } });
		this.controls = this.contentEl.createEl("fieldset");
		const index = this.controls.createDiv();
		this.storage(index);
		const form = index.createEl("form");
		const search = form.createEl("label", { text: "Search history " }).createEl("input", {
			type: "search", placeholder: "Revision, YYYY-MM-DD or device",
		});
		form.createEl("button", { type: "submit", text: "Search index" });
		const deep = button(form, "Search files and devices", () => show(search.value, 0, true));
		deep.disabled = true;
		search.addEventListener("input", () => { deep.disabled = !search.value.trim(); });
		form.createEl("p", { text: `File and device search checks up to ${HISTORY_PAGE_SIZE} revisions per page, including older syncs without summaries. It downloads file lists, not file contents.` });
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			show(search.value, 0, false);
		});
		const list = index.createDiv({ cls: "isomite-sync-history" });
		const show = (query: string, page: number, scan: boolean, focus = true) => {
			void this.run("Loading history…", async (signal) => {
				const { hits, pages } = await this.history.page(query, page, scan, signal);
				if (signal.aborted) return;
				list.empty();
				const scope = scan ? "Files and devices" : "Index";
				const label = query.trim() ? `${scope} results for "${query.trim()}"` : "Recent revisions";
				const heading = list.createEl("p", { text: `${label} · Page ${page + 1} of ${pages || 1}`, attr: { tabindex: -1 } });
				if (!hits.length) list.createEl("p", { text: scan ? "No matches on this page." : "No matching revisions." });
				for (const { entry, match, count } of hits) {
					const item = list.createDiv({ cls: "isomite-sync-history-item" });
					item.createEl("h3", { text: revisionLabel(entry) });
					item.createEl("p", { text: formatChanges(entry.changes) });
					if (match) item.createEl("code", { text: `${match}${count && count > 1 ? ` and ${count - 1} more` : ""}` });
					const open = button(item, "View files and changes", () => this.details(index, open, entry, match ? query : ""));
					open.setAttr("aria-label", `View files and changes for revision ${entry.generation}`);
				}
				pager(list, page, pages, (next) => show(query, next, scan));
				if (focus) heading.focus();
			});
		};
		show("", 0, false, false);
	}

	onClose(): void {
		this.controller.abort();
		this.contentEl.empty();
	}

	/** Only one user-initiated read or restore at a time, including on slow connections. */
	private async run(message: string, action: (signal: AbortSignal) => Promise<void>): Promise<void> {
		const { signal } = this.controller;
		if (signal.aborted || this.controls.disabled) return;
		this.controls.disabled = true;
		this.status.setText(message);
		try {
			await action(signal);
			if (!signal.aborted) this.status.setText("");
		} catch (error) {
			if (!signal.aborted) {
				this.status.setText(userErrorMessage("history", error));
				this.status.focus();
			}
		} finally {
			this.controls.disabled = false;
		}
	}

	private storage(index: HTMLElement): void {
		const panel = index.createEl("details");
		panel.createEl("summary", { text: `${this.head.history.length} revisions in history · Retention and storage` });
		panel.createEl("p", { text: `The history index keeps the latest ${HISTORY_MIN_REVISIONS} revisions and all revisions from the last ${HISTORY_RETENTION_DAYS} days. Removing an entry from this index does not delete data from R2.` });
		panel.createEl("p", { text: "To limit future uploads, exclude large files you don't need to sync. Don't delete older R2 objects. Other devices or interrupted syncs may still need them." });
		button(panel, "Estimate bucket storage", () => {
			void this.run("Listing bucket objects…", async (signal) => {
				result.empty();
				const { total, revisions, blobs, other } = await estimateStorage(this.store, signal);
				if (signal.aborted) return;
				result.createEl("p", { text: `R2 stores about ${bytes(total.bytes)} in ${total.objects} objects. This read-only estimate includes objects outside the history index.` });
				result.createEl("p", { text: `Revision objects: ${revisions.objects} (${bytes(revisions.bytes)}) · File contents: ${blobs.objects} (${bytes(blobs.bytes)}) · Other objects: ${other.objects} (${bytes(other.bytes)})` });
			});
		});
		const result = panel.createDiv({ attr: { role: "status" } });
	}

	private details(index: HTMLElement, open: HTMLButtonElement, entry: RemoteHeadHistoryEntry, query: string): void {
		const panel = this.controls.createDiv();
		index.hidden = true;
		button(panel, "Back to history", () => {
			panel.remove();
			index.hidden = false;
			this.status.setText("");
			open.focus();
		});
		panel.createEl("h3", { text: revisionLabel(entry) });
		const form = panel.createEl("form");
		const number = form.createEl("label", { text: "Compare with revision " }).createEl("input", {
			type: "number", placeholder: "Previous revision", attr: { min: 1, max: this.head.generation, step: 1 },
		});
		form.createEl("button", { type: "submit", text: "Compare" });
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			compare();
		});
		const result = panel.createDiv();
		const compare = () => {
			void this.run("Reading revision details…", async (signal) => {
				const other = this.head.history.find((item) => item.generation === number.valueAsNumber);
				if (number.value && (!other || other.generation === entry.generation)) {
					throw new SetupError("Enter a different revision number from this history, or leave it blank to use the previous revision.");
				}
				const { before, after, files } = await this.history.compare(entry, other, signal);
				if (signal.aborted) return;
				result.empty();
				if (before) result.createEl("p", { text: `Before: ${revisionLabel(before)}` });
				result.createEl("p", { text: `${before ? "After: " : ""}${revisionLabel(after)} · ${after.files.length} files` });
				if (!isDirectChange(after, before)) {
					result.createEl("p", { text: before
						? "These revisions are not consecutive. The comparison shows net changes, not who made each edit."
						: "The previous revision is not in this history. You can still preview and restore files from this revision." });
				}
				this.files(result, files, before, after, query);
			});
		};
		compare();
	}

	private files(panel: HTMLElement, files: HistoryFile[], before: RemoteRevision | undefined, after: RemoteRevision, query: string): void {
		const search = panel.createEl("label", { text: "Search paths " }).createEl("input", { type: "search", value: query });
		const label = panel.createEl("label");
		const changed = label.createEl("input", { type: "checkbox" });
		label.createSpan({ text: "Changes only" });
		label.hidden = !before;
		changed.checked = !!before && !query && files.some((file) => file.change !== "Unchanged");
		const status = panel.createEl("p", { attr: { role: "status", tabindex: -1 } });
		const list = panel.createDiv();
		const render = (page: number) => {
			const term = search.value.trim().normalize("NFC").toLowerCase();
			const matches = files.filter((file) => (!changed.checked || file.change !== "Unchanged") && file.path.toLowerCase().includes(term));
			const start = page * FILE_PAGE_SIZE;
			const end = Math.min(start + FILE_PAGE_SIZE, matches.length);
			status.setText(matches.length ? `Paths ${start + 1} to ${end} of ${matches.length}` : "No matching paths.");
			list.empty();
			for (const file of matches.slice(start, end)) {
				const item = list.createEl("details");
				const heading = item.createEl("summary", { text: `${file.change}${file.by ? ` by ${file.by}` : ""} · ` });
				heading.createEl("code", { text: file.path });
				if (before && file.before && file.change !== "Unchanged") this.version(item, file.before, before);
				if (file.after) this.version(item, file.after, after);
				if (file.change === "Updated" && file.before && file.after) this.preview(item, file.after, file.before);
			}
			pager(list, page, Math.ceil(matches.length / FILE_PAGE_SIZE), (next) => { render(next); status.focus(); });
		};
		search.addEventListener("input", () => render(0));
		changed.addEventListener("change", () => render(0));
		render(0);
		status.focus();
	}

	private version(item: HTMLElement, file: RemoteRevisionFile, revision: RemoteRevision): void {
		const row = item.createDiv();
		row.createEl("p", { text: `Revision ${revision.generation} · ${bytes(file.size)}` });
		this.preview(row, file);
		const restore = button(row, "Restore as a copy", () => {
			confirm.empty();
			restore.disabled = true;
			const name = restoredFilename(file.path);
			confirm.createEl("p", {
				text: `Copy ${file.path} from revision ${revision.generation} to the Restored folder? Isomite creates a unique name based on ${name}. The original and R2 stay unchanged. The copy may upload on your next sync.`,
			});
			const cancel = button(confirm, "Cancel", () => {
				confirm.empty();
				restore.disabled = false;
				restore.focus();
			});
			button(confirm, "Confirm restore", () => this.restoreCopy(confirm, file, restore));
			cancel.focus();
		});
		restore.setAttr("aria-label", `Restore ${file.path} from revision ${revision.generation} as a copy`);
		const confirm = row.createDiv();
	}

	private restoreCopy(confirm: HTMLElement, file: RemoteRevisionFile, restore: HTMLButtonElement): void {
		void this.run("Verifying and restoring copy…", async (signal) => {
			const busy = "Finish syncing and reopen history before restoring a copy.";
			if (!this.options.canRestore()) throw new SetupError(busy);
			const data = await readHistoryFile(this.store, file);
			if (signal.aborted) return;
			if (!this.options.canRestore()) throw new SetupError(busy);
			let path: string;
			try {
				path = await this.options.restore(file, data);
			} catch {
				throw new SetupError("Could not verify the restored copy. Check the Restored folder, free space and vault permissions before retrying.");
			}
			if (signal.aborted) return;
			confirm.empty();
			restore.disabled = false;
			confirm.createEl("p", { text: `Restored to ${path}`, attr: { role: "status", tabindex: -1 } }).focus();
		});
	}

	private preview(panel: HTMLElement, file: RemoteRevisionFile, older?: RemoteRevisionFile): void {
		if (file.size > HISTORY_PREVIEW_BYTES || (older && older.size > HISTORY_PREVIEW_BYTES)) {
			if (!older) panel.createEl("p", { text: "Text previews are limited to 1 MiB." });
			return;
		}
		const label = older ? "Compare text" : "Preview text";
		const toggle = button(panel, label, () => {
			if (output.hasChildNodes()) {
				output.empty();
				toggle.setText(label);
				toggle.setAttr("aria-expanded", "false");
				return;
			}
			void this.run("Loading text…", async (signal) => {
				const current = await previewHistoryFile(this.store, file);
				if (signal.aborted) return;
				const previous = older && current !== undefined ? await previewHistoryFile(this.store, older) : undefined;
				if (signal.aborted) return;
				toggle.setText("Hide preview");
				toggle.setAttr("aria-expanded", "true");
				if (current === undefined || (older && previous === undefined)) {
					output.createEl("p", { text: "Preview is only available for UTF-8 text." });
					return;
				}
				const text = previous === undefined ? current : textChanges(previous, current);
				const view = output.createEl("textarea", { attr: { rows: 8, "aria-label": `${label}: ${file.path}` } });
				view.readOnly = true;
				view.value = text.length > 40_000 ? `${text.slice(0, 40_000)}\n[Preview truncated]` : text || "[Empty file]";
			});
		});
		toggle.setAttr("aria-expanded", "false");
		const output = panel.createDiv({ attr: { role: "status" } });
	}
}

function button(container: HTMLElement, text: string, click: () => void) {
	const control = container.createEl("button", { type: "button", text });
	control.addEventListener("click", click);
	return control;
}

function pager(container: HTMLElement, page: number, pages: number, show: (page: number) => void) {
	if (pages <= 1) return;
	const controls = container.createDiv();
	button(controls, "Previous page", () => show(page - 1)).disabled = page === 0;
	button(controls, "Next page", () => show(page + 1)).disabled = page + 1 >= pages;
}

function revisionLabel(entry: RemoteHeadHistoryEntry): string {
	const device = entry.deviceName ?? entry.deviceId;
	const date = Date.parse(entry.createdAt) ? new Date(entry.createdAt).toLocaleString() : "Date unavailable";
	return `Revision ${entry.generation} · ${date}${device ? ` · ${device}` : ""}`;
}

function formatChanges(changes: RevisionChangeSummary | undefined): string {
	if (!changes) return "No summary for this older sync. Open it to see the files.";
	const parts = [
		[changes.added, "added"],
		[changes.updated, "updated"],
		[changes.deleted, "deleted"],
		[changes.conflicts, "conflict"],
	] as const;
	const visible = parts
		.filter(([count]) => count > 0)
		.map(([count, label]) => `${count} ${label}${label === "conflict" && count !== 1 ? "s" : ""}`);
	return visible.length ? visible.join(" · ") : "No file changes";
}
