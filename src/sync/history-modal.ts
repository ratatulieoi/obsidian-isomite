import { App, Modal } from "obsidian";
import { userErrorMessage } from "../util/error";
import { SetupError } from "../util/failures";
import {
	estimateStorage, HISTORY_PAGE_SIZE, HISTORY_PREVIEW_BYTES, type HistoryFile, isDirectChange,
	previewHistoryFile, readHistoryFile, RevisionHistory,
} from "./history";
import { restoredFilename } from "./path-guards";
import { HISTORY_MIN_REVISIONS, HISTORY_RETENTION_DAYS } from "./retention";
import { bytes, pathCount } from "./review-plan";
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
	private detailPanel!: HTMLElement;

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
		const dialog = this.contentEl.createDiv({ cls: "isomite-dialog" });
		this.status = dialog.createEl("p", { cls: "isomite-status", attr: { role: "status", tabindex: -1 } });
		this.controls = dialog.createEl("fieldset", { attr: { "aria-label": "Sync history" } });
		this.detailPanel = this.controls.createDiv();
		this.detailPanel.hidden = true;
		const index = this.controls.createDiv();
		const form = index.createEl("form", { cls: "isomite-toolbar" });
		const search = form.createEl("input", {
			type: "search", placeholder: "Revision, date, device or file", attr: { "aria-label": "Search history" },
		});
		form.createEl("button", { type: "submit", text: "Search index" });
		const deep = button(form, "Search files and devices", () => show(search.value, 0, true));
		deep.disabled = true;
		search.addEventListener("input", () => { deep.disabled = !search.value.trim(); });
		form.createEl("p", {
			cls: "isomite-meta",
			text: `Index: revision, date (YYYY-MM-DD) or device. File search reads lists from R2, not file contents (${HISTORY_PAGE_SIZE} revisions per page).`,
		});
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			show(search.value, 0, false);
		});
		const list = index.createDiv({ cls: "isomite-sync-history" });
		this.storage(index);
		const show = (query: string, page: number, scan: boolean, focus = true) => {
			void this.run("Loading history…", async (signal) => {
				const { hits, pages } = await this.history.page(query, page, scan, signal);
				if (signal.aborted) return;
				list.empty();
				const scope = scan ? "Files and devices" : "Index";
				const label = query.trim() ? `${scope} results for "${query.trim()}"` : "Recent revisions";
				const heading = list.createEl("p", { cls: "isomite-meta", text: label, attr: { tabindex: -1 } });
				if (pages > 1) heading.createSpan({ text: ` · Page ${page + 1} of ${pages}` });
				if (!hits.length) list.createEl("p", { text: scan ? "No matches on this page." : "No matching revisions." });
				for (const { entry, match, count } of hits) {
					const item = list.createDiv({ cls: "isomite-sync-history-item" });
					const info = item.createDiv();
					const title = info.createEl("h3", { text: `Revision ${entry.generation}` });
					const device = entry.deviceName ?? entry.deviceId;
					if (device) title.createSpan({ cls: "isomite-meta", text: ` · ${device}` });
					info.createEl("p", { cls: "isomite-meta", text: revisionDate(entry) });
					renderChanges(info, entry.changes);
					if (match) {
						info.createEl("code", { text: match });
						if (count && count > 1) info.createSpan({ cls: "isomite-meta", text: ` and ${count - 1} more` });
					}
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
		this.status.removeAttribute("data-tone");
		this.status.setText(message);
		try {
			await action(signal);
			if (!signal.aborted) this.status.setText("");
		} catch (error) {
			if (!signal.aborted) {
				this.status.setAttr("data-tone", "error");
				this.status.setText(userErrorMessage("history", error));
				this.status.focus();
			}
		} finally {
			this.controls.disabled = false;
		}
	}

	private storage(index: HTMLElement): void {
		const panel = index.createEl("details", { cls: "isomite-storage" });
		const count = this.head.history.length;
		panel.createEl("summary", { text: `Retention and storage · ${count === 1 ? "1 revision" : `${count} revisions`}` });
		panel.createEl("p", { text: `History keeps the latest ${HISTORY_MIN_REVISIONS} revisions and all revisions from the past ${HISTORY_RETENTION_DAYS} days. Older data can stay in R2.` });
		panel.createEl("p", { text: "Don't delete older R2 objects. Other devices or interrupted syncs may still need them." });
		button(panel, "Estimate bucket storage", () => {
			void this.run("Listing bucket objects…", async (signal) => {
				result.empty();
				const { total, revisions, blobs, other } = await estimateStorage(this.store, signal);
				if (signal.aborted) return;
				const facts = result.createEl("dl", { cls: "isomite-facts" });
				for (const [label, group] of [["Total", total], ["Revisions", revisions], ["File contents", blobs], ["Other", other]] as const) {
					facts.createEl("dt", { text: label });
					facts.createEl("dd", { text: `${bytes(group.bytes)} · ${group.objects === 1 ? "1 object" : `${group.objects} objects`}` });
				}
				result.createEl("p", { cls: "isomite-meta", text: "Includes objects outside the history index." });
			});
		});
		const result = panel.createDiv({ attr: { role: "status" } });
	}

	private details(index: HTMLElement, open: HTMLButtonElement, entry: RemoteHeadHistoryEntry, query: string): void {
		const panel = this.detailPanel;
		index.hidden = true;
		panel.hidden = false;
		button(panel, "Back to history", () => {
			panel.empty();
			panel.hidden = true;
			index.hidden = false;
			this.status.setText("");
			open.focus();
		});
		const form = panel.createEl("form", { cls: "isomite-toolbar" });
		form.hidden = this.head.history.length < 2;
		const number = form.createEl("label", { text: `Compare revision ${entry.generation} with` }).createEl("input", {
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
				const facts = result.createEl("dl", { cls: "isomite-facts" });
				if (before) {
					facts.createEl("dt", { text: "Before" });
					facts.createEl("dd", { text: revisionLabel(before) });
				}
				facts.createEl("dt", { text: before ? "After" : "Selected" });
				facts.createEl("dd", { text: revisionLabel(after) });
				if (!isDirectChange(after, before)) {
					result.createEl("p", { cls: "isomite-note", text: before
						? "These revisions aren't consecutive. Only the net changes are shown, not who made them."
						: "The previous revision isn't in history. You can still preview and restore these files." });
				}
				this.files(result, files, before, after, query);
			});
		};
		compare();
	}

	private files(panel: HTMLElement, files: HistoryFile[], before: RemoteRevision | undefined, after: RemoteRevision, query: string): void {
		const toolbar = panel.createDiv({ cls: "isomite-toolbar" });
		const search = toolbar.createEl("input", {
			type: "search", placeholder: "Search files and folders", value: query, attr: { "aria-label": "Search paths" },
		});
		const label = toolbar.createEl("label");
		const changed = label.createEl("input", { type: "checkbox" });
		label.createSpan({ text: "Changes only" });
		label.hidden = !before;
		changed.checked = !!before && !query && files.some((file) => file.change !== "Unchanged");
		const status = toolbar.createSpan({ cls: "isomite-meta", attr: { role: "status", tabindex: -1 } });
		const list = panel.createDiv({ cls: "isomite-files" });
		const render = (page: number) => {
			const term = search.value.trim().normalize("NFC").toLowerCase();
			const matches = files.filter((file) => (!changed.checked || file.change !== "Unchanged") && file.path.toLowerCase().includes(term));
			const start = page * FILE_PAGE_SIZE;
			const end = Math.min(start + FILE_PAGE_SIZE, matches.length);
			status.setText(pathCount(start, end, matches.length));
			list.empty();
			for (const file of matches.slice(start, end)) {
				const item = list.createEl("details");
				const heading = item.createEl("summary").createSpan({ cls: "isomite-file-heading" });
				heading.createEl("code", { text: file.path });
				heading.createSpan({ text: `${file.change}${file.by ? ` by ${file.by}` : ""}`, attr: { "data-tone": file.change.toLowerCase() } });
				const body = item.createDiv({ cls: "isomite-file-body" });
				if (before && file.before && file.change !== "Unchanged") this.version(body, file.before, before);
				if (file.after) this.version(body, file.after, after);
				if (file.change === "Updated" && file.before && file.after) this.preview(body, file.after, file.before);
			}
			pager(list, page, Math.ceil(matches.length / FILE_PAGE_SIZE), (next) => { render(next); status.focus(); });
		};
		search.addEventListener("input", () => render(0));
		changed.addEventListener("change", () => render(0));
		render(0);
		status.focus();
	}

	private version(item: HTMLElement, file: RemoteRevisionFile, revision: RemoteRevision): void {
		const row = item.createDiv({ cls: "isomite-version", attr: { role: "group", "aria-label": `Revision ${revision.generation} of ${file.path}` } });
		row.createEl("p", { text: `Revision ${revision.generation} · ${bytes(file.size)}` });
		this.preview(row, file);
		const restore = button(row, "Restore as a copy", () => {
			confirm.empty();
			restore.disabled = true;
			const name = restoredFilename(file.path);
			confirm.createEl("strong", { text: `Copy ${file.path} from revision ${revision.generation} to the Restored folder?` });
			confirm.createEl("p", { text: `The copy gets a unique name based on ${name}. The original and R2 stay unchanged. The copy may upload on your next sync.` });
			const actions = confirm.createDiv({ cls: "modal-button-container" });
			const cancel = button(actions, "Cancel", () => {
				confirm.empty();
				restore.disabled = false;
				restore.focus();
			});
			button(actions, "Confirm restore", () => this.restoreCopy(confirm, file, restore), "mod-cta");
			cancel.focus();
		});
		restore.setAttr("aria-label", `Restore ${file.path} from revision ${revision.generation} as a copy`);
		const confirm = row.createDiv({ cls: "isomite-restore" });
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
			confirm.createEl("p", { text: `Restored to ${path}`, attr: { role: "status", tabindex: -1, "data-tone": "added" } }).focus();
		});
	}

	private preview(panel: HTMLElement, file: RemoteRevisionFile, older?: RemoteRevisionFile): void {
		if (file.size > HISTORY_PREVIEW_BYTES || (older && older.size > HISTORY_PREVIEW_BYTES)) {
			if (!older) panel.createEl("p", { cls: "isomite-meta", text: "Text previews are limited to 1 MiB." });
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
		const output = panel.createDiv({ cls: "isomite-preview", attr: { role: "status" } });
	}
}

