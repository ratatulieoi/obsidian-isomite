import { App, Modal } from "obsidian";
import type { DeleteVsEditDecision } from "./executor";
import { createIgnoreMatcher, exclusionName, SCOPE_GROUPS } from "./ignore";
import { bytes, type Choice, pathCount, reviewCounts, type ReviewRow, reviewRows, rowLabel, rowTone } from "./review-plan";
import { type ReviewOptions, textPreviews } from "./review-preview";
import type { SyncPlan, SyncPlanEntry } from "./types";

export type { ReviewOptions } from "./review-preview";

export interface SyncReviewResult {
	approved: boolean;
	decisions: DeleteVsEditDecision[];
}

const PAGE_SIZE = 25;

export class SyncReviewModal extends Modal {
	private resolveResult?: (result: SyncReviewResult) => void;
	private readonly decisions = new Map<string, Choice>();
	private readonly cancel = () => this.close();

	constructor(app: App, private readonly plan: SyncPlan, private readonly options: ReviewOptions = {}) {
		super(app);
	}

	openAndWait(): Promise<SyncReviewResult> {
		const signal = this.options.signal;
		if (signal?.aborted) return Promise.resolve({ approved: false, decisions: [] });
		return new Promise((resolve) => {
			this.resolveResult = resolve;
			signal?.addEventListener("abort", this.cancel, { once: true });
			this.open();
		});
	}

	onClose(): void {
		this.options.signal?.removeEventListener("abort", this.cancel);
		this.resolveResult?.({ approved: false, decisions: [] });
		this.resolveResult = undefined;
		this.decisions.clear();
		this.contentEl.empty();
	}

	onOpen(): void {
		this.titleEl.setText("Confirm sync changes");
		const dialog = this.contentEl.createDiv({ cls: "isomite-dialog" });
		const rows = reviewRows(this.plan);
		const summary = dialog.createDiv({ cls: "isomite-counts", attr: { role: "status", "aria-atomic": "true" } });
		const updateSummary = () => {
			summary.empty();
			const counts = reviewCounts(rows, this.decisions);
			if (!counts.length) summary.setText("No file changes.");
			for (const { text, tone } of counts) {
				const transfer = tone === "upload" || tone === "download";
				summary.createSpan({
					text, attr: { "data-tone": tone },
					title: transfer ? "Totals count each file before Isomite reuses identical content." : undefined,
				});
			}
		};
		updateSummary();
		this.renderNotices(dialog);
		const matchingRules = this.renderRules(dialog);
		if (!rows.length) return this.renderControls(dialog, () => true);

		const toolbar = dialog.createDiv({ cls: "isomite-toolbar" });
		const search = toolbar.createEl("input", {
			type: "search", placeholder: "Search files and folders", attr: { "aria-label": "Search paths" },
		});
		const status = toolbar.createSpan({ cls: "isomite-meta", attr: { role: "status", tabindex: -1 } });
		const list = dialog.createEl("section", { cls: "isomite-files", attr: { "aria-label": "File changes" } });
		const pager = dialog.createDiv({ cls: "isomite-pager" });
		const previous = pager.createEl("button", { text: "Previous page", type: "button" });
		const next = pager.createEl("button", { text: "Next page", type: "button" });
		let filtered = rows;
		let page = 0;
		const render = (index: number, invalid?: ReviewRow) => {
			page = index;
			list.empty();
			const start = page * PAGE_SIZE;
			const end = Math.min(start + PAGE_SIZE, filtered.length);
			status.setText(pathCount(start, end, filtered.length));
			pager.hidden = filtered.length <= PAGE_SIZE;
			previous.disabled = !page;
			next.disabled = end === filtered.length;
			let focus: HTMLInputElement | undefined;
			for (const row of filtered.slice(start, end)) {
				const details = list.createEl("details");
				const heading = details.createEl("summary").createSpan({ cls: "isomite-file-heading" });
				heading.createEl("code", { text: row.path });
				const action = heading.createSpan();
				const updateLabel = (choice?: Choice) => {
					action.setText(rowLabel(row, choice));
					action.setAttr("data-tone", rowTone(row, choice));
				};
				updateLabel(this.decisions.get(row.path));
				const body = details.createDiv({ cls: "isomite-file-body" });
				if (row.scope) matchingRules(body, row);
				const entry = row.entry;
				if (!entry || entry.action === "noop") continue;
				if (entry.action === "chooseDeleteOrEdit") {
					details.open = !this.decisions.has(row.path);
					const input = this.renderChoice(body, entry, invalid === row, (choice) => {
						updateLabel(choice);
						updateSummary();
					});
					if (row === (invalid ?? rows[0])) focus = input;
				}
				this.renderFile(body, entry);
			}
			return focus;
		};
		search.addEventListener("input", () => {
			const query = search.value.trim().normalize("NFC").toLowerCase();
			filtered = query ? rows.filter(({ path, entry }) =>
				path.toLowerCase().includes(query) || entry?.conflictCopyPath?.toLowerCase().includes(query)) : rows;
			render(0);
		});
		previous.addEventListener("click", () => { render(page - 1); status.focus(); });
		next.addEventListener("click", () => { render(page + 1); status.focus(); });
		render(0)?.focus();
		this.renderControls(dialog, () => {
			const index = rows.findIndex(({ entry }) => entry?.action === "chooseDeleteOrEdit" && !this.decisions.has(entry.path));
			if (index === -1) return true;
			search.value = "";
			filtered = rows;
			render(Math.floor(index / PAGE_SIZE), rows[index])?.focus();
			return false;
		}, rows.length);
	}

