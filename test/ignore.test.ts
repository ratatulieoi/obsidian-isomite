import { describe, expect, it } from "vitest";
import { createIgnoreMatcher, DEFAULT_SCOPE_PATTERNS, isIgnoredPath, reconcileRules, SCOPE_GROUPS, validateIgnorePatterns, WIRE_CONFIG } from "../src/sync/ignore";

const CONFIG_DIR = ".vault-config";
const ignored = (path: string, patterns: string[] = []) => isIgnoredPath(path, patterns, CONFIG_DIR);

describe("sync ignores", () => {
	it("excludes fixed risky paths", () => {
		expect(ignored(".git/objects/abc")).toBe(true);
		expect(ignored(".trash/Old.md")).toBe(true);
		expect(ignored(".vault-config/workspace-mobile.json")).toBe(true);
		expect(ignored(".vault-config/plugins/isomite/data.json")).toBe(true);
		expect(ignored(".isomite-backups/vault.zip")).toBe(true);
	});

	it("always excludes the installed plugin and its shared path, even with all categories enabled", () => {
		const actual = CONFIG_DIR + "/plugins/Custom [Install]";
		const matcher = createIgnoreMatcher([], CONFIG_DIR, actual);
		for (const root of [actual, WIRE_CONFIG + "/plugins/custom [install]", CONFIG_DIR + "/plugins/isomite", WIRE_CONFIG + "/plugins/isomite"]) {
			expect(matcher.skipsFolder(root), root).toBe(true);
			expect(matcher.matches(root + "/main.js"), root).toBe(true);
			expect(isIgnoredPath("Archive/" + root.toUpperCase() + "/data.json", [], CONFIG_DIR, actual), root).toBe(true);
		}
		expect(matcher.matches(actual + "-other/data.json")).toBe(false);
		expect(matcher.matches(CONFIG_DIR + "/plugins/Custom I/data.json")).toBe(false);
		expect(isIgnoredPath(actual + "/data.json", [], CONFIG_DIR, actual.replace(/\//g, "\\") + "\\")).toBe(true);
	});

	it("still includes Obsidian settings and other plugins", () => {
		expect(ignored(".vault-config/app.json")).toBe(false);
		expect(ignored(".vault-config/plugins/calendar/main.js")).toBe(false);
		expect(ignored(".hidden-note.md")).toBe(false);
	});

	it("applies normalized global patterns", () => {
		const patterns = validateIgnorePatterns(["Private/**", "Private/**", "cache/*.bin"]);
		expect(patterns).toEqual(["Private/**", "cache/*.bin"]);
		expect(ignored("Private/key.md", patterns)).toBe(true);
		expect(ignored("Notes/key.md", patterns)).toBe(false);
	});

	it("only prunes directories known to be entirely excluded", () => {
		const matcher = createIgnoreMatcher(["**/p*"], CONFIG_DIR);
		expect(matcher.skipsFolder("Notes")).toBe(false);
		expect(matcher.matches("Notes/plan.md")).toBe(true);
		expect(matcher.matches("Notes/Weekly.md")).toBe(false);
	});

	it("keeps settings, secrets, plugin data and code separate in custom config folders", () => {
		const paths = [".vault-config/app.json", ".vault-config/plugins/a/data.json", ".vault-config/plugins/a/main.js", ".hidden/Note.md"];
		for (const [index, group] of SCOPE_GROUPS.entries()) {
			const rules = DEFAULT_SCOPE_PATTERNS.filter((pattern) => !group.patterns.includes(pattern));
			expect(paths.filter((path) => !ignored(path, rules))).toEqual([paths[index]]);
		}
		expect(ignored(".vault-config/secrets.json", [])).toBe(true);
		expect(ignored("Notes/A.md", DEFAULT_SCOPE_PATTERNS)).toBe(false);
		expect(ignored(".vault-config/plugins/b/nested/db.sqlite", DEFAULT_SCOPE_PATTERNS)).toBe(true);
	});

	it("keeps nested vault credentials, plugin code and nested dotfiles out of the default scope", () => {
		for (const path of [`Archive/${WIRE_CONFIG}/secrets.json`, `Archive/${WIRE_CONFIG}/plugins/isomite/data.json`,
			`Archive/${WIRE_CONFIG}/plugins/foo/main.js`, "Archive/.vault-config/app.json", "A/B/.env"]) {
			expect(ignored(path, DEFAULT_SCOPE_PATTERNS)).toBe(true);
		}
	});

	it("protects credentials in other devices' config folders and archived vaults", () => {
		const everything = createIgnoreMatcher([], CONFIG_DIR, CONFIG_DIR + "/plugins/custom");
		for (const path of [".obsidian-mobile/plugins/isomite/data.json", ".other/plugins/custom/previous-settings.json",
			"Archive/.vault-config/secrets.json", ".obsidian-mobile/secret.json", "Archived/.other/secrets/key",
			"Archive/.obsidian-mobile/workspace-mobile.json", "Older/Config/Plugins/Isomite/main.js"]) {
			expect(everything.matches(path), path).toBe(true);
		}
		const hidden = createIgnoreMatcher(SCOPE_GROUPS.slice(0, 3).flatMap(group => group.patterns), CONFIG_DIR);
		expect(hidden.matches(".obsidian-mobile/app.json")).toBe(true);
		expect(hidden.matches(".other/plugins/other/data.json")).toBe(true);
		expect(hidden.matches("Archive/.vault-config/plugins/test/main.js")).toBe(true);
		expect(hidden.matches(".notes/page.md")).toBe(false);
		expect(everything.matches("Notes/secrets.json")).toBe(false);
	});

	it("rebases drafts instead of dropping another device's exclusions", () => {
		expect(reconcileRules(["Private/**"], [], ["Archive/**"])).toEqual(["Archive/**", "Private/**"]);
		expect(reconcileRules(["Private/**", "Other/**"], ["Private/**"], [])).toEqual(["Other/**"]);
	});

	it("does not enable executable plugin files through a case variant of settings or data", () => {
		for (const index of [0, 1, 3]) {
			const rules = DEFAULT_SCOPE_PATTERNS.filter((pattern) => !SCOPE_GROUPS[index].patterns.includes(pattern));
			for (const path of [".vault-config/Plugins/foo/main.js", ".vault-config/plugins/foo/MAIN.JS", ".VAULT-CONFIG/plugins/foo/main.js"]) {
				expect(ignored(path, rules), path).toBe(true);
			}
		}
	});

	it("rejects traversal patterns", () => {
		expect(() => validateIgnorePatterns(["../outside/**"])).toThrow("Unsafe ignore pattern");
	});
});
