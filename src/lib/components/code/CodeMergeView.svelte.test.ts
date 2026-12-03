import CodeMergeView from "./CodeMergeView.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect } from "vitest";

/** The compare view (ADR 0135 part 4): side by side with room, one column without. */
const OLD = "line 1\nremoved line\nline 3\n";
const NEW = "line 1\nadded line\nline 3\n";

function mount(width: number, props: Record<string, unknown> = {}) {
	const screen = render(CodeMergeView, { original: OLD, modified: NEW, path: "a.txt", ...props });
	const host = (screen.baseElement.querySelector('[data-testid="merge-view"]') as HTMLElement)
		.parentElement;
	if (host) host.style.width = `${width}px`;
	return screen;
}

const layout = (s: ReturnType<typeof render>) =>
	s.baseElement.querySelector('[data-testid="merge-view"]')?.getAttribute("data-layout");

describe("CodeMergeView", () => {
	it("is side by side when wide: two editors, the labels, the changes marked", async () => {
		const screen = mount(900, { originalLabel: "Before", modifiedLabel: "After" });
		await expect.poll(() => layout(screen)).toBe("side");
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-mergeView .cm-editor").length)
			.toBe(2);
		await expect.element(screen.getByTestId("merge-labels")).toHaveTextContent("Before");
		await expect.element(screen.getByTestId("merge-labels")).toHaveTextContent("After");
		const text = screen.baseElement.querySelector(".cm-mergeView")?.textContent ?? "";
		expect(text).toContain("removed line");
		expect(text).toContain("added line");
		expect(screen.baseElement.querySelector(".cm-changedLine")).not.toBeNull();
	});

	it("is one column when narrow: the removed lines inline, no second editor, one line naming the sides", async () => {
		const screen = mount(360, { originalLabel: "Before", modifiedLabel: "After" });
		await expect.poll(() => layout(screen)).toBe("unified");
		await expect.poll(() => screen.baseElement.querySelector(".cm-deletedChunk")).not.toBeNull();
		expect(screen.baseElement.querySelectorAll(".cm-editor").length).toBe(1);
		await expect.element(screen.getByTestId("merge-labels")).toHaveTextContent("Before → After");
		expect(screen.baseElement.textContent).toContain("removed line");
	});

	it("honours an explicit layout whatever the width", async () => {
		const screen = mount(360, { layout: "side" });
		await expect.poll(() => layout(screen)).toBe("side");
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-mergeView .cm-editor").length)
			.toBe(2);
	});
});
