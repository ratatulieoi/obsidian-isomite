import { App, Modal, Setting } from "obsidian";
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
		this.contentEl.createEl("p", { text: `Bucket: ${this.bucket}` });
		this.contentEl.createEl("code", { text: revision.vaultId });
		this.contentEl.createEl("p", {
			text: `${revision.files.length} files · Revision ${revision.generation} · ${revision.deviceName ?? revision.deviceId} · ${new Date(revision.createdAt).toLocaleString()}`,
		});
		this.contentEl.createEl("p", {
			text: "Confirm that this is your vault. Use an empty destination when possible. Connecting does not change any notes. Select Sync next to review downloads, local uploads and conflict copies.",
		});
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => button.setButtonText("Connect this vault").setCta().onClick(() => {
				this.resolve?.(true);
				this.close();
			}));
	}

	onClose(): void {
		this.resolve?.(false);
		this.resolve = undefined;
		this.contentEl.empty();
	}
}
