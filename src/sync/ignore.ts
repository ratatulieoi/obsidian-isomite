import { Minimatch } from "minimatch";

// Shared rule syntax uses the standard config name. Map the actual per-device
// config directory below; never use the wire name to locate files on disk.
export const WIRE_CONFIG = `.obsidian`;
export const SCOPE_GROUPS = [
	{
		name: "Obsidian settings",
		description: "Preferences, themes and snippets. Exclusions still apply.",
		patterns: [`${WIRE_CONFIG}/!(plugins)`, `${WIRE_CONFIG}/!(plugins)/**`],
	},
	{
		name: "Plugin settings and data",
		description: "May contain other plugins' passwords or tokens.",
		patterns: [`${WIRE_CONFIG}/plugins/*`, `${WIRE_CONFIG}/plugins/*/!(manifest.json|styles.css|*.js|*.cjs|*.mjs|*.wasm)`,
			`${WIRE_CONFIG}/plugins/*/*/**/!(*.js|*.cjs|*.mjs|*.wasm)`],
	},
	{
		name: "Plugin code",
		description: "Includes executable files. Only enable on trusted devices.",
		patterns: [`${WIRE_CONFIG}/plugins/**/*.{js,cjs,mjs,wasm}`, `${WIRE_CONFIG}/plugins/*/{manifest.json,styles.css}`],
	},
	{
		name: "Hidden files and folders",
		description: "Dotfiles outside Obsidian settings. Check for secrets first.",
		patterns: [".!(obsidian)", ".!(obsidian)/**", "*/**/.*", "*/**/.*/**"],
	},
];

// Store presets as ordinary shared globs. Never replace a published rule set on upgrade.
const cacheFolders = ["node_modules", "__pycache__", ".cache"];
const cachePattern = `**/{${cacheFolders.join(",")}}/**`;
export const EXCLUSION_PRESETS = [
	{ name: "Obsidian appearance", description: "Keep theme and font choices local.", pattern: `${WIRE_CONFIG}/appearance.json` },
	{ name: "System files", description: "Finder and Windows metadata, such as .DS_Store and Thumbs.db.", pattern: "**/{.DS_Store,Thumbs.db,desktop.ini,._*}" },
	{ name: "Temporary files", description: "Editor swap files, temporary copies and unfinished downloads.", pattern: "**/{*.tmp,*.swp,*.swo,*~,~$*,*.crdownload,*.part}" },
	{ name: "Local credentials", description: "Environment files, registry tokens and common SSH keys.", pattern: "**/{.env,.env.*,.npmrc,.netrc,id_rsa,id_ed25519,id_ecdsa,id_dsa}" },
	{ name: "Caches and dependencies", description: cacheFolders.join(", "), pattern: cachePattern },
];
const names = new Map<string, string>();
for (const { patterns, name } of SCOPE_GROUPS) {
	for (const pattern of patterns) names.set(pattern, name);
}
for (const { pattern, name } of EXCLUSION_PRESETS) names.set(pattern, name);
export const DEFAULT_SCOPE_PATTERNS = [...names.keys()].sort();

export function exclusionName(pattern: string): string | undefined {
	return names.get(pattern);
}

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").normalize("NFC").replace(/^\/+/, "");
}

export function createIgnoreMatcher(patterns: string[], configDir: string, pluginDir?: string) {
	const config = normalizePath(configDir).replace(/\/+$/, "").toLowerCase();
	const fixed = [".git", ".trash", ".isomite-backups", "plugins/isomite"];
	// Match installations by path segment, including in other devices' config
	// directories and old vault copies. Installation names are not globs.
	const installed = pluginDir && normalizePath(pluginDir).replace(/\/+$/, "").toLowerCase();
	if (installed) fixed.push(installed.startsWith(config + "/plugins/") ? installed.slice(config.length + 1) : installed);
	const protectedRoot = (path: string) => fixed.find((root) =>
		path === root || path.startsWith(root + "/") || path.includes("/" + root + "/") || path.endsWith("/" + root));
	const skipCaches = patterns.includes(cachePattern);
	const globs = patterns.map((pattern) => {
		const name = exclusionName(pattern);
		const glob = (name ? pattern.toLowerCase() : pattern).replace(/\\/g, "/").normalize("NFC");
		const matcher = new Minimatch(glob, { dot: true, nocomment: true, platform: "linux" });
		return { pattern, name, matcher };
	});
	// Use exactly the same path handling for the settings preview and the scanner.
	const exclusion = (raw: string): string | undefined => {
		const path = normalizePath(raw);
		const lower = path.toLowerCase();
		const root = protectedRoot(lower);
		if (root) return "Always local: " + root;
		// Fold built-in categories, never user globs. Map the device's config folder.
		const scoped = lower.startsWith(config + "/") ? WIRE_CONFIG + lower.slice(config.length) : lower;
		if (/(?:^|\/)\.[^/]+\/(?:workspace[^/]*\.json|secrets?(?:\.json|\/.*)?)$/.test(scoped)) return "Workspace or secret file";
		// Enabling dotfiles alone must not opt into another device's plugin code or data.
		const other = /(?:^|\/)(?:\.obsidian[^/]*\/|\.[^/]+\/(?=plugins\/))(.+)$/.exec(scoped);
		const alternate = other && WIRE_CONFIG + "/" + other[1];
		for (const { pattern, name, matcher } of globs) {
			if (name ? matcher.match(scoped) || (alternate && alternate !== scoped && matcher.match(alternate)) : matcher.match(path)) {
				return name ?? pattern;
			}
		}
	};
	return {
		exclusion,
		matches: (path: string) => exclusion(path) !== undefined,
		skipsFolder(folder: string, collectExcluded = false): boolean {
			const path = normalizePath(folder).toLowerCase();
			// Only prune known subtrees. Scope review still needs excluded names.
			if (protectedRoot(path)) return true;
			if (!skipCaches || collectExcluded || path === config) return false;
			return cacheFolders.includes(path.slice(path.lastIndexOf("/") + 1));
		},
	};
}

export function isIgnoredPath(path: string, customPatterns: string[], configDir: string, pluginDir?: string): boolean {
	return createIgnoreMatcher(customPatterns, configDir, pluginDir).matches(path);
}

export function validateIgnorePatterns(patterns: string[]): string[] {
	const unique = new Set<string>();
	for (const raw of patterns) {
		const pattern = raw.trim().replace(/\\/g, "/").normalize("NFC");
		if (!pattern) continue;
		if (pattern.startsWith("/") || pattern.includes("..")) throw new Error(`Unsafe ignore pattern: ${raw}`);
		unique.add(pattern);
	}
	return [...unique].sort();
}

export function sameRules(left: string[], right: string[]): boolean {
	const sorted = [...right].sort();
	return left.length === right.length && [...left].sort().every((rule, i) => rule === sorted[i]);
}

/** Rebase only the edits the user made, never a stale snapshot of the entire rule set. */
export function reconcileRules(remote: string[], confirmed?: string[], draft?: string[]): string[] {
	if (!draft) return remote;
	const before = new Set(confirmed ?? []);
	const after = new Set(draft);
	const result = new Set(remote);
	for (const rule of before) if (!after.has(rule)) result.delete(rule);
	for (const rule of after) if (!before.has(rule)) result.add(rule);
	return [...result].sort();
}
