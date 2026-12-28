// The published Obsidian package contains types only. Host behavior is supplied by each fixture.
export class Plugin {}
export class PluginSettingTab {}
export class Modal {}
export class Setting {}
export function normalizePath(path: string): string { return path; }
export function setIcon(): void {}
export class Notice {
	static messages: string[] = [];
	containerEl = { setAttribute() {} };
	constructor(message: string) { Notice.messages.push(message); }
	setMessage(): void {}
	hide(): void {}
}
export function requestUrl(): never { throw new Error("No network transport configured for this test."); }
