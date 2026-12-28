import { AbstractInputSuggest, type App, type Setting, type SettingDefinitionPage, setIcon } from "obsidian";
import { escape, Minimatch, unescape } from "minimatch";
import type IsomitePlugin from "../main";
import type { IsomiteSettings, SettingsPatch } from "./settings";
import { createIgnoreMatcher, exclusionName, EXCLUSION_PRESETS, sameRules, SCOPE_GROUPS, validateIgnorePatterns, WIRE_CONFIG } from "./sync/ignore";
import { isPortablePath } from "./sync/path-guards";
import { SetupError } from "./util/failures";

const ruleTypes = { folder: "Folder", file: "File", extension: "File type", pattern: "Pattern" };
const examples = { folder: "Private notes", file: "Inbox/Draft.md", extension: "zip", pattern: "Archive/**/*.pdf" };
type RuleType = keyof typeof ruleTypes;

export function customRules(rules: string[]): string[] {
	return rules.filter(rule => !exclusionName(rule));
}

export function rulePatch(current: Readonly<IsomiteSettings>, next: string[]): Partial<IsomiteSettings> | undefined {
	if (sameRules(current.customIgnorePatterns, next)) return;
	const confirmed = current.confirmedIgnorePatterns;
	return { customIgnorePatterns: next.sort(), ignorePatternsDirty: !confirmed || !sameRules(confirmed, next) };
}

export function replaceCustomRules(previous: string[], rules: string[]): SettingsPatch {
	return current => {
		if (!sameRules(previous, customRules(current.customIgnorePatterns))) {
			throw new SetupError("Exclusions changed. Check the current list and try again.");
		}
		return rulePatch(current, [...current.customIgnorePatterns.filter(exclusionName), ...rules]);
	};
}

const literalOptions = { windowsPathsNoEscape: true, magicalBraces: true };
const literalGlob = (path: string) => escape(path, literalOptions).replace(/^!/, "@(!)");

/** Only label a saved pattern as a literal if the builder can reproduce it exactly. */
function describeRule(pattern: string) {
	const extension = /^\*\*\/\*\.([\p{L}\p{N}_.+-]+)$/u.exec(pattern);
	if (extension) return { type: "File type", icon: "file-type", label: "." + extension[1] };
	const folder = pattern.endsWith("/**");
	const glob = folder ? pattern.slice(0, -3) : pattern;
	const path = unescape(glob, literalOptions).replace(/^@\(!\)/, "!");
	if (isPortablePath(path) && literalGlob(path) === glob) {
		return { type: folder ? "Folder" : "File", icon: folder ? "folder" : "file", label: path };
	}
	return { type: "Pattern", icon: "asterisk", label: pattern };
}

function ruleFor(type: RuleType, raw: string): string {
	const path = raw.trim().normalize("NFC").replace(/\\/g, "/");
	if (!path) throw new SetupError("Enter a file, folder, file type or pattern.");
	if (type === "extension") {
		const extension = path.replace(/^\*?\./, "");
		if (!/^[\p{L}\p{N}_+-]+(?:\.[\p{L}\p{N}_+-]+)*$/u.test(extension)) throw new SetupError("Enter a file type, such as zip or tar.gz.");
		return `**/*.${extension}`;
	}
	if (type === "pattern") {
		if (path.startsWith("!")) throw new SetupError("Use an exclusion without a leading !. It can exclude every other file.");
		if (path.endsWith("/")) throw new SetupError("End the pattern with /** to exclude a folder.");
		return path;
	}
	const literal = type === "folder" ? path.replace(/\/+$/, "") : path;
	if (!isPortablePath(literal)) throw new SetupError("Enter a vault path without wildcards, or choose Pattern.");
	// Existing clients treat backslashes as separators. Use bracket escapes for literal names.
	const glob = literalGlob(literal);
	if (!new Minimatch(glob, { dot: true, nocomment: true, platform: "linux" }).match(literal)) {
		throw new SetupError("This name needs a custom pattern. Use Check a path to verify it.");
	}
	return type === "folder" ? `${glob}/**` : glob;
}

export function validateCustomRules(lines: string[]): string[] {
	const rules = validateIgnorePatterns(lines);
	for (const rule of rules) {
		const name = exclusionName(rule);
		if (name) throw new SetupError(`Use the ${name} switch instead.`);
		try {
			new Minimatch(rule, { dot: true, nocomment: true, platform: "linux" });
		} catch {
			throw new SetupError("Invalid pattern. Check the spelling and length.");
		}
	}
	return rules;
}

