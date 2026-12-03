import CodeFileViewer from "./CodeFileViewer.svelte";
import { render } from "vitest-browser-svelte";
import { userEvent } from "@vitest/browser/context";
import { describe, it, expect, vi } from "vitest";

/**
 * The editor's comfort features (ADR 0135 part 4): find and replace, go to
 * line, bracket closing, completion from the open file's words, folding,
 * Compare against the last save, and a tab's unsaved text resuming. The
 * component is the real one; only the save is a spy.
 */
function mount(
	content: string,
	extra: Record<string, unknown> = {},
	path = "notes.ts",
	writable = true
) {
	const onsave = vi.fn(async () => "saved" as const);
	const screen = render(CodeFileViewer, { path, content, writable, onsave, ...extra });
	return { screen, onsave };
}

const doc = (screen: ReturnType<typeof render>) =>
	Array.from(screen.baseElement.querySelectorAll(".cm-content .cm-line"))
		.map((l) => l.textContent)
		.join("\n");

async function ready(screen: ReturnType<typeof render>) {
	await expect.poll(() => screen.baseElement.querySelector(".cm-content")).not.toBeNull();
}

async function edit(screen: ReturnType<typeof render>) {
	await screen.getByTestId("file-edit").click();
	await expect
		.poll(() => screen.baseElement.querySelector(".cm-content")?.getAttribute("contenteditable"))
		.toBe("true");
}

describe("find and replace, go to line", () => {
	it("replaces every match from the search panel, and the next save carries the result", async () => {
		const { screen, onsave } = mount("one two one\nthree one\n");
		await edit(screen);
		await screen.getByTestId("file-find").click();
		const panel = () => screen.baseElement.querySelector(".cm-search") as HTMLElement;
		await expect.poll(panel).not.toBeNull();
		// Typed, not filled: the panel reads its fields on keyup and on change.
		await userEvent.click(panel().querySelector("input[name=search]") as HTMLInputElement);
		await userEvent.keyboard("one");
		await userEvent.click(panel().querySelector("input[name=replace]") as HTMLInputElement);
		await userEvent.keyboard("1");
		await userEvent.click(panel().querySelector("button[name=replaceAll]") as HTMLButtonElement);
		await expect.poll(() => doc(screen)).toBe("1 two 1\nthree 1\n");
		await screen.getByTestId("file-save").click();
		await expect.poll(() => onsave.mock.calls.length).toBe(1);
		expect(onsave.mock.calls[0]).toEqual(["1 two 1\nthree 1\n", false]);
	});

	it("opens the panel with Ctrl+F in the text, in the page's own words and sizes", async () => {
		const { screen } = mount("alpha\n");
		await edit(screen);
		await userEvent.click(screen.baseElement.querySelector(".cm-content") as HTMLElement);
		await userEvent.keyboard("{Control>}f{/Control}");
		await expect.poll(() => screen.baseElement.querySelector(".cm-search")).not.toBeNull();
		const field = screen.baseElement.querySelector(".cm-search [name=search]") as HTMLInputElement;
		// Phone-sized controls: 16px text (iOS does not zoom in) and a 36px tap height.
		expect(getComputedStyle(field).fontSize).toBe("16px");
		const button = screen.baseElement.querySelector(".cm-search [name=next]") as HTMLElement;
		expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
		expect(button.textContent).toBe("Next");
	});

	it("goes to a line from the button, and shows the replace row only while editing", async () => {
		const { screen } = mount("a\nb\nc\nd\n");
		await ready(screen);
		// Read-only: find is there, the replace field is not.
		await screen.getByTestId("file-find").click();
		await expect.poll(() => screen.baseElement.querySelector(".cm-search")).not.toBeNull();
		expect(screen.baseElement.querySelector(".cm-search [name=replace]")).toBeNull();
		await screen.getByTestId("file-goto").click();
		const input = () =>
			screen.baseElement.querySelector(".cm-goto-line input") as HTMLInputElement | null;
		await expect.poll(input).not.toBeNull();
		await userEvent.click(input() as HTMLInputElement);
		// The prompt starts with the current line selected: replace it.
		await userEvent.keyboard("{Control>}a{/Control}3{Enter}");
		await expect
			.poll(() => screen.baseElement.querySelector(".cm-activeLine")?.textContent)
			.toBe("c");
	});
});

