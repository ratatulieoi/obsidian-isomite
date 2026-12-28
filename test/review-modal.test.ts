import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { type ReviewOptions, SyncReviewModal } from "../src/sync/review-modal";
import { textChanges, textPreviews } from "../src/sync/review-preview";
import type { SyncPlan, SyncPlanEntry } from "../src/sync/types";

import { ElementStub } from "./element-stub";

const encode = (value: string) => new TextEncoder().encode(value);
const file = (path: string, text: string) => ({ path, size: encode(text).length, contentHash: `hash-${text}` });
const upload = (path: string): SyncPlanEntry => ({ path, local: file(path, "new"), action: "upload", reason: "localCreated" });
const conflict = (path: string): SyncPlanEntry => ({
	path, remote: file(path, "remote"), action: "chooseDeleteOrEdit", reason: "deleteVsEdit",
	decision: { deletedOn: "local", editedOn: "remote" },
});

function review(entries: SyncPlanEntry[], options?: ReviewOptions, ruleChanges?: SyncPlan["ruleChanges"]) {
	const app = { vault: { configDir: ".vault-config" } } as App;
	const plan: SyncPlan = { entries, mode: "normal", baseRevisionId: "base", remoteRevisionId: "current", ruleChanges };
	const modal = new SyncReviewModal(app, plan, options);
	const root = new ElementStub("main");
	Object.assign(modal, { app, contentEl: root, titleEl: new ElementStub("h1"), open: () => modal.onOpen(), close: () => modal.onClose() });
	return { root, result: modal.openAndWait() };
}

