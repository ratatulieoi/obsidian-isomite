import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { estimateStorage, HISTORY_PAGE_SIZE, historyFiles, previewHistoryFile, RevisionHistory } from "../src/sync/history";
import { SyncHistoryModal } from "../src/sync/history-modal";
import { retainedRevisionIds } from "../src/sync/retention";
import { REMOTE_HEAD_FORMAT, REMOTE_REVISION_FORMAT, type RemoteHead, type RemoteRevision } from "../src/sync/types";
import { InvalidRemoteDataError } from "../src/util/failures";
import { ElementStub } from "./element-stub";

function revision(index: number, createdAt: string): RemoteRevision {
	return {
		format: REMOTE_REVISION_FORMAT,
		vaultId: "vault-12345678",
		revisionId: `revision-${String(index).padStart(8, "0")}`,
		parentRevisionId: index > 1 ? `revision-${String(index - 1).padStart(8, "0")}` : null,
		generation: index,
		createdAt,
		deviceId: "device-12345678",
		files: [],
		ignorePatterns: [],
	};
}

describe("history retention", () => {
	it("keeps at least 20 revisions and every revision from 30 days", () => {
		const now = new Date("2026-08-31T00:00:00.000Z");
		const history = Array.from({ length: 25 }, (_, offset) => {
			const index = 25 - offset;
			const ageDays = offset < 3 ? offset : 60 + offset;
			return revision(index, new Date(now.getTime() - ageDays * 86_400_000).toISOString());
		});

		const retained = retainedRevisionIds(history, now);

		expect(retained.size).toBe(20);
		expect(retained.has("revision-00000025")).toBe(true);
		expect(retained.has("revision-00000006")).toBe(true);
		expect(retained.has("revision-00000005")).toBe(false);
	});

	it("keeps more than 20 when they are recent", () => {
		const now = new Date("2026-08-31T00:00:00.000Z");
		const history = Array.from({ length: 25 }, (_, offset) =>
			revision(25 - offset, new Date(now.getTime() - offset * 86_400_000).toISOString())
		);

		expect(retainedRevisionIds(history, now).size).toBe(25);
	});

	it("keeps distinct revisions, the cutoff and uncertain dates, even when device clocks disagree", () => {
		const now = new Date("2026-08-31T00:00:00Z");
		const old = "2026-07-31T23:59:59Z";
		const history = [revision(5, old), revision(5, old), revision(4, old), revision(3, old),
			revision(2, "2026-08-01T00:00:00Z"), revision(1, "unknown")];
		expect([...retainedRevisionIds(history, now, 30, 2)]).toEqual([5, 4, 2, 1].map((i) => revision(i, old).revisionId));
	});
});

const file = (path: string, contentHash = "old") => ({ path, size: 3, contentHash });

function fixture(count = 2) {
	const revisions = Array.from({ length: count }, (_, i) => revision(count - i, "2026-08-01T12:00:00Z"));
	const latest = revisions[0];
	const previous = revisions[1];
	latest.deviceName = "Phone";
	latest.changes = { added: 1, updated: 1, deleted: 1, conflicts: 0 };
	latest.files = [file("Note.md", "new"), file("New.md"), file("Other.md")];
	previous.deviceName = "Laptop";
	previous.files = [file("Note.md"), file("Gone.md"), file("Other.md")];
	const head: RemoteHead = {
		format: REMOTE_HEAD_FORMAT, vaultId: latest.vaultId, generation: count, revisionId: latest.revisionId,
		history: revisions.map(({ revisionId, generation, createdAt }, i) => ({
			revisionId, generation, createdAt, ...(i === 0 && { deviceName: latest.deviceName, changes: latest.changes }),
		})),
	};
	const readRevision = vi.fn(async (id: string) => revisions.find((entry) => entry.revisionId === id)!);
	const getBlob = vi.fn(async (hash: string) => new TextEncoder().encode(hash));
	const store = { readRevision, getBlob };
	return { head, latest, previous, store, history: new RevisionHistory(head, store) };
}

