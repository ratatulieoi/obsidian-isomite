import type { DerivedKeys } from "../src/crypto/crypto";
import { R2Client, type R2Transport } from "../src/r2/r2-client";
import { LocalCheckpoints } from "../src/sync/checkpoints";
import { RevisionStore } from "../src/sync/revision-store";
import type { SyncTransaction } from "../src/sync/transaction";

export const credentials = {
	endpoint: "https://synthetic.r2.cloudflarestorage.com", bucket: "vault",
	accessKeyId: "test-id", secretAccessKey: "test-secret",
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function checkpoint(path: string): string {
	if (path.endsWith(".trash")) return "trash receipt";
	if (path.includes(".bin.")) return `slot ${path.slice(-1)}`;
	return path.includes("/plan-") ? "plan" : "baseline";
}

/** Only the bucket, vault files, checkpoint bytes and saved settings survive a restart. */
export class FaultDevice {
	readonly files: Record<string, string> = {};
	readonly trash: string[] = [];
	readonly approvedCopies: string[] = [];
	backup?: Record<string, string>;
	firstUploadId?: string;
	private refs = { encryptedSyncBaseline: "", encryptedSyncJournal: "" };
	private readonly storage = new Map<string, ArrayBuffer>();
	private readonly mtimes = new Map<string, number>();
	private clock = 0;

	constructor(
		private readonly bucket: { keys: DerivedKeys; transport: R2Transport },
		private readonly name: string,
		public vaultId = ""
	) {}

	put(path: string, text: string): void {
		this.files[path] = text;
		this.mtimes.set(path, ++this.clock);
	}

	open(fault?: (point: string) => void, beforeHead?: () => Promise<void>): SyncTransaction {
		const { keys, transport } = this.bucket;
		async function persist<T>(step: string, write: () => T | Promise<T>): Promise<T> {
			fault?.(`before ${step}`);
			const result = await write();
			fault?.(`after ${step}`);
			return result;
		}
		let blobs = 0, cursor = 0;
		const client = new R2Client(credentials, async (url, init) => {
			if (init.method !== "PUT") return transport(url, init);
			const step = url.endsWith("/head-v1") ? "head" : url.includes("/revisions/") ? "revision" : `blob ${++blobs}`;
			if (step === "head") await beforeHead?.();
			return persist(`R2 ${step}`, () => transport(url, init));
		});
		const checkpoints = new LocalCheckpoints({
			exists: async (path) => this.storage.has(path),
			read: async (path) => decoder.decode(this.storage.get(path)),
			readBinary: async (path) => this.storage.get(path)!.slice(0),
			write: (path, text) => persist(`write ${checkpoint(path)}`, () => { this.storage.set(path, encoder.encode(text).buffer); }),
			writeBinary: (path, data) => persist(path.endsWith(".trash") ? "trash receipt" : `cursor ${cursor++} in ${checkpoint(path)}`, () => { this.storage.set(path, data.slice(0)); }),
			remove: (path) => persist(`remove ${checkpoint(path)}`, () => { this.storage.delete(path); }),
		}, ".config/plugins/isomite", keys, this.refs, (refs, baseline) =>
			persist(baseline ? "publish baseline" : refs.encryptedSyncJournal ? "publish plan" : "discard plan", () => {
				this.refs = { ...refs };
				if (baseline) {
					this.vaultId = baseline.vaultId;
					this.firstUploadId = undefined;
				}
			}));
		const stat = (path: string) => ({ path, size: encoder.encode(this.files[path]).length, mtime: this.mtimes.get(path)! });
		return {
			keys, store: new RevisionStore(client, keys), checkpoints,
			vault: {
				listFiles: async () => Object.keys(this.files).map(stat),
				stat: async (path) => path in this.files ? stat(path) : undefined,
				existsExact: async (path) => path in this.files,
				readFile: async (path) => encoder.encode(this.files[path]),
				writeFile: (path, bytes) => persist(`replace ${path}`, () => this.put(path, decoder.decode(bytes))),
				createCopy: (path, bytes) => persist(this.approvedCopies.includes(path) ? "copy conflict" : `create ${path}`, () => {
					if (path in this.files) throw new Error("Duplicate copy");
					this.put(path, decoder.decode(bytes));
				}),
				trashFile: (path) => persist(`trash ${path}`, () => {
					this.trash.push(this.files[path]);
					delete this.files[path];
				}),
			},
			deviceId: `device-${this.name}`, deviceName: this.name, configDir: ".config",
			vaultId: this.vaultId, firstUploadId: this.firstUploadId, automatic: false, dirty: new Set(),
			signal: new AbortController().signal, assertCurrent() {}, phase() {}, progress() {}, async observeRules() {},
			backup: () => persist("backup", () => { this.backup = { ...this.files }; }),
			beginUpload: (id) => persist("begin upload", () => { this.firstUploadId = id; }),
			review: async (plan) => {
				for (const entry of plan.entries) if (entry.conflictCopyPath) this.approvedCopies.push(entry.conflictCopyPath);
				return { approved: true, decisions: [] };
			},
		};
	}
}