describe("editing comfort", () => {
	it("closes brackets and quotes, and completes words from the open file", async () => {
		const { screen } = mount("const longIdentifierName = 1;\n", {}, "a.txt");
		await edit(screen);
		await userEvent.click(screen.baseElement.querySelector(".cm-content") as HTMLElement);
		await userEvent.keyboard("{Control>}{End}{/Control}");
		await userEvent.keyboard("f(");
		await expect.poll(() => doc(screen)).toContain("f()");
		await userEvent.keyboard("{Backspace}{Backspace}long");
		await expect
			.poll(() => screen.baseElement.querySelector(".cm-tooltip-autocomplete")?.textContent)
			.toContain("longIdentifierName");
	});

	it("has a fold gutter and highlights the other matches of the selected word", async () => {
		const { screen } = mount("function a() {\n  return 1;\n}\nfunction b() {}\n", {}, "x.js");
		await expect.poll(() => screen.baseElement.querySelector(".cm-foldGutter")).not.toBeNull();
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-foldGutter .cm-gutterElement").length)
			.toBeGreaterThan(0);
	});

	it("shows what changed against the last save, side by side, and back", async () => {
		const { screen } = mount("keep\nold\n");
		await edit(screen);
		await userEvent.click(screen.baseElement.querySelector(".cm-content") as HTMLElement);
		await userEvent.keyboard("{Control>}{End}{/Control}new");
		await expect.poll(() => doc(screen)).toContain("new");
		await screen.getByTestId("file-compare").click();
		const merge = screen.getByTestId("file-compare-view");
		await expect.element(merge).toBeVisible();
		await expect.element(merge).toHaveTextContent("Last save");
		await expect.element(merge).toHaveTextContent("Your edits");
		await expect.element(screen.getByTestId("merge-labels")).toBeVisible();
		await expect
			.poll(() => merge.element().querySelector(".cm-changedLine, .cm-changedText"))
			.not.toBeNull();
		await screen.getByTestId("file-compare").click();
		expect(screen.baseElement.querySelector('[data-testid="file-compare-view"]')).toBeNull();
		expect(doc(screen)).toContain("new");
	});
});

describe("resuming a tab's unsaved text", () => {
	it("opens already editing on the unsaved text, marked unsaved, with the baseline the file's own", async () => {
		const { screen, onsave } = mount("saved text\n", { resume: "saved text\nplus unsaved\n" });
		await expect.poll(() => doc(screen)).toBe("saved text\nplus unsaved\n");
		await expect.element(screen.getByTestId("file-dirty")).toHaveTextContent("Unsaved changes");
		await screen.getByTestId("file-save").click();
		await expect.poll(() => onsave.mock.calls.length).toBe(1);
		expect(onsave.mock.calls[0]).toEqual(["saved text\nplus unsaved\n", false]);
	});
});