function suggestPaths(app: App, field: HTMLInputElement, type: () => RuleType) {
	class VaultPaths extends AbstractInputSuggest<string> {
		getSuggestions(query: string): string[] {
			const kind = type();
			if (kind !== "folder" && kind !== "file") return [];
			const entries = kind === "folder" ? app.vault.getAllFolders() : app.vault.getFiles();
			const term = query.toLowerCase();
			const results: string[] = [];
			for (const { path } of entries) {
				if (path.toLowerCase().includes(term)) results.push(path);
				if (results.length === 12) break;
			}
			return results;
		}
		renderSuggestion(path: string, el: HTMLElement): void { el.setText(path); }
	}
	const picker = new VaultPaths(app, field);
	picker.onSelect(path => {
		picker.setValue(path);
		field.dispatchEvent(new Event("input", { bubbles: true }));
		picker.close();
	});
	return () => picker.close();
}

/** Only scope drafts are saved here. The sync review publishes them to other devices. */
export function scopePages(plugin: IsomitePlugin, options: {
	locked: () => boolean;
	refresh: () => void;
	path: string;
	onPath: (path: string) => void;
	bulk: (setting: Setting) => void;
}): SettingDefinitionPage[] {
	const { locked, refresh } = options;
	const { settings, app } = plugin;
	const rules = settings.customIgnorePatterns;
	const custom = customRules(rules);
	const enabled = EXCLUSION_PRESETS.filter(item => rules.includes(item.pattern)).length;
	const recommended = (current: Readonly<IsomiteSettings>) => {
		const next = new Set(current.customIgnorePatterns);
		for (const { pattern } of EXCLUSION_PRESETS) next.add(pattern);
		return rulePatch(current, [...next]);
	};
	const optional = SCOPE_GROUPS.filter(group => group.patterns.every(pattern => !rules.includes(pattern)));
	const save = async (setting: Setting, patch: SettingsPatch) => {
		if (locked()) return;
		setting.setDisabled(true);
		try {
			await plugin.saveSettings(patch);
			refresh();
		} catch (error) {
			setting.setDisabled(false).setErrorMessage(error instanceof SetupError ? error.message : "Couldn't save exclusions. Check vault write access.");
			setting.errorEl?.setAttr("role", "alert");
		}
	};
	const shared = {
		type: "group" as const, cls: "isomite-settings isomite-hint",
		items: [{
			name: "Shared by all devices", desc: "Update every device first. Review changes in Sync. Excluding files keeps existing copies.",
		}, {
			name: "Sync to load the current rules before editing.", visible: () => !plugin.isSyncBusy() && !plugin.canEditRules(),
		}, {
			name: "Changes waiting for review", visible: () => plugin.settings.ignorePatternsDirty,
		}],
	};
	const preview = (setting: Setting) => {
		const input = setting.controlEl.createEl("input", { type: "text", placeholder: "Folder/Note.md", attr: { "aria-label": "Check a path" } });
		const result = setting.descEl;
		result.setAttr("role", "status");
		const matcher = createIgnoreMatcher(rules, app.vault.configDir, plugin.manifest.dir);
		input.value = options.path;
		const check = () => {
			options.onPath(input.value);
			const path = input.value.trim().normalize("NFC").replace(/\\/g, "/");
			const reason = matcher.exclusion(path);
			result.setText(!path ? "See if a file would sync. No files are read." : reason ? `Excluded · ${reason}` :
				isPortablePath(path) ? "Included by these rules" : "Skipped · Use a portable file path.");
		};
		check();
		input.addEventListener("input", check);
		return suggestPaths(app, input, () => "file");
	};
	const builder = (setting: Setting) => {
		setting.setClass("isomite-rule-editor");
		const form = setting.controlEl.createEl("form");
		const type = form.createEl("select", { cls: "dropdown", attr: { "aria-label": "Rule type" } });
		for (const [value, text] of Object.entries(ruleTypes)) type.createEl("option", { value, text });
		const input = form.createEl("input", { type: "text", placeholder: examples.folder, attr: { "aria-label": "Path or pattern" } });
		input.spellcheck = false;
		const add = form.createEl("button", { type: "submit", text: "Add" });
		const kind = () => type.value as RuleType;
		type.addEventListener("change", () => {
			input.placeholder = examples[kind()];
			input.value = "";
			setting.setErrorMessage(null);
			input.focus();
		});
		input.addEventListener("input", () => { setting.setErrorMessage(null); });
		form.addEventListener("submit", event => {
			event.preventDefault();
			if (locked() || add.disabled) return;
			try {
				const rule = ruleFor(kind(), input.value);
				if (rules.includes(rule)) throw new SetupError("This rule already exists.");
				const updated = [...custom, ...validateCustomRules([rule])];
				add.disabled = true;
				void save(setting, replaceCustomRules(custom, updated)).finally(() => { add.disabled = false; });
			} catch (error) {
				setting.setErrorMessage(error instanceof SetupError ? error.message : "Use a path inside the vault, without / at the start or .. in the path.");
				setting.errorEl?.setAttr("role", "alert");
				input.focus();
			}
		});
		type.disabled = input.disabled = add.disabled = locked();
		return suggestPaths(app, input, kind);
	};
	return [
		{
			type: "page", name: "What to sync",
			desc: optional.length ? `Notes, attachments and ${optional.length} optional ${optional.length === 1 ? "group" : "groups"}` : "Notes and attachments. Choose optional settings and plugins.",
			items: [shared, {
				type: "group", cls: "isomite-settings", heading: "Also include",
				items: SCOPE_GROUPS.map((group, index) => {
					const omitted = group.patterns.filter(pattern => rules.includes(pattern)).length;
					return {
						name: group.name, desc: omitted && omitted !== group.patterns.length ? "Partly excluded. Toggle on and off to exclude the whole group." : group.description,
						control: { type: "toggle", key: `scope:${index}`, disabled: locked },
					};
				}),
			}, { name: "Exclusions take priority", desc: "Check Advanced exclusions if a file is missing." }],
		},
		{
			type: "page", name: "Advanced exclusions",
			desc: `${enabled} of ${EXCLUSION_PRESETS.length} presets · ${custom.length} custom ${custom.length === 1 ? "rule" : "rules"}`,
			items: [shared, {
				type: "group", cls: "isomite-settings", items: [
					{ name: "Always local", desc: ".git, .trash, workspace files, Obsidian secrets, Isomite settings and backups.", render: setting => {
						setIcon(setting.controlEl.createSpan({ cls: "isomite-lock", attr: { "aria-hidden": true } }), "lock-keyhole");
					} },
					{ name: "Check a path", desc: "See if a file would sync. No files are read.", render: preview },
				],
			}, {
				type: "group", cls: "isomite-settings", heading: "Exclude from sync",
				items: [
					{
						name: "Recommended exclusions", desc: "Enable all presets without removing your rules.",
						visible: () => enabled < EXCLUSION_PRESETS.length,
						render: setting => {
							setting.addButton(button => button.setButtonText("Use recommended").setDisabled(locked()).onClick(() => save(setting, recommended)));
						},
					},
					...EXCLUSION_PRESETS.map(({ name, description, pattern }, index) => ({
						name, desc: pattern.startsWith(WIRE_CONFIG + "/") ? pattern.replace(WIRE_CONFIG, app.vault.configDir) + " · " + description : description,
						aliases: [pattern], control: { type: "toggle" as const, key: `exclude:${index}`, disabled: locked },
					})),
				],
			}, {
				type: "group", cls: "isomite-settings isomite-custom", heading: "Custom exclusions",
				items: [{ name: "Add a rule", desc: "Match uppercase and lowercase exactly. Choose Pattern for wildcards.", render: builder },
					...custom.map(pattern => ({ name: `Rule: ${pattern}`, searchable: false, render: (setting: Setting) => {
						const { type, label, icon } = describeRule(pattern);
						setting.setClass("isomite-custom-rule").setName(label).setDesc(type);
						const glyph = setting.nameEl.createSpan({ attr: { "aria-hidden": true } });
						setIcon(glyph, icon);
						setting.nameEl.prepend(glyph);
						setting.addButton(button => {
							button.setIcon("x").setTooltip(`Remove ${pattern}`).setDisabled(locked());
							button.buttonEl.setAttr("aria-label", `Remove ${pattern}`);
							button.onClick(() => save(setting, replaceCustomRules(custom, custom.filter(item => item !== pattern))));
						});
					} })),
					{ name: "Edit patterns as text", aliases: ["glob", "ignore patterns"], render: options.bulk },
				],
			}],
		},
	];
}
