import { Notice, setIcon } from "obsidian";
import type { SyncProgress } from "./sync/progress";

const icons = {
	info: "info",
	success: "circle-check",
	warning: "triangle-alert",
	error: "circle-alert",
	progress: "refresh-cw",
};

export interface Feedback {
	title: string;
	detail?: string;
	tone: keyof typeof icons;
}

/** Use a plain message for native presenters, then enhance the in-app notice. */
export function notify({ title, detail, tone }: Feedback): Notice {
	const important = tone === "error" || tone === "warning";
	const text = `Isomite: ${title}${detail ? `\n${detail}` : ""}`;
	const notice = new Notice(text, tone === "progress" ? 0 : important ? 12_000 : 4500);
	const root = notice.messageEl;
	if (!root) return notice;
	root.empty();
	root.addClass("isomite-toast", `isomite-${tone}`);
	root.setAttr("role", tone === "error" ? "alert" : "status");
	const icon = root.createSpan({ cls: "isomite-icon", attr: { "aria-hidden": true } });
	setIcon(icon, icons[tone]);
	const body = root.createDiv({ cls: "isomite-toast-body" });
	const line = body.createDiv({ cls: "isomite-toast-heading" });
	line.createEl("strong", { text: title });
	line.createSpan({ text: "Isomite" });
	if (detail) body.createDiv({ text: detail, cls: "isomite-toast-detail" });
	return notice;
}

/** Fast checks need only a result. Longer syncs reuse one notice per phase of work. */
export class SyncProgressNotice {
	private timer?: number;
	private notice?: Notice;
	private label?: HTMLElement;
	private bar?: HTMLProgressElement;
	private cancelButton?: HTMLButtonElement;
	private current?: SyncProgress;
	private cancellable = false;

	constructor(private readonly cancel: () => void) {}

	show(progress: SyncProgress, cancellable: boolean): void {
		if (typeof document === "undefined") return;
		// Skip repeated file counts at the same percentage, but always show phase changes.
		const changed = this.current?.percent !== progress.percent || this.cancellable !== cancellable ||
			this.current.stage.split(" ", 1)[0] !== progress.stage.split(" ", 1)[0];
		this.cancellable = cancellable;
		this.current = progress;
		if (this.notice) {
			if (changed) this.render();
		} else if (this.timer === undefined) {
			this.timer = window.setTimeout(() => {
				this.timer = undefined;
				if (!this.current) return;
				this.notice = notify({ tone: "progress", title: "Syncing", detail: this.current.stage });
				const body = this.notice.messageEl?.querySelector<HTMLElement>(".isomite-toast-body");
				if (!body) return;
				this.label = body.querySelector<HTMLElement>(".isomite-toast-detail") ?? undefined;
				const row = body.createDiv({ cls: "isomite-progress" });
				this.bar = row.createEl("progress", { attr: { max: 100, "aria-label": "Sync progress" } });
				this.cancelButton = row.createEl("button", { type: "button", text: "Cancel" });
				this.cancelButton.addEventListener("click", (event) => {
					event.stopPropagation();
					this.cancel();
				});
				this.render();
			}, 350);
		}
	}

	private render(): void {
		if (!this.current || !this.bar || !this.cancelButton) return;
		this.label?.setText(this.current.stage);
		this.bar.value = this.current.percent;
		this.cancelButton.hidden = !this.cancellable;
	}

	hide(): void {
		if (this.timer !== undefined) window.clearTimeout(this.timer);
		this.notice?.hide();
		this.timer = undefined;
		this.current = undefined;
		this.notice = undefined;
		this.label = undefined;
		this.bar = undefined;
		this.cancelButton = undefined;
	}
}
