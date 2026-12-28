import type { DataAdapter } from "obsidian";
import { decryptBytes, DerivedKeys, encryptBytes } from "../crypto/crypto";
import { decodeLocalBaseline, decodeLocalJournal, encodeLocalBaseline, encodeLocalJournal } from "./local-state";
import type { JournalPersistence } from "./journal";
import type { SyncBaseline, SyncJournal } from "./types";

export interface StateRefs {
	encryptedSyncBaseline: string;
	encryptedSyncJournal: string;
}

const DAMAGED = -2;
type Slot = "0" | "1" | "trash" | "repair" | "repair-copy";
type Storage = Pick<DataAdapter, "exists" | "read" | "write" | "remove" | "readBinary" | "writeBinary">;
type Publish = (refs: StateRefs, complete?: SyncBaseline, approvedDraft?: string[]) => Promise<void>;

export class CheckpointReadError extends Error {}

export class CheckpointError extends Error {
	constructor() {
		super("This device's sync checkpoint could not be read or verified.");
	}
}

/** Settings contain only pointers. Never remove an old plan until its replacement is durable. */
export class LocalCheckpoints implements JournalPersistence {
	private refs: StateRefs;
	private active?: SyncJournal;
	pendingRepair?: number;

	constructor(
		private readonly adapter: Storage,
		private readonly directory: string,
		private readonly keys: DerivedKeys,
		refs: StateRefs,
		private readonly publish: Publish
	) {
		this.refs = { encryptedSyncBaseline: refs.encryptedSyncBaseline, encryptedSyncJournal: refs.encryptedSyncJournal };
	}

	private path(ref: string): string {
		if (!/^(?:plan|base):[a-f0-9-]{36}$/.test(ref)) throw new CheckpointError();
		return `${this.directory}/${ref.replace(":", "-")}.bin`;
	}

	private async read(ref: string, kind: "plan" | "base"): Promise<string> {
		// Previous releases embedded authenticated Base64 payloads directly in data.json.
		return ref.startsWith(`${kind}:`) ? this.adapter.read(this.path(ref)) : ref;
	}

	async baseline(): Promise<SyncBaseline | undefined> {
		const ref = this.refs.encryptedSyncBaseline;
		if (!ref) return;
		try {
			const baseline = await decodeLocalBaseline(this.keys, await this.read(ref, "base"));
			// Old checkpoints may have paired an unrelated mtime with a target hash.
			if (!baseline.ignorePatterns) for (const file of baseline.files) delete file.mtime;
			return baseline;
		} catch {
			throw new CheckpointError();
		}
	}

	async journal(): Promise<SyncJournal | undefined> {
		const ref = this.refs.encryptedSyncJournal;
		if (!ref) return;
		try {
			const journal = await decodeLocalJournal(this.keys, await this.read(ref, "plan"));
			if (ref.startsWith("plan:")) {
				const [even, odd, trash, repair, backup] = await Promise.all([
					this.position(ref, journal, "0"), this.position(ref, journal, "1"), this.position(ref, journal, "trash"),
					this.position(ref, journal, "repair"), this.position(ref, journal, "repair-copy"),
				]);
				// Both repair markers must be verified before a copy starts. A
				// single torn marker with no sibling precedes any file mutation.
				if (repair === DAMAGED && backup === DAMAGED || repair >= 0 && backup >= 0 && repair !== backup) {
					throw new CheckpointError();
				}
				const pending = Math.max(repair, backup);
				if (pending >= 0 && journal.operations[pending]?.type !== "write") throw new CheckpointError();
				this.pendingRepair = pending >= 0 ? pending : undefined;
				// A deletion receipt survives loss of either progress slot. Never
				// guess that a deletion finished just because a slot was torn.
				const completed = Math.max(even, odd, trash, journal.completed ?? -1, pending >= 0 ? pending + 1 : -1);
				if (completed >= 0) {
					journal.phase = "committed";
					journal.completed = completed;
				} else if (even === DAMAGED || odd === DAMAGED || trash === DAMAGED) {
					// A torn first marker is recoverable. Require positive proof of
					// publication, even if a newer revision is already current.
					journal.phase = "committed";
				}
				this.active = journal;
			}
			return journal;
		} catch (error) {
			if (error instanceof CheckpointReadError) throw error;
			throw new CheckpointError();
		}
	}

	private binding(ref: string, journal: SyncJournal, slot: Slot): Uint8Array {
		const kind = slot === "0" || slot === "1" ? "committed" : slot;
		return new TextEncoder().encode(`isomite-progress-v1:${ref}:${journal.targetVaultId}:${journal.targetRevisionId}:${kind}`);
	}

