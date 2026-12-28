import { describe, expect, it } from "vitest";
import {
	assertMetadataPath, assertSafePath, assertSafeTransition, findPathCollisions, isPortablePath, restoredFilename, VaultPathError,
} from "../src/sync/path-guards";

const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe("vault-relative paths", () => {
	it.each([
		"", "/", "/root.md", "\\\\host\\share", "C:/file", "C:file", "folder\\file", "folder/", "a//b",
		".", "..", "./file", "a/../file", "a/./file", "folder./file", "a /file", "a/ file", "note.md ",
		"name\u0000.md", "bad\nname", "\ud800.md", "Cafe\u0301.md", "AUX/../Note.md", "/Daily/12:00.md",
	])("rejects ambiguous paths even in old metadata: %j", (path) => {
		expect(() => assertMetadataPath(path)).toThrow(VaultPathError);
		expect(isPortablePath(path)).toBe(false);
		expect(() => assertSafePath(path)).toThrow(VaultPathError);
		expect(() => restoredFilename(path)).toThrow(VaultPathError);
	});

	it.each([
		"Project/AUX.md", "Daily/12:00.md", "note.md:stream", "a*b", "a?b", 'a<>"|b', "CON/Note.md",
		"CON", "file/Nul.md", "aux .txt", "prn.md", "com1.log", "LPT².data", "CONOUT$",
	])("accepts %j only as metadata, never as a vault path", (path) => {
		expect(() => assertMetadataPath(path)).not.toThrow();
		expect(isPortablePath(path)).toBe(false);
		expect(() => assertSafePath(path)).toThrow(VaultPathError);
		expect(() => assertSafeTransition(files(path), [])).toThrow(VaultPathError);
		expect(() => assertSafeTransition([], files(path))).toThrow(VaultPathError);
	});

	it.each([
		["Project/AUX.md", "_AUX.md"], ["Daily/12:00.md", "12_00.md"], ["Drafts/aux .txt", "_aux .txt"],
		["CON/Café/今天 📝.md", "今天 📝.md"], ["Folder/LPT².data", "_LPT².data"], ['a<>"|b?*.md', "a____b__.md"],
	])("derives a portable basename for a manual copy of %j", (path, expected) => {
		const name = restoredFilename(path);
		expect(name).toBe(expected);
		expect(() => assertSafePath(`Restored/${name}`)).not.toThrow();
	});

	it("allows normalized Unicode names, dotfiles and internal punctuation", () => {
		for (const path of ["Café/今天 📝.md", ".config/plugins/A/data.json", "A..B/console [1].md"]) {
			expect(() => assertMetadataPath(path)).not.toThrow();
			expect(isPortablePath(path)).toBe(true);
			expect(() => assertSafePath(path)).not.toThrow();
		}
	});
});

describe("path collision guards", () => {
	it("finds case-insensitive collisions", () => {
		expect(findPathCollisions([{ path: "Note.md" }, { path: "note.md" }])).toContainEqual({
			type: "case",
			paths: ["Note.md", "note.md"],
		});
	});

	it("finds file/folder collisions", () => {
		expect(findPathCollisions([{ path: "Projects" }, { path: "Projects/Plan.md" }])).toContainEqual({
			type: "fileFolder",
			paths: ["Projects", "Projects/Plan.md"],
		});
	});

	it("detects a file used as a folder with different casing", () => {
		expect(findPathCollisions(files("projects", "Projects/Plan.md"))).toContainEqual({
			type: "fileFolder",
			paths: ["projects", "Projects/Plan.md"],
		});
	});

	it("detects differently spelled folders even when their children differ", () => {
		expect(findPathCollisions(files("A/Notes/One.md", "A/notes/Two.md"))).toContainEqual({
			type: "case",
			paths: ["A/Notes", "A/notes"],
		});
	});

	it("accepts normal nested files", () => {
		expect(findPathCollisions([{ path: "Projects/A.md" }, { path: "Projects/B.md" }])).toEqual([]);
	});
});

describe("path transitions", () => {
	it.each([
		["note.md", "Note.md"],
		["Notes/Old.md", "notes/New.md"],
		["Folder", "Folder/Child"],
		["A/Folder/Child", "A/folder"],
		["Σ.md", "ς.md"],
	])("blocks an unsafe transition from %s to %s", (current, target) => {
		expect(() => assertSafeTransition(files(current), files(target))).toThrow(/collision/i);
	});

	it("checks both sets independently before allowing shared exact paths", () => {
		for (const invalid of [files("a", "a"), files("a", "A"), files("../outside")]) {
			expect(() => assertSafeTransition(invalid, [])).toThrow(VaultPathError);
			expect(() => assertSafeTransition([], invalid)).toThrow(VaultPathError);
		}
		expect(() => assertSafeTransition(files("A", "B/old"), files("A", "B/new"))).not.toThrow();
	});
});
