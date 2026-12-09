/**
 * The document editor (C273) in a real browser: the 48-construct round-trip fixture comes back byte
 * for byte untouched, an edit changes only the block it touches, front matter survives an edit,
 * stored pictures are shown through their reference, and the top bar answers a keyboard.
 */
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "@vitest/browser/context";
import { createMarkdownEditor, splitFrontMatter, type EditorLabels } from "./markdownEditor";
import cases from "./__fixtures__/documentRoundTrip.json";
import memo from "./__fixtures__/documentMemo.md?raw";

const labels: EditorLabels = {
	toolbar: "Formatting",
	more: "More formatting",
	imageUpload: "Upload a picture",
	imagePlaceholder: "Paste a link, or upload a picture",
	imageCaption: "Add a caption",
	placeholder: "Write here",
	paragraph: "Paragraph",
	heading: (level) => `Heading ${level}`,
	text: "Text",
	quote: "Quote",
	divider: "Divider",
	lists: "Lists",
	bulletList: "Bulleted list",
	orderedList: "Numbered list",
	taskList: "Checklist",
	advanced: "Insert",
	codeBlock: "Code block",
	table: "Table",
	image: "Image",
	inlineEquation: "Inline equation",
	equationBlock: "Equation block",
	bold: "Bold",
	italic: "Italic",
	strikethrough: "Strikethrough",
	code: "Code",
	link: "Link",
	linkConfirm: "Apply",
	linkPlaceholder: "Paste a link",
};

const roots: HTMLElement[] = [];
function mount() {
	const root = document.createElement("div");
	root.style.width = "800px";
	document.body.appendChild(root);
	roots.push(root);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0)) root.remove();
});

/** Types `text` right after `needle` with real key events (click there, End is not needed: the click lands at its end). */
async function typeAfter(root: HTMLElement, needle: string, text: string) {
	const pm = root.querySelector(".ProseMirror") as HTMLElement;
	const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const at = node.textContent?.indexOf(needle) ?? -1;
		if (at < 0) continue;
		const range = document.createRange();
		range.setStart(node, at + needle.length);
		range.collapse(true);
		const box = range.getBoundingClientRect();
		await userEvent.click(
			root.querySelector(".ProseMirror") as HTMLElement,
			{
				position: {
					x:
						box.left -
						(root.querySelector(".ProseMirror") as HTMLElement).getBoundingClientRect().left,
					y:
						box.top +
						box.height / 2 -
						(root.querySelector(".ProseMirror") as HTMLElement).getBoundingClientRect().top,
				},
			} as never
		);
		await userEvent.keyboard(text);
		return;
	}
	throw new Error(`"${needle}" not found`);
}

describe("round trip", () => {
	it("hands back every one of the 48 constructs untouched, byte for byte", async () => {
		const different: string[] = [];
		for (const [name, markdown] of Object.entries(cases as Record<string, string>)) {
			const root = mount();
			const editor = await createMarkdownEditor(root, markdown, labels);
			if (editor.getMarkdown() !== markdown) different.push(name);
			await editor.destroy();
		}
		expect(different).toEqual([]);
		expect(Object.keys(cases)).toHaveLength(48);
	}, 120_000);

	it("a memo with everything comes back untouched, and an edit changes only its block", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, memo, labels);
		expect(editor.getMarkdown()).toBe(memo);
		const seen: string[] = [];
		editor.onChange((md) => seen.push(md));
		const word = /^- (\S.*)$/m.exec(memo)?.[1] ?? "";
		await typeAfter(root, word.slice(0, 6), "XYZ");
		const after = editor.getMarkdown();
		expect(after).not.toBe(memo);
		await expect.poll(() => seen.length).toBeGreaterThan(0);
		const before = memo.split("\n");
		const changed = after.split("\n").filter((line, i) => line !== before[i]);
		expect(changed).toHaveLength(1);
		expect(changed[0]).toContain("XYZ");
		await editor.destroy();
	});
});

describe("deck columns", () => {
	// A Markdown deck with a two-column slide (`|||`, columns.ts): the editor keeps it as written
	const deck = [
		"---\ntitle: Review\n---",
		"# Review\n\nWhere we are",
		"---",
		"## Before and after",
		"### Before\n\n- Reports took a day\n- Every team had its own copy",
		"|||",
		"### After\n\n- Reports take minutes\n- One shared source",
		"Note: two columns",
		"---",
		"## Next\n\n- done\n",
	];
	const text = `${deck[0]}\n${deck[1]}\n\n${deck[2]}\n\n${deck[3]}\n\n${deck[4]}\n\n${deck[5]}\n\n${deck[6]}\n\n${deck[7]}\n\n${deck[8]}\n\n${deck[9]}`;

	it("comes back byte for byte, and an edit in a column changes only its line", async () => {
		const { front, body } = splitFrontMatter(text);
		const root = mount();
		const editor = await createMarkdownEditor(root, body, labels);
		expect(front + editor.getMarkdown()).toBe(text);
		await typeAfter(root, "Reports take", " XYZ");
		const changed = (front + editor.getMarkdown())
			.split("\n")
			.filter((line, i) => line !== text.split("\n")[i]);
		expect(changed).toHaveLength(1);
		expect(changed[0]).toContain("XYZ");
		expect(editor.getMarkdown()).toContain("\n|||\n");
		await editor.destroy();
	});
});

