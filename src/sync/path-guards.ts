export class VaultPathError extends Error {}

export interface PathCollision {
	type: "case" | "fileFolder";
	paths: string[];
}

const DEVICE_NAME = /(?:^|\/)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|\/|$)/i;
const NON_PORTABLE = /[<>:"|?*]/g;

const MAX_NAME_BYTES = 255;
const utf8 = new TextEncoder();

function fits(name: string): boolean {
	return name.length <= MAX_NAME_BYTES / 3 || utf8.encode(name).length <= MAX_NAME_BYTES;
}

function prefixWithin(name: string, limit: number): string {
	let prefix = "";
	for (const character of name) {
		limit -= utf8.encode(character).length;
		if (limit < 0) break;
		prefix += character;
	}
	return prefix;
}

/** Shorten only generated names. Keep the distinguishing suffix intact even
 * when two long names share the same prefix. Never split a Unicode character. */
export function copyPath(path: string, label: string, number = 1): string {
	const start = path.lastIndexOf("/") + 1;
	const dot = path.lastIndexOf(".");
	const suffix = ` (${label})${number === 1 ? "" : ` ${number}`}`;
	const budget = MAX_NAME_BYTES - utf8.encode(suffix).length;
	let extension = dot > start ? path.slice(dot) : "";
	if (utf8.encode(extension).length > budget - 4) extension = "";
	const stem = path.slice(start, path.length - extension.length);
	const prefix = prefixWithin(stem, budget - utf8.encode(extension).length);
	const copy = path.slice(0, start) + prefix + suffix + extension;
	assertSafePath(copy);
	return copy;
}

function isMetadataPath(path: string): boolean {
	return typeof path === "string" && path === path.normalize("NFC") && !/^[a-z]:/i.test(path) &&
		!/[\p{Cc}\p{Cs}\\]/u.test(path) &&
		path.split("/").every((part) => part && part.trim() === part && !part.endsWith("."));
}

/** Older snapshots may name files that cannot be opened safely on every device. */
export function assertMetadataPath(path: string): void {
	if (!isMetadataPath(path)) throw new VaultPathError(`Unsafe vault path: ${JSON.stringify(path)}`);
}

export function isPortablePath(path: string): boolean {
	return isMetadataPath(path) && path.search(NON_PORTABLE) === -1 && !DEVICE_NAME.test(path) && path.split("/").every(fits);
}

/** Never rewrite an untrusted path: the rewritten name might identify a different file. */
export function assertSafePath(path: string): void {
	if (!isPortablePath(path)) throw new VaultPathError(`Unsafe vault path: ${JSON.stringify(path)}`);
}

/** Only for manual restore-as-copy, where the destination must be a new file. */
export function restoredFilename(path: string): string {
	assertMetadataPath(path);
	const name = path.slice(path.lastIndexOf("/") + 1).replace(NON_PORTABLE, "_");
	const safe = DEVICE_NAME.test(name) ? `_${name}` : name;
	const copy = fits(safe) ? safe : prefixWithin(safe, MAX_NAME_BYTES - 1) + "_";
	assertSafePath(copy);
	return copy;
}

function uniquePaths(files: Array<{ path: string }>): Set<string> {
	const paths = new Set<string>();
	for (const { path } of files) {
		assertSafePath(path);
		if (paths.has(path)) throw new VaultPathError(`Duplicate path collision: ${path}`);
		paths.add(path);
	}
	return paths;
}

/** The upper-case pass also unifies lower-case variants such as Greek final sigma. */
export function foldPath(path: string): string {
	return path.toLowerCase().toUpperCase().normalize("NFC");
}

/** Include implicit folders: A/x and a/y disagree about the spelling of their parent. */
function collisionsIn(paths: Set<string>): PathCollision[] {
	const collisions: PathCollision[] = [];
	const spellings = new Map<string, string[]>();
	function register(path: string, child?: string): void {
		const key = foldPath(path);
		const group = spellings.get(key);
		if (!group) spellings.set(key, [path]);
		else if (child && paths.has(group[0])) collisions.push({ type: "fileFolder", paths: [group[0], child] });
		else if (!group.includes(path)) group.push(path);
	}

	// Register files first so a folder can never hide a conflicting file.
	for (const path of paths) register(path);
	for (const path of paths) {
		for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
			register(path.slice(0, slash), path);
		}
	}
	for (const group of spellings.values()) {
		if (group.length > 1) collisions.push({ type: "case", paths: group.sort() });
	}
	return collisions;
}

export function findPathCollisions(files: Array<{ path: string }>): PathCollision[] {
	return collisionsIn(uniquePaths(files));
}

export function assertNoPathCollisions(files: Array<{ path: string }>): void {
	assertSafeTransition([], files);
}

/** Old and new names must be able to coexist until all local operations have finished. */
export function assertSafeTransition(current: Array<{ path: string }>, target: Array<{ path: string }>): void {
	const paths = uniquePaths(current);
	for (const path of uniquePaths(target)) paths.add(path);
	const first = collisionsIn(paths)[0];
	if (first) {
		throw new VaultPathError(`${first.type === "case" ? "Filename case" : "File/folder"} collision: ${first.paths.join(" ↔ ")}`);
	}
}