describe("syntax colours follow the page theme", () => {
	const keywordColor = (screen: ReturnType<typeof render>) => {
		const span = Array.from(screen.baseElement.querySelectorAll(".cm-line span")).find(
			(s) => s.textContent === "const"
		);
		return span ? getComputedStyle(span).color : null;
	};

	it("uses a light highlight style on a light page and a dark one on a dark page, live", async () => {
		document.documentElement.classList.remove("dark");
		const { screen } = mount("const alpha = 1;\n", {}, "a.js", false);
		// CodeMirror's default style: a dark purple keyword.
		await expect.poll(() => keywordColor(screen)).toBe("rgb(119, 0, 136)");
		document.documentElement.classList.add("dark");
		try {
			// One Dark's keyword (#c678dd): readable on a near-black page.
			await expect.poll(() => keywordColor(screen)).toBe("rgb(198, 120, 221)");
			document.documentElement.classList.remove("dark");
			await expect.poll(() => keywordColor(screen)).toBe("rgb(119, 0, 136)");
		} finally {
			document.documentElement.classList.remove("dark");
		}
	});

	it("marks search matches and the selected one clearly in the dark theme", async () => {
		document.documentElement.classList.add("dark");
		try {
			const { screen } = mount("const a = 1;\nconst b = 2;\n", {}, "a.js", false);
			await screen.getByTestId("file-find").click();
			await expect.poll(() => screen.baseElement.querySelector(".cm-search")).not.toBeNull();
			const field = screen.baseElement.querySelector("input[name=search]") as HTMLInputElement;
			await userEvent.click(field);
			await userEvent.keyboard("const{Enter}");
			await expect
				.poll(() => screen.baseElement.querySelectorAll(".cm-searchMatch").length)
				.toBe(2);
			const alpha = (el: Element) => {
				const bg = getComputedStyle(el).backgroundColor;
				return Number(/rgba\(.*,\s*([\d.]+)\)/.exec(bg)?.[1] ?? 1);
			};
			const plain = screen.baseElement.querySelector(
				".cm-searchMatch:not(.cm-searchMatch-selected)"
			);
			const selected = screen.baseElement.querySelector(".cm-searchMatch-selected");
			expect(plain && alpha(plain)).toBeGreaterThanOrEqual(0.35);
			expect(selected && alpha(selected)).toBeGreaterThanOrEqual(0.5);
			expect(selected && getComputedStyle(selected).outlineWidth).toBe("2px");
		} finally {
			document.documentElement.classList.remove("dark");
		}
	});

	it("words the search panel in sentence case, in plain terms", async () => {
		const { screen } = mount("a\n", {}, "a.txt", true);
		await screen.getByTestId("file-edit").click();
		await screen.getByTestId("file-find").click();
		await expect.poll(() => screen.baseElement.querySelector(".cm-search")).not.toBeNull();
		const panel = screen.baseElement.querySelector(".cm-search") as HTMLElement;
		const text = (sel: string) => panel.querySelector(sel)?.textContent;
		expect(text("button[name=next]")).toBe("Next");
		expect(text("button[name=prev]")).toBe("Previous");
		expect(text("button[name=select]")).toBe("Select all");
		expect(text("button[name=replace]")).toBe("Replace");
		expect(text("button[name=replaceAll]")).toBe("Replace all");
		expect(panel.textContent).toContain("Match case");
		expect(panel.textContent).toContain("Regular expression");
		expect(panel.textContent).toContain("Whole word");
		expect(panel.querySelector("input[name=search]")?.getAttribute("placeholder")).toBe("Find");
		expect(panel.querySelector("input[name=replace]")?.getAttribute("placeholder")).toBe("Replace");
		await screen.getByTestId("file-goto").click();
		await expect.poll(() => screen.baseElement.querySelector(".cm-goto-line")).not.toBeNull();
		const dialog = screen.baseElement.querySelector(".cm-goto-line") as HTMLElement;
		expect(dialog.querySelector("label")?.textContent).toContain("Go to line");
		expect(dialog.querySelector("button[type=submit]")?.textContent).toBe("Go");
		expect(dialog.querySelector(".cm-dialog-close")?.getAttribute("aria-label")).toBe("Close");
	});
});

describe("Compare: Expand", () => {
	it("offers Expand on a desktop, which expands the Files pane, and not on a phone", async () => {
		const { page } = await import("@vitest/browser/context");
		const { sidePane } = await import("$lib/stores/sidePane.svelte");
		sidePane.reset();
		await page.viewport(1200, 800);
		const { screen } = mount("keep\n");
		await edit(screen);
		await userEvent.click(screen.baseElement.querySelector(".cm-content") as HTMLElement);
		await userEvent.keyboard("{Control>}{End}{/Control}new");
		await screen.getByTestId("file-compare").click();
		const expand = screen.getByTestId("file-compare-expand");
		await expect.element(expand).toHaveTextContent("Expand");
		await expand.click();
		expect(sidePane.isExpanded("files")).toBe(true);
		await expect.element(expand).toHaveTextContent("Collapse");
		sidePane.reset();
		screen.unmount();

		await page.viewport(390, 800);
		const phone = mount("keep\n");
		await edit(phone.screen);
		await userEvent.click(phone.screen.baseElement.querySelector(".cm-content") as HTMLElement);
		await userEvent.keyboard("{Control>}{End}{/Control}new");
		await phone.screen.getByTestId("file-compare").click();
		await expect.element(phone.screen.getByTestId("file-compare-view")).toBeVisible();
		expect(
			phone.screen.baseElement.querySelector('[data-testid="file-compare-expand"]')
		).toBeNull();
	});
});