	private async position(ref: string, journal: SyncJournal, slot: Slot): Promise<number> {
		const path = `${this.path(ref)}.${slot}`;
		let data: ArrayBuffer;
		try {
			if (!(await this.adapter.exists(path))) return -1;
			data = await this.adapter.readBinary(path);
		} catch {
			// An I/O failure is not proof of an absent or corrupt generation.
			throw new CheckpointReadError();
		}
		try {
			const value = await decryptBytes(this.keys.contentKey, new Uint8Array(data), this.binding(ref, journal, slot));
			const done = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(0);
			if (value.length !== 4 || done > journal.operations.length) return DAMAGED;
			if (slot === "trash") return journal.operations[done - 1]?.type === "trash" ? done : DAMAGED;
			return slot === "repair" || slot === "repair-copy" || String(done % 2) === slot ? done : DAMAGED;
		} catch {
			return DAMAGED;
		}
	}

	private async write(ref: string, contents: string): Promise<void> {
		const path = this.path(ref);
		await this.adapter.write(path, contents);
		if (await this.adapter.read(path) !== contents) throw new CheckpointError();
	}

	async save(journal: SyncJournal | undefined): Promise<void> {
		if (!journal) {
			await this.replace({ ...this.refs, encryptedSyncJournal: "" });
			return;
		}
		if (this.active !== journal) {
			const ref = `plan:${crypto.randomUUID()}`;
			await this.write(ref, await encodeLocalJournal(this.keys, journal));
			await this.replace({ ...this.refs, encryptedSyncJournal: ref });
			this.active = journal;
		}
		if (journal.phase === "prepared") return;
		const completed = journal.completed ?? 0;
		await this.writePosition(journal, completed % 2 ? "1" : "0", completed);
		if (journal.operations[completed - 1]?.type === "trash") {
			// Do not release the captured original until this independent
			// high-water mark also rules out trashing a restored note.
			await this.writePosition(journal, "trash", completed);
		}
	}

	async setRepair(index?: number): Promise<void> {
		if (!this.active) throw new CheckpointError();
		for (const slot of ["repair", "repair-copy"] as const) {
			if (index === undefined) {
				const path = this.path(this.refs.encryptedSyncJournal) + "." + slot;
				if (await this.adapter.exists(path)) await this.adapter.remove(path);
				if (await this.adapter.exists(path)) throw new CheckpointError();
			} else if (await this.position(this.refs.encryptedSyncJournal, this.active, slot) !== index) {
				// Never rewrite the sole surviving marker while restoring its sibling.
				await this.writePosition(this.active, slot, index);
			}
		}
		this.pendingRepair = index;
	}

	private async writePosition(journal: SyncJournal, slot: Slot, position: number): Promise<void> {
		const ref = this.refs.encryptedSyncJournal;
		const cursor = new Uint8Array(4);
		new DataView(cursor.buffer).setUint32(0, position);
		const encrypted = await encryptBytes(this.keys.contentKey, cursor, this.binding(ref, journal, slot));
		const path = `${this.path(ref)}.${slot}`;
		await this.adapter.writeBinary(path, encrypted.buffer as ArrayBuffer);
		const written = new Uint8Array(await this.adapter.readBinary(path));
		if (written.length !== encrypted.length || !written.every((byte, i) => byte === encrypted[i])) throw new CheckpointError();
	}

	async finish(baseline: SyncBaseline, approvedDraft?: string[]): Promise<void> {
		const ref = `base:${crypto.randomUUID()}`;
		await this.write(ref, await encodeLocalBaseline(this.keys, baseline));
		await this.replace({ encryptedSyncBaseline: ref, encryptedSyncJournal: "" }, baseline, approvedDraft);
	}

	private async replace(next: StateRefs, baseline?: SyncBaseline, approvedDraft?: string[]): Promise<void> {
		const previous = this.refs;
		await this.publish(next, baseline, approvedDraft);
		this.refs = next;
		const old = [];
		if (previous.encryptedSyncBaseline !== next.encryptedSyncBaseline && previous.encryptedSyncBaseline.startsWith("base:")) {
			old.push(this.path(previous.encryptedSyncBaseline));
		}
		if (previous.encryptedSyncJournal !== next.encryptedSyncJournal && previous.encryptedSyncJournal.startsWith("plan:")) {
			const plan = this.path(previous.encryptedSyncJournal);
			old.push(plan, `${plan}.0`, `${plan}.1`, `${plan}.trash`, `${plan}.repair`, `${plan}.repair-copy`);
		}
		for (const path of old) {
			try { if (await this.adapter.exists(path)) await this.adapter.remove(path); }
			catch { /* A stale private file must not roll back a published checkpoint. */ }
		}
	}
}
