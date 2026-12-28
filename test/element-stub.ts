// Only the DOM methods the modal uses. Events exercise the actual review callbacks.
export class ElementStub extends EventTarget {
	children: ElementStub[] = [];
	focused = false;
	isConnected = true;
	open = false;
	checked = false;
	value: string;
	text: string;
	attrs: NonNullable<DomElementInfo["attr"]>;
	constructor(readonly tag: string, info: DomElementInfo = {}) {
		super();
		this.attrs = info.attr ?? {};
		this.text = typeof info.text === "string" ? info.text : "";
		this.value = info.value ?? "";
	}
	private child(tag: string, info?: DomElementInfo) {
		const child = new ElementStub(tag, info);
		this.children.push(child);
		return child;
	}
	createEl(tag: string, info?: DomElementInfo) { return this.child(tag, info); }
	createDiv(info?: DomElementInfo) { return this.child("div", info); }
	createSpan(info?: DomElementInfo) { return this.child("span", info); }
	setText(text: string) { this.text = text; }
	setAttr(name: string, value: string) { this.attrs[name] = value; }
	removeAttribute(name: string) { delete this.attrs[name]; }
	focus() { this.focused = true; }
	hasChildNodes() { return !!this.children.length; }
	empty() {
		for (const child of this.all()) child.isConnected = false;
		this.children = [];
	}
	all(tag?: string): ElementStub[] {
		return this.children.flatMap((child) => [child, ...child.all()]).filter((child) => !tag || child.tag === tag);
	}
	content(): string { return [this.text, ...this.all().map((element) => element.text)].join(" "); }
	click(text: string) { this.all("button").find((button) => button.text === text)!.dispatchEvent(new Event("click")); }
}