describe("lazy revision history", () => {
	it("pages and filters indexed summaries without downloading revisions", async () => {
		const { head, history, store } = fixture(20);
		expect((await history.page("", 0, false)).hits.map((hit) => hit.entry)).toEqual(head.history.slice(0, HISTORY_PAGE_SIZE));
		expect((await history.page("", 1, false)).hits[0].entry).toEqual(head.history[HISTORY_PAGE_SIZE]);
		expect((await history.page("pHoNe", 0, false)).hits).toEqual([{ entry: head.history[0] }]);
		expect((await history.page("1", 0, false)).hits).toEqual([{ entry: head.history[19] }]);
		expect(store.readRevision).not.toHaveBeenCalled();
	});

	it("scans only the requested page and its parent for paths including deletions and older device names", async () => {
		const { history, store } = fixture(20);
		const result = await history.page("gone.MD", 0, true);
		expect(result.hits.map((hit) => hit.entry.generation)).toEqual([20, 19]);
		expect(store.readRevision).toHaveBeenCalledTimes(HISTORY_PAGE_SIZE + 1);
		expect(result.hits[1].entry).not.toHaveProperty("files");
		expect((await history.page("laptop", 0, true)).hits[0].entry.deviceName).toBe("Laptop");
		expect((await history.page("gone", 1, true)).hits).toHaveLength(0);
		expect(store.getBlob).not.toHaveBeenCalled();
	});

	it("attributes direct edits and deletions, but not unchanged files, missing parents or multi-device ranges", async () => {
		const { head, history, latest, previous } = fixture(4);
		const { files } = await history.compare(head.history[0]);
		expect(files.map(({ path, change, by }) => [path, change, by])).toEqual([
			["Note.md", "Updated", "Phone"], ["New.md", "Added", "Phone"],
			["Other.md", "Unchanged", undefined], ["Gone.md", "Deleted", "Phone"],
		]);
		expect(files[3].before).toEqual(previous.files[1]);
		const range = await history.compare(head.history[3], head.history[0]);
		expect(range.after).toBe(latest);
		expect(range.files.every((file) => !file.by)).toBe(true);
		expect(historyFiles(previous)[0]).toMatchObject({ change: "Present", by: undefined });
	});

	it("rejects an unrelated revision and does not start the next read after cancellation", async () => {
		const { latest, history, store, head } = fixture();
		store.readRevision.mockResolvedValueOnce({ ...latest, vaultId: "other-vault" });
		await expect(history.compare(head.history[0])).rejects.toBeInstanceOf(InvalidRemoteDataError);
		const controller = new AbortController();
		const scan = history.page("note", 0, true, controller.signal);
		controller.abort();
		await expect(scan).rejects.toThrow();
		expect(store.readRevision).toHaveBeenCalledTimes(2);
	});

	it("estimates every page without reading, changing or discarding any object", async () => {
		const object = (key: string, size: number) => ({ key, size, etag: "etag", lastModified: "2020-01-01" });
		const store = {
			async *listPages(prefix: string) {
				expect(prefix).toBe("");
				yield [object("_isomite/revisions/a", 10), object("_isomite/blobs/b", 12)];
				yield [object("_isomite/revisions/c", 20), object("_isomite/head-v1", 3), object("unrelated", 50)];
			},
		};
		expect(await estimateStorage(store)).toEqual({
			total: { objects: 5, bytes: 95 }, revisions: { objects: 2, bytes: 30 },
			blobs: { objects: 1, bytes: 12 }, other: { objects: 2, bytes: 53 },
		});
	});

	it("skips oversized reads and refuses binary or invalid UTF-8 previews", async () => {
		const { store } = fixture();
		await expect(previewHistoryFile(store, { ...file("large.md"), size: 2_000_000 })).resolves.toBeUndefined();
		expect(store.getBlob).not.toHaveBeenCalled();
		store.getBlob.mockResolvedValueOnce(new Uint8Array(3)).mockResolvedValueOnce(new Uint8Array([255, 250, 240]));
		await expect(previewHistoryFile(store, file("binary"))).resolves.toBeUndefined();
		await expect(previewHistoryFile(store, file("bad.md"))).resolves.toBeUndefined();
	});
});

