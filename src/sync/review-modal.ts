import { App, Modal } from "obsidian";
import type { DeleteVsEditDecision } from "./executor";
import { createIgnoreMatcher } from "./ignore";
import { bytes, type Choice, type ReviewRow, reviewRows, reviewSummary, rowLabel } from "./review-plan";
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
		const rows = reviewRows(this.plan);
		const summary = this.contentEl.createEl("p", { attr: { role: "status" } });
		const updateSummary = () => summary.setText(reviewSummary(rows, this.decisions));
		updateSummary();
		if (this.plan.skippedPaths?.length) {
			const skipped = this.contentEl.createEl("details");
			skipped.createEl("summary", { text: `Skipped nonportable paths: ${this.plan.skippedPaths.length}` });
			skipped.createEl("p", { text: "These paths stay unchanged. Rename local files or restore a copy from history under a portable name." });
			skipped.createEl("pre", { text: this.plan.skippedPaths.join("\n") });
		}
		if (this.plan.legacyRecovery) {
			this.contentEl.createEl("p", { text: "An older sync stopped before it finished. Review the files on this device and in R2 again. Cancelling keeps the original recovery plan." });
		}
		if (this.plan.rebuildingSyncState) {
			this.contentEl.createEl("p", { text: "This device's saved sync state did not match R2. Isomite compared both sides again without a common starting copy." });
		}
		if (this.plan.retryingSetup) {
			this.contentEl.createEl("p", { text: "This device started setup but never completed a sync. The bucket contains only encryption metadata. Confirm only if you want to start a new history in this bucket." });
		}
		if (this.plan.mode === "initialUpload") {
			this.contentEl.createEl("p", { text: "Before uploading, Isomite saves an unencrypted ZIP of the files in scope in .isomite-backups on this device." });
		}
		const matchingRules = this.renderRules();
		if (!rows.length) return this.renderControls(() => true);

		const label = this.contentEl.createEl("label", { text: "Search paths " });
		const search = label.createEl("input", { type: "search", placeholder: "File or folder" });
		const status = this.contentEl.createEl("p", { attr: { role: "status", tabindex: -1 } });
		const list = this.contentEl.createEl("section", { attr: { "aria-label": "File changes" } });
		const pager = this.contentEl.createDiv();
		const previous = pager.createEl("button", { text: "Previous page", type: "button" });
		const next = pager.createEl("button", { text: "Next page", type: "button" });
		let filtered = rows;
		let page = 0;
		const render = (index: number, invalid?: ReviewRow) => {
			page = index;
			list.empty();
			const start = page * PAGE_SIZE;
			const end = Math.min(start + PAGE_SIZE, filtered.length);
			status.setText(filtered.length ? `Paths ${start + 1} to ${end} of ${filtered.length}` : "No matching paths.");
			pager.hidden = filtered.length <= PAGE_SIZE;
			previous.disabled = !page;
			next.disabled = end === filtered.length;
			let focus: HTMLInputElement | undefined;
			for (const row of filtered.slice(start, end)) {
				const details = list.createEl("details");
				const heading = details.createEl("summary");
				const action = heading.createSpan({ text: rowLabel(row, this.decisions.get(row.path)) });
				heading.createEl("code", { text: ` · ${row.path}` });
				if (row.scope) matchingRules(details, row);
				const entry = row.entry;
				if (!entry || entry.action === "noop") continue;
				if (entry.action === "chooseDeleteOrEdit") {
					details.open = !this.decisions.has(row.path);
					const input = this.renderChoice(details, entry, invalid === row, (choice) => {
						action.setText(rowLabel(row, choice));
						updateSummary();
					});
					if (row === (invalid ?? rows[0])) focus = input;
				}
				this.renderFile(details, entry);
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
		this.contentEl.createEl("p", {
			text: "Confirmation applies to all pages, including paths hidden by search. Totals count each file before Isomite reuses identical content.",
		});
		this.renderControls(() => {
			const index = rows.findIndex(({ entry }) => entry?.action === "chooseDeleteOrEdit" && !this.decisions.has(entry.path));
			if (index === -1) return true;
			search.value = "";
			filtered = rows;
			render(Math.floor(index / PAGE_SIZE), rows[index])?.focus();
			return false;
		});
	}

	private renderRules() {
		const changes = this.plan.ruleChanges;
		if (this.plan.ignoreRulesChanged || changes) {
			this.contentEl.createEl("h3", { text: "Ignore rules for all paired devices" });
			if (changes?.concurrent) {
				this.contentEl.createEl("p", { text: "R2 has rules this device has not confirmed. Review the combined exclusions before syncing." });
			}
			this.contentEl.createEl("p", { text: "Newly included files can sync. Excluding a file leaves existing copies on this device and in R2 intact." });
		}
		const rules = [
			...(changes?.removed ?? []).map((pattern) => ({ pattern, label: "Removed", scope: "included" })),
			...(changes?.added ?? []).map((pattern) => ({ pattern, label: "Added", scope: "excluded" })),
		].map((rule) => {
			const item = this.contentEl.createDiv({ text: `${rule.label}: ` });
			item.createEl("code", { text: rule.pattern });
			return { ...rule, matcher: createIgnoreMatcher([rule.pattern], this.app.vault.configDir) };
		});
		return (container: HTMLElement, row: ReviewRow) => {
			for (const rule of rules) {
				if (rule.scope !== row.scope || !rule.matcher.matches(row.path)) continue;
				const item = container.createDiv({ text: `${rule.label} rule: ` });
				item.createEl("code", { text: rule.pattern });
			}
		};
	}

	private renderChoice(container: HTMLElement, entry: SyncPlanEntry, invalid: boolean, update: (choice: Choice) => void) {
		const group = container.createEl("fieldset");
		group.createEl("legend", { text: `Choose a result for ${entry.path}` });
		const id = `isomite-choice-${crypto.randomUUID()}`;
		const localEdit = entry.decision?.editedOn === "local";
		const keep = localEdit ? "Keep the edit and upload it to R2." : "Keep the edit and download it to this device.";
		const remove = localEdit ? "Move the edit to this device's trash. Leave it deleted in R2." : "Delete the edit from R2. Leave it deleted on this device.";
		const error = group.createDiv({ attr: { role: "alert", id } });
		const inputs = (["edit", "delete"] as const).map((choice) => {
			const label = group.createDiv().createEl("label");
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
		container.createEl("p", { text: sizes.filter(Boolean).join(" · ") });
		if (entry.remoteDevice) {
			const operation = remote ? "Saved" : "Deleted";
			container.createEl("p", { text: `${operation} in R2 by ${entry.remoteDevice}.` });
		}
		if (entry.action === "keepBoth") {
			const copy = container.createEl("p", { text: "The R2 version keeps the original path. This device's version becomes a separate file on both sides: " });
			copy.createEl("code", { text: entry.conflictCopyPath ?? "A new conflict copy" });
		}
		if (!(local && this.options.readLocal || remote && this.options.readRemote || resolvedContent)) return;
		const button = container.createEl("button", { type: "button", text: "Preview text", attr: { "aria-expanded": "false" } });
		const output = container.createDiv();
		button.addEventListener("click", () => {
			const show = !output.hasChildNodes();
			output.empty();
			button.setText(show ? "Hide preview" : "Preview text");
			button.setAttr("aria-expanded", String(show));
			if (!show) return;
			const status = output.createDiv({ text: "Loading preview…", attr: { role: "status" } });
			void textPreviews(entry, this.options).then((previews) => {
				if (!status.isConnected || this.options.signal?.aborted) return;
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

	private renderControls(validate: () => boolean): void {
		const controls = this.contentEl.createDiv({ cls: "modal-button-container" });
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