describe("sync review", () => {
	it("reveals and focuses the first unresolved decision even on another page hidden by search", async () => {
		const { root, result } = review([upload("last.md"), ...Array.from({ length: 26 }, (_, i) => conflict(`${i}.md`))]);
		expect(root.all("summary")).toHaveLength(25);
		expect(root.all("summary")[0].content()).toContain("Deleted on this device, edited in R2");
		expect(root.all("details")[0].open).toBe(true);
		const radios = root.all("input").filter(({ value }) => value === "edit");
		expect(radios[0].focused).toBe(true);
		for (const radio of radios) radio.dispatchEvent(new Event("change"));
		root.click("Next page");
		expect(root.all("summary")).toHaveLength(2);
		root.click("Previous page");
		expect(root.all("input").filter(({ checked }) => checked)).toHaveLength(25);
		const search = root.all("input")[0];
		search.value = "LAST";
		search.dispatchEvent(new Event("input"));
		expect(root.all("summary")).toHaveLength(1);
		root.click("Confirm and sync");
		expect(search.value).toBe("");
		const missing = root.all("input").find((input) => input.focused)!;
		expect(missing.attrs["aria-invalid"]).toBe("true");
		const error = root.all().find(({ attrs }) => attrs.id === missing.attrs["aria-describedby"])!;
		expect(error.attrs.role).toBe("alert");
		expect(error.text).toContain("25.md");
		missing.dispatchEvent(new Event("change"));
		expect(error.text).toBe("");
		expect(missing.attrs["aria-invalid"]).toBeUndefined();
		expect(root.content()).toContain("Downloads to this device: 26 (156 bytes)");
		root.click("Confirm and sync");
		expect(await result).toEqual({ approved: true, decisions: Array.from({ length: 26 }, (_, i) => ({ path: `${i}.md`, winner: "edit" })) });
	});

	it("distinguishes deletions, replacements, conflict copies and changes to shared rules", async () => {
		const localEdit: SyncPlanEntry = {
			...upload("edited.md"), action: "chooseDeleteOrEdit", reason: "deleteVsEdit",
			decision: { deletedOn: "remote", editedOn: "local" },
		};
		const { root, result } = review([
			upload("routine.md"), upload("Private/file.md"),
			{ ...upload("old.md"), reason: "remoteChanged", action: "download", remote: file("old.md", "remote") },
			{ ...upload("a.md"), reason: "bothChanged", action: "keepBoth", remote: file("a.md", "was"), conflictCopyPath: "Copy.md" },
			{ ...upload("trash.md"), reason: "remoteDeleted", action: "deleteLocal" }, localEdit,
		], {}, {
			added: ["Archive/**"], removed: ["Private/**"], concurrent: true,
			includedPaths: ["Private/file.md"], excludedPaths: ["Archive/file.md"],
		});
		const headings = root.all("summary").map((heading) => heading.content());
		expect(headings[0]).toContain("Deleted in R2, edited on this device");
		expect(headings[1]).toContain("Move to this device's trash");
		expect(headings[2]).toContain("Replace this device's file with the R2 version");
		expect(headings[4]).toContain("Newly included · Upload to R2");
		expect(headings[5]).toContain("Newly excluded, no deletion");
		expect(headings[6]).toContain("routine.md");
		expect(root.content()).toContain("Copy.md");
		expect(root.content()).toContain("This device: 3 bytes · R2: 6 bytes");
		expect(root.content()).toContain("rules this device has not confirmed");
		expect(root.all("details")[4].content()).toContain("Private/**");
		expect(root.all("details")[5].content()).toContain("Archive/**");
		root.all("input").find(({ value }) => value === "delete")!.dispatchEvent(new Event("change"));
		expect(root.content()).toContain("Move to local trash: 2");
		root.click("Cancel");
		expect(await result).toEqual({ approved: false, decisions: [] });
	});

	it("loads the two sources by path and hash only on demand and compares each to the merge", async () => {
		const readLocal = vi.fn(async () => encode("new"));
		const readRemote = vi.fn(async () => encode("old"));
		const abort = new AbortController();
		const { root, result } = review([{
			...upload("A.md"), remote: file("A.md", "old"), action: "mergeText", reason: "bothChanged", resolvedContent: encode("merged"),
		}], { readLocal, readRemote, signal: abort.signal });
		expect(readLocal).not.toHaveBeenCalled();
		expect(readRemote).not.toHaveBeenCalled();
		expect(root.content()).toContain("Uploads to R2: 1 (6 bytes)");
		root.click("Preview text");
		await vi.waitFor(() => expect(root.all("textarea")).toHaveLength(5));
		expect(readLocal).toHaveBeenCalledWith("A.md");
		expect(readRemote).toHaveBeenCalledWith("hash-old");
		expect(root.all("textarea").map((field) => field.value)).toEqual([
			expect.stringContaining("- new\n+ merged"), expect.stringContaining("- old\n+ merged"), "merged", "new", "old",
		]);
		root.click("Hide preview");
		expect(root.all("textarea")).toHaveLength(0);
		abort.abort();
		expect(await result).toEqual({ approved: false, decisions: [] });
	});

	it("shows upload differences from the R2 destination to the local source", async () => {
		const previews = await textPreviews({ ...upload("a"), remote: file("a", "old") }, {
			readLocal: async () => encode("new"), readRemote: async () => encode("old"),
		});
		expect(previews[0].text).toContain("- old\n+ new");
		expect(textChanges("a\n".repeat(1500), "a\n".repeat(1499) + "b")).toContain("First difference at line 1500");
	});

	it("skips oversized reads and keeps binary data and raw errors out of previews", async () => {
		const readRemote = vi.fn(async () => { throw new Error("private error"); });
		const entry = { ...upload("a"), remote: { ...file("a", ""), size: 10_000_000 } };
		const previews = await textPreviews(entry, { readLocal: async () => new Uint8Array(3), readRemote });
		expect(readRemote).not.toHaveBeenCalled();
		expect(previews[0].error).toContain("not UTF-8 text");
		expect(previews[1].error).toContain("limited");
		entry.remote.size = 1;
		const failed = await textPreviews(entry, { readRemote });
		expect(failed[0].error).toContain("Could not read");
		expect(failed[0].error).not.toContain("private error");
	});
});
