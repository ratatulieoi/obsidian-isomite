import { Minimatch } from "minimatch";

// Shared rule syntax uses the standard config name. Map the actual per-device
// config directory below; never use the wire name to locate files on disk.
export const WIRE_CONFIG = `.obsidian`;
export const SCOPE_GROUPS = [
	{
		name: "Obsidian settings",
		description: "Include preferences, themes and snippets. Workspace and secret files stay local.",
		patterns: [`${WIRE_CONFIG}/!(plugins)`, `${WIRE_CONFIG}/!(plugins)/**`],
	},
	{
		name: "Plugin settings and data",
		description: "Other plugins may store credentials in these files. Only include trusted data.",
		patterns: [`${WIRE_CONFIG}/plugins/*`, `${WIRE_CONFIG}/plugins/*/!(manifest.json|styles.css|*.js|*.cjs|*.mjs|*.wasm)`,
			`${WIRE_CONFIG}/plugins/*/*/**/!(*.js|*.cjs|*.mjs|*.wasm)`],
	},
	{
		name: "Plugin code",
		description: "Include other plugins' executable files, manifests and styles. Only use with trusted devices.",
		patterns: [`${WIRE_CONFIG}/plugins/**/*.{js,cjs,mjs,wasm}`, `${WIRE_CONFIG}/plugins/*/{manifest.json,styles.css}`],
	},
	{
		name: "Hidden files and folders",
		description: "Include dotfiles outside Obsidian settings. Check for private keys and credentials first.",
		patterns: [".!(obsidian)", ".!(obsidian)/**", "*/**/.*", "*/**/.*/**"],
	},
];
export const DEFAULT_SCOPE_PATTERNS = SCOPE_GROUPS.flatMap((group) => group.patterns).sort();

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").normalize("NFC").replace(/^\/+/, "");
}

export function createIgnoreMatcher(patterns: string[], configDir: string, pluginDir?: string) {
	const config = normalizePath(configDir).replace(/\/+$/, "").toLowerCase();
	const fixed = [".git", ".trash", ".isomite-backups", "plugins/isomite"];
	// Match installations by path segment, including in other devices' config
	// directories and old vault copies. Installation names are not globs.
	const installed = pluginDir && normalizePath(pluginDir).replace(/\/+$/, "").toLowerCase();
	if (installed) fixed.push(installed.startsWith(`${config}/plugins/`) ? installed.slice(config.length + 1) : installed);
	const skipsFolder = (folder: string): boolean => {
		const path = normalizePath(folder).toLowerCase();
		return fixed.some((root) => path === root || path.startsWith(`${root}/`) || path.includes(`/${root}/`) || path.endsWith(`/${root}`));
	};
	const globs = patterns.map((pattern) => ({
		matcher: new Minimatch(pattern.replace(/\\/g, "/").normalize("NFC"), { dot: true, nocomment: true, platform: "linux" }),
		scope: DEFAULT_SCOPE_PATTERNS.includes(pattern),
	}));
	return {
		// Never prune a custom glob based on a made-up descendant filename.
		skipsFolder,
		matches(raw: string): boolean {
			const path = normalizePath(raw);
			if (skipsFolder(path)) return true;
			// A case-insensitive filesystem can load MAIN.JS or Plugins/ as plugin code.
			// Fold built-in categories, but keep user globs case-sensitive.
			const lower = path.toLowerCase();
			const scoped = lower.startsWith(`${config}/`) ? WIRE_CONFIG + lower.slice(config.length) : lower;
			if (/(?:^|\/)\.[^/]+\/(?:workspace[^/]*\.json|secrets?(?:\.json|\/.*)?)$/.test(scoped)) return true;
			// Opting into dotfiles alone must not opt into another device's
			// plugin code or data. Keep the original hidden-file rules as well.
			const other = /(?:^|\/)(?:\.obsidian[^/]*\/|\.[^/]+\/(?=plugins\/))(.+)$/.exec(scoped);
			const alternate = other && WIRE_CONFIG + "/" + other[1];
			return globs.some(({ matcher, scope }) => scope
				? matcher.match(scoped) || alternate && alternate !== scoped && matcher.match(alternate)
				: matcher.match(path));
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