describe("single newlines", () => {
	const header =
		"# Memo\n\n**To:** Team\n**From:** Alex\nDate: 8 Dec\nSubject: Move\n\nBody text.\n";
	it("are kept as written, untouched and after an edit, and drawn as line breaks", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, header, labels);
		expect(editor.getMarkdown()).toBe(header);
		// Each newline is a break of its own in the document, not a space inside one line.
		expect(
			root.querySelectorAll('.ProseMirror span[data-type="hardbreak"][data-is-inline="true"]')
		).toHaveLength(3);
		await typeAfter(root, "Date: 8 Dec", "X");
		expect(editor.getMarkdown()).toBe(header.replace("8 Dec", "8 DecX"));
		await editor.destroy();
	});
});

describe("front matter", () => {
	const front = "---\ntitle: Plan\ntags: [a, b]\n---\n";
	it("is split off and put back in front", () => {
		expect(splitFrontMatter(`${front}# Hello\n`)).toEqual({ front, body: "# Hello\n" });
		expect(splitFrontMatter("# Hello\n\n---\n\nx")).toEqual({
			front: "",
			body: "# Hello\n\n---\n\nx",
		});
		expect(splitFrontMatter("---\nno end\n")).toEqual({ front: "", body: "---\nno end\n" });
	});

	it("a document with front matter keeps it when its body is edited", async () => {
		const root = mount();
		const source = `${front}# Hello\n\nSome words here.\n`;
		const editor = await createMarkdownEditor(root, source, labels);
		expect(editor.getMarkdown()).toBe(source);
		// The block is not shown as a rule and a heading.
		expect(root.querySelector(".ProseMirror")?.textContent).not.toContain("title: Plan");
		await typeAfter(root, "Some words", " more");
		expect(editor.getMarkdown()).toBe(`${front}# Hello\n\nSome words more here.\n`);
		await editor.destroy();
	});
});

describe("pictures", () => {
	const sha = "a".repeat(64);
	it("a stored picture is shown through its reference and stays a reference", async () => {
		const root = mount();
		const source = `Before\n\n![a chart](cerea-file:${sha})\n\nAfter\n`;
		const editor = await createMarkdownEditor(root, source, labels, {
			uploadImage: async () => `cerea-file:${"b".repeat(64)}`,
			showImage: (ref) => ref.replace("cerea-file:", "/chat/conversation/c1/output/"),
		});
		await expect
			.poll(() => root.querySelector("img")?.getAttribute("src"))
			.toBe(`/chat/conversation/c1/output/${sha}`);
		expect(editor.getMarkdown()).toContain(`(cerea-file:${sha})`);
		expect(editor.getMarkdown()).not.toContain("data:");
		await editor.destroy();
	});
});

describe("keyboard and names", () => {
	it("names the toolbar and every button, and Enter on a button acts", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, "Make this bold\n", labels);
		const bar = root.querySelector(".milkdown-top-bar") as HTMLElement;
		await expect.poll(() => bar.getAttribute("role")).toBe("toolbar");
		expect(bar.getAttribute("aria-label")).toBe("Formatting");
		const buttons = [...bar.querySelectorAll<HTMLElement>(".top-bar-item")];
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Bold",
			"Italic",
			"Strikethrough",
			"Code",
			"Bulleted list",
			"Numbered list",
			"Checklist",
			"Link",
			"Image",
			"Table",
			"Code block",
			"Inline equation",
			"Quote",
			"Divider",
		]);
		// Select the line, move to the Bold button with the keyboard, press Enter.
		const pm = root.querySelector(".ProseMirror") as HTMLElement;
		await userEvent.click(pm);
		await userEvent.keyboard("{Control>}a{/Control}");
		buttons[0].focus();
		expect(document.activeElement).toBe(buttons[0]);
		await userEvent.keyboard("{Enter}");
		await expect.poll(() => editor.getMarkdown()).toBe("**Make this bold**\n");
		expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
		// Space does the same: it turns Bold off again.
		buttons[0].focus();
		await userEvent.keyboard(" ");
		await expect.poll(() => editor.getMarkdown()).toBe("Make this bold\n");
		await editor.destroy();
	});

	it("the heading list opens with Enter, picks with Enter and closes with Escape", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, "A line\n", labels);
		const open = root.querySelector(".top-bar-heading-button") as HTMLElement;
		(root.querySelector(".ProseMirror") as HTMLElement).focus();
		open.focus();
		await userEvent.keyboard("{Enter}");
		await expect.poll(() => root.querySelector(".top-bar-heading-dropdown")).not.toBeNull();
		expect(open.getAttribute("aria-expanded")).toBe("true");
		await userEvent.keyboard("{Escape}");
		await expect.poll(() => root.querySelector(".top-bar-heading-dropdown")).toBeNull();
		await userEvent.keyboard("{Enter}");
		const options = [...root.querySelectorAll<HTMLElement>(".top-bar-heading-option")];
		const h2 = options.find((o) => o.textContent === "Heading 2");
		expect(h2).toBeDefined();
		h2?.focus();
		await userEvent.keyboard("{Enter}");
		await expect.poll(() => editor.getMarkdown()).toBe("## A line\n");
		await editor.destroy();
	});
});