	private renderNotices(dialog: HTMLElement): void {
		const { skippedPaths, legacyRecovery, rebuildingSyncState, retryingSetup, mode } = this.plan;
		const note = (text: string) => dialog.createEl("p", { cls: "isomite-note", text });
		if (legacyRecovery) note("An earlier sync stopped. Check this device and R2 again. Cancel to keep the original recovery plan.");
		if (rebuildingSyncState) note("This device's saved sync state didn't match R2. Isomite compared the files without a shared starting copy.");
		if (retryingSetup) note("Setup stopped before the first sync. The bucket holds only encryption metadata. Confirm only to start a new history in this bucket.");
		if (mode === "initialUpload") note("Before uploading, Isomite saves an unencrypted ZIP of the files in scope in .isomite-backups on this device.");
		if (skippedPaths?.length) {
			const skipped = disclosure(dialog, `Skipped nonportable paths: ${skippedPaths.length}`, "Hide skipped paths");
			skipped.createEl("p", { text: "These paths stay unchanged. Rename local files or restore a copy from history with a portable name." });
			skipped.createEl("pre", { text: skippedPaths.join("\n") });
		}
	}

	private renderRules(dialog: HTMLElement) {
		const changes = this.plan.ruleChanges;
		const rules = [
			...(changes?.removed ?? []).map((pattern) => ({ pattern, label: "Removed", scope: "included" })),
			...(changes?.added ?? []).map((pattern) => ({ pattern, label: "Added", scope: "excluded" })),
		].map((rule) => ({
			...rule, name: exclusionName(rule.pattern), matcher: createIgnoreMatcher([rule.pattern], this.app.vault.configDir),
		}));
		if (this.plan.ignoreRulesChanged || changes) {
			const panel = dialog.createDiv({ cls: "isomite-rules" });
			panel.createEl("h3", { text: "Exclusions for all paired devices" });
			if (changes?.concurrent) {
				panel.createEl("p", { cls: "isomite-note", text: "R2 has rules this device has not confirmed. Check the combined exclusions." });
			}
			for (const label of ["Removed", "Added"]) {
				const group = rules.filter((rule) => rule.label === label);
				if (!group.length) continue;
				const item = panel.createDiv({ cls: "isomite-rule-group" });
				item.createEl("strong", { text: `${label}:` });
				const patterns = new Set(group.map((rule) => rule.pattern));
				const names = new Set(group.map(({ name }) => name).filter(Boolean));
				const descriptions = [...names].map((name) => {
					const scope = SCOPE_GROUPS.find((scope) => scope.name === name);
					const partial = scope?.patterns.some((pattern) => !patterns.has(pattern));
					return partial ? `${name} (partial)` : name;
				});
				if (descriptions.length) item.createSpan({ text: descriptions.join(", ") });
				for (const rule of group) if (!rule.name) item.createEl("code", { text: rule.pattern });
			}
			panel.createEl("p", { cls: "isomite-meta", text: "Newly included files can sync. Excluding a file keeps existing copies on this device and in R2." });
			if (rules.some((rule) => rule.name)) {
				const exact = disclosure(panel, "Show exact rules", "Hide exact rules");
				for (const { label, pattern } of rules) {
					exact.createDiv({ text: `${label}: ` }).createEl("code", { text: pattern });
				}
			}
		}
		return (container: HTMLElement, row: ReviewRow) => {
			const shown = new Set<string>();
			for (const rule of rules) {
				if (rule.scope !== row.scope || !rule.matcher.matches(row.path)) continue;
				if (rule.name && shown.has(rule.name)) continue;
				const item = container.createDiv({ text: `${rule.label} rule: ` });
				if (rule.name) {
					shown.add(rule.name);
					item.createSpan({ text: rule.name });
				} else item.createEl("code", { text: rule.pattern });
			}
		};
	}