async function openHistory(notePath = "Note.md") {
	const { store, head, previous, latest } = fixture();
	previous.files[0].path = latest.files[0].path = notePath;
	const restore = vi.fn(async () => "Restored/Note (restored) 2.md");
	const canRestore = vi.fn(() => true);
	const modal = new SyncHistoryModal({} as App, head, { ...store, listPages: vi.fn() }, { restore, canRestore });
	const root = new ElementStub("main");
	Object.assign(modal, { contentEl: root, titleEl: new ElementStub("h1") });
	modal.onOpen();
	await vi.waitFor(() => expect(root.content()).toContain("1 added"));
	expect(store.readRevision).not.toHaveBeenCalled();
	root.click("View files and changes");
	await vi.waitFor(() => expect(root.content()).toContain("Updated by Phone"));
	return { root, store, restore, canRestore, previous, modal };
}

describe("sync history modal", () => {
	it("previews and compares only on demand, then confirms the exact older file before requesting a new copy", async () => {
		const { root, store, restore, previous } = await openHistory();
		expect(store.getBlob).not.toHaveBeenCalled();
		root.click("Compare text");
		await vi.waitFor(() => expect(root.all("textarea")[0]?.value).toContain("- old\n+ new"));
		store.getBlob.mockClear();
		root.click("Restore as a copy");
		expect(root.content()).toContain("Note.md from revision 1");
		expect(store.getBlob).not.toHaveBeenCalled();
		expect(restore).not.toHaveBeenCalled();
		root.click("Confirm restore");
		root.click("Confirm restore");
		await vi.waitFor(() => expect(root.content()).toContain("Restored/Note (restored) 2.md"));
		expect(store.getBlob).toHaveBeenCalledExactlyOnceWith("old");
		expect(restore).toHaveBeenCalledExactlyOnceWith(previous.files[0], new TextEncoder().encode("old"));
		root.click("Restore as a copy");
		expect(root.content()).toContain("Note.md from revision 1");
		root.click("Confirm restore");
		await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
	});

	it("shows a portable copy name but looks up the original version by hash", async () => {
		const { root, store, restore } = await openHistory("Project/AUX.md");
		root.click("Restore as a copy");
		expect(root.content()).toContain("Project/AUX.md from revision 1");
		expect(root.content()).toContain("_AUX.md");
		expect(store.getBlob).not.toHaveBeenCalled();
		restore.mockResolvedValueOnce("Restored/_AUX (restored).md");
		root.click("Confirm restore");
		await vi.waitFor(() => expect(root.content()).toContain("Restored/_AUX (restored).md"));
		expect(store.getBlob).toHaveBeenCalledExactlyOnceWith("old");
		expect(restore).toHaveBeenCalledExactlyOnceWith(file("Project/AUX.md"), new TextEncoder().encode("old"));
	});

	it("cancelling the confirmation never downloads or restores the file", async () => {
		const { root, store, restore } = await openHistory();
		root.click("Restore as a copy");
		root.click("Cancel");
		expect(root.content()).not.toContain("Confirm restore");
		expect(store.getBlob).not.toHaveBeenCalled();
		expect(restore).not.toHaveBeenCalled();
	});

	it("never writes a copy when source verification fails or the vault becomes busy", async () => {
		const { root, store, restore, canRestore } = await openHistory();
		root.click("Restore as a copy");
		store.getBlob.mockResolvedValueOnce(new Uint8Array(1));
		root.click("Confirm restore");
		await vi.waitFor(() => expect(root.content()).toContain("could not verify"));
		canRestore.mockReturnValueOnce(true).mockReturnValueOnce(false);
		root.click("Confirm restore");
		await vi.waitFor(() => expect(root.content()).toContain("Finish syncing"));
		expect(restore).not.toHaveBeenCalled();
	});

	it("closing history during download prevents a late local restore", async () => {
		const { root, modal, store, restore } = await openHistory();
		root.click("Restore as a copy");
		root.click("Confirm restore");
		expect(store.getBlob).toHaveBeenCalledTimes(1);
		const controls = root.all("fieldset")[0];
		modal.onClose();
		await vi.waitFor(() => expect(controls).toHaveProperty("disabled", false));
		expect(restore).not.toHaveBeenCalled();
		expect(root.content()).toBe("");
	});
});