function button(container: HTMLElement, text: string, click: () => void, cls?: string) {
	const control = container.createEl("button", { type: "button", text, cls });
	control.addEventListener("click", click);
	return control;
}

function pager(container: HTMLElement, page: number, pages: number, show: (page: number) => void) {
	if (pages <= 1) return;
	const controls = container.createDiv({ cls: "isomite-pager" });
	button(controls, "Previous page", () => show(page - 1)).disabled = page === 0;
	button(controls, "Next page", () => show(page + 1)).disabled = page + 1 >= pages;
}

function revisionDate(entry: RemoteHeadHistoryEntry): string {
	// Older heads use the Unix epoch when the revision date is missing.
	return Date.parse(entry.createdAt) ? new Date(entry.createdAt).toLocaleString() : "Date unavailable";
}

function revisionLabel(entry: RemoteRevision): string {
	const device = entry.deviceName ?? entry.deviceId;
	const files = entry.files.length === 1 ? "1 file" : `${entry.files.length} files`;
	return `Revision ${entry.generation} · ${revisionDate(entry)} · ${device} · ${files}`;
}

function renderChanges(container: HTMLElement, changes?: RevisionChangeSummary): void {
	if (!changes) return;
	const counts = container.createDiv({ cls: "isomite-activity" });
	for (const label of ["added", "updated", "deleted", "conflicts"] as const) {
		const count = changes[label];
		if (!count) continue;
		const name = label === "conflicts" && count === 1 ? "conflict" : label;
		counts.createSpan({ text: `${count} ${name}`, attr: { "data-tone": label } });
	}
	if (!counts.hasChildNodes()) counts.setText("No file changes");
}