describe("equations", () => {
	const topButton = (root: HTMLElement, name: string) =>
		[...root.querySelectorAll<HTMLElement>(".milkdown-top-bar .top-bar-item")].find(
			(b) => b.getAttribute("aria-label") === name
		) as HTMLElement;
	/** Selects `word` in the text with the mouse and the keyboard (a real selection). */
	async function select(root: HTMLElement, word: string) {
		const pm = root.querySelector(".ProseMirror") as HTMLElement;
		const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const at = node.textContent?.indexOf(word) ?? -1;
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + word.length);
			pm.focus();
			const sel = window.getSelection() as Selection;
			sel.removeAllRanges();
			sel.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
			return;
		}
		throw new Error(`"${word}" not found`);
	}

	it("the top bar's Σ is the inline equation, and it starts an empty one", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, "Energy is here.\n", labels);
		await typeAfter(root, "Energy", "{ArrowRight}");
		const sigma = topButton(root, "Inline equation");
		expect(sigma).toBeDefined();
		expect(topButton(root, "Math")).toBeUndefined();
		sigma.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
		await expect
			.poll(() => root.querySelectorAll('.ProseMirror span[data-type="math_inline"]').length)
			.toBe(1);
		// The prose around it is untouched, and an empty formula writes nothing.
		expect(editor.getMarkdown()).toBe("Energy is here.\n");
		await editor.destroy();
	});

	it("the selection toolbar's Σ never turns ordinary words into math", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, "Use clear headings today.\n", labels);
		await select(root, "headings");
		const bar = root.querySelector<HTMLElement>(".milkdown-toolbar") as HTMLElement;
		await expect.poll(() => bar.dataset.show).toBe("true");
		const item = [...bar.querySelectorAll<HTMLElement>(".toolbar-item")].find((b) =>
			(b.getAttribute("aria-label") ?? b.title ?? "").includes("Inline equation")
		);
		expect(item).toBeDefined();
		item?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
		await expect
			.poll(() => root.querySelectorAll('.ProseMirror span[data-type="math_inline"]').length)
			.toBe(1);
		// The words are still words; the new (empty) formula sits after them.
		expect(root.querySelector(".ProseMirror")?.textContent).toContain("Use clear headings");
		expect(editor.getMarkdown()).toBe("Use clear headings today.\n");
		await editor.destroy();
	});

	it("text that already reads as LaTeX becomes the formula", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(root, "Euler gave e^{i\\pi} here.\n", labels);
		await select(root, "e^{i\\pi}");
		const bar = root.querySelector<HTMLElement>(".milkdown-toolbar") as HTMLElement;
		await expect.poll(() => bar.dataset.show).toBe("true");
		const item = [...bar.querySelectorAll<HTMLElement>(".toolbar-item")].find((b) =>
			(b.getAttribute("aria-label") ?? b.title ?? "").includes("Inline equation")
		);
		item?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
		await expect.poll(() => editor.getMarkdown()).toBe("Euler gave $e^{i\\pi}$ here.\n");
		await editor.destroy();
	});

	it("an equation on its own line is a code block in LaTeX, written as $$ and drawn", async () => {
		const root = mount();
		const editor = await createMarkdownEditor(
			root,
			"Before\n\n```\nx^2 + y^2 = z^2\n```\n",
			labels
		);
		// The block's language list offers LaTeX.
		await expect.poll(() => root.querySelector(".language-button")).not.toBeNull();
		root.querySelector<HTMLElement>(".milkdown-code-block .language-button")?.click();
		await expect
			.poll(() =>
				[...root.querySelectorAll(".milkdown-code-block .language-list-item")].map((li) =>
					li.textContent?.trim()
				)
			)
			.toContain("LaTeX");
		const option = [...root.querySelectorAll<HTMLElement>(".language-list-item")].find(
			(li) => li.textContent?.trim() === "LaTeX"
		);
		option?.click();
		await expect.poll(() => editor.getMarkdown()).toBe("Before\n\n$$\nx^2 + y^2 = z^2\n$$\n");
		await expect.poll(() => root.querySelectorAll(".katex").length).toBeGreaterThan(0);
		await editor.destroy();
	});
});
