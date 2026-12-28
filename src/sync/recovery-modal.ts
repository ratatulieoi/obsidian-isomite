import { App, Modal } from "obsidian";
import type { RemoteRevision } from "./types";

/** Unlocking a key must not silently bind a local vault to a bucket. */
export class RecoverVaultModal extends Modal {
	private resolve?: (approved: boolean) => void;

	constructor(app: App, private readonly bucket: string, private readonly revision: RemoteRevision) {
		super(app);
	}

	confirm(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	onOpen(): void {
		const revision = this.revision;
		this.titleEl.setText("Recover an existing vault");
		const dialog = this.contentEl.createDiv({ cls: "isomite-dialog" });
		dialog.createEl("p", { text: "Check that this is your vault. Use an empty local vault if possible." });
		const identity = dialog.createEl("dl", { cls: "isomite-facts" });
		identity.createEl("dt", { text: "Bucket" });
		identity.createEl("dd").createEl("strong", { text: this.bucket });
		identity.createEl("dt", { text: "Vault ID" });
		identity.createEl("dd").createEl("code", { text: revision.vaultId });
		identity.createEl("dt", { text: "Saved" });
		identity.createEl("dd", { text: new Date(revision.createdAt).toLocaleString() });
		identity.createEl("dt", { text: "Device" });
		identity.createEl("dd", { text: revision.deviceName ?? revision.deviceId });
		identity.createEl("dt", { text: "Revision" });
		identity.createEl("dd", { text: String(revision.generation) });
		identity.createEl("dt", { text: "Files" });
		identity.createEl("dd", { text: revision.files.length.toLocaleString() });
		dialog.createEl("p", {
			text: "Connecting leaves your notes unchanged. Select Sync to review downloads, uploads and conflict copies.",
		});
		const controls = dialog.createDiv({ cls: "modal-button-container" });
		controls.createEl("button", { type: "button", text: "Cancel" }).addEventListener("click", () => this.close());
		const connect = controls.createEl("button", { type: "button", text: "Connect this vault", cls: "mod-cta" });
		connect.addEventListener("click", () => {
			this.resolve?.(true);
			this.resolve = undefined;
			this.close();
		});
	}

	onClose(): void {
		this.resolve?.(false);
		this.resolve = undefined;
		this.contentEl.empty();
	}
}