	private renderChoice(container: HTMLElement, entry: SyncPlanEntry, invalid: boolean, update: (choice: Choice) => void) {
		const group = container.createEl("fieldset", { cls: "isomite-choice" });
		group.createEl("legend", { cls: "isomite-sr-only", text: `Choose a result for ${entry.path}` });
		const id = `isomite-choice-${crypto.randomUUID()}`;
		const localEdit = entry.decision?.editedOn === "local";
		const keep = localEdit ? "Keep the edit and upload it to R2." : "Keep the edit and download it to this device.";
		const remove = localEdit ? "Move the edit to this device's trash. Leave it deleted in R2." : "Delete the edit from R2. Leave it deleted on this device.";
		const error = group.createDiv({ attr: { role: "alert", id } });
		const inputs = (["edit", "delete"] as const).map((choice) => {
			const label = group.createEl("label");
			const radio = label.createEl("input", {
				type: "radio", value: choice, attr: { name: id, "aria-describedby": id },
			});
			radio.required = true;
			radio.checked = this.decisions.get(entry.path) === choice;
			if (invalid) radio.setAttr("aria-invalid", "true");
			label.createSpan({ text: choice === "edit" ? keep : remove });
			radio.addEventListener("change", () => {
				this.decisions.set(entry.path, choice);
				error.setText("");
				for (const input of inputs) input.removeAttribute("aria-invalid");
				update(choice);
			});
			return radio;
		});
		if (invalid) error.setText(`Choose whether to keep or delete the edit to ${entry.path} before syncing.`);
		return inputs[0];
	}

	private renderFile(container: HTMLElement, entry: SyncPlanEntry): void {
		const { local, remote, resolvedContent } = entry;
		const sizes = [
			local && `This device: ${bytes(local.size)}`,
			remote && `R2: ${bytes(remote.size)}`,
			resolvedContent && `Merged: ${bytes(resolvedContent.byteLength)}`,
		];
		container.createEl("p", { cls: "isomite-meta", text: sizes.filter(Boolean).join(" · ") });
		if (entry.remoteDevice) {
			const operation = remote ? "Saved" : "Deleted";
			container.createEl("p", { text: `${operation} in R2 by ${entry.remoteDevice}.` });
		}
		if (entry.action === "keepBoth") {
			const copy = container.createEl("p", { text: "The R2 version keeps the original path. Both sides save this device's version as " });
			copy.createEl("code", { text: entry.conflictCopyPath ?? "A new conflict copy" });
		}
		if (!(local && this.options.readLocal || remote && this.options.readRemote || resolvedContent)) return;
		const button = container.createEl("button", { type: "button", text: "Preview text", attr: { "aria-expanded": "false" } });
		const output = container.createDiv({ cls: "isomite-preview" });
		button.addEventListener("click", () => {
			const show = !output.hasChildNodes();
			output.empty();
			button.setText(show ? "Hide preview" : "Preview text");
			button.setAttr("aria-expanded", String(show));
			if (!show) return;
			const status = output.createDiv({ text: "Loading preview…", attr: { role: "status" } });
			void textPreviews(entry, this.options).then((previews) => {
				if (!status.isConnected || this.options.signal?.aborted) return;
				status.setAttr("class", "isomite-sr-only");
				status.setText("Preview ready.");
				for (const [index, preview] of previews.entries()) {
					const panel = output.createEl("details");
					panel.open = index === 0;
					panel.createEl("summary", { text: preview.label });
					if (!preview.text) panel.createEl("p", { text: preview.error ?? "Empty file." });
					else {
						const field = panel.createEl("textarea", { attr: { rows: 8, "aria-label": preview.label } });
						field.readOnly = true;
						field.value = preview.text;
					}
				}
			}).catch(() => {
				if (status.isConnected) status.setText("Could not compare these versions. Hide the preview and try again.");
			});
		});
	}

	private renderControls(dialog: HTMLElement, validate: () => boolean, count = 0): void {
		const footer = dialog.createDiv({ cls: "isomite-footer" });
		if (count) {
			const scope = count > PAGE_SIZE ? "all pages" : "all changes";
			footer.createEl("p", { cls: "isomite-meta", text: `Confirmation applies to ${scope}, including paths hidden by search.` });
		}
		const controls = footer.createDiv({ cls: "modal-button-container" });
		controls.createEl("button", { type: "button", text: "Cancel" }).addEventListener("click", this.cancel);
		const confirm = controls.createEl("button", { type: "button", text: "Confirm and sync", cls: "mod-cta" });
		confirm.addEventListener("click", () => {
			if (this.options.signal?.aborted) return this.close();
			if (!validate()) return;
			const decisions = [...this.decisions].map(([path, winner]) => ({ path, winner }));
			this.resolveResult?.({ approved: true, decisions });
			this.resolveResult = undefined;
			this.close();
		});
	}
}

function disclosure(container: HTMLElement, show: string, hide: string): HTMLElement {
	const id = `isomite-details-${crypto.randomUUID()}`;
	const toggle = container.createEl("button", {
		type: "button", text: show, attr: { "aria-expanded": "false", "aria-controls": id },
	});
	const panel = container.createDiv({ cls: "isomite-rule-list", attr: { id, tabindex: 0 } });
	panel.hidden = true;
	toggle.addEventListener("click", () => {
		panel.hidden = !panel.hidden;
		toggle.setText(panel.hidden ? show : hide);
		toggle.setAttr("aria-expanded", String(!panel.hidden));
	});
	return panel;
}
