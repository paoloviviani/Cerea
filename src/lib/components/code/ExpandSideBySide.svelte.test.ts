import Harness from "./__tests__/ExpandDiffHarness.svelte";
import { render } from "vitest-browser-svelte";
import { page } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { sidePane } from "$lib/stores/sidePane.svelte";

/**
 * Expand (ADR 0135 part 4): the review pane widens over the chat, so a laptop
 * screen gets the side-by-side view; Collapse and Escape bring it back.
 */
const api = vi.hoisted(() => ({
	getAgentChanges: vi.fn(),
	getReviewMarks: vi.fn(),
	saveReviewMark: vi.fn(),
	readWorkspaceFile: vi.fn(),
	writeWorkspaceFile: vi.fn(),
	deleteWorkspaceFile: vi.fn(),
}));
vi.mock("$lib/codeApi", () => ({
	CodeApiError: class CodeApiError extends Error {},
	FileConflictError: class FileConflictError extends Error {},
	...api,
}));

/** Opens the review's first file (the per-file view is where the layout shows). */
async function openFirst(screen: ReturnType<typeof render>) {
	await expect.element(screen.getByTestId("review-files")).toBeVisible();
	screen.baseElement.querySelector<HTMLElement>('[data-testid="review-file"]')?.click();
	await expect.element(screen.getByTestId("review-file-view")).toBeVisible();
}

beforeEach(async () => {
	sidePane.reset();
	sidePane.open = true;
	sidePane.view = "diff";
	api.getAgentChanges.mockReset().mockResolvedValue({
		source: "git",
		scope: "turn",
		running: false,
		files: [
			{ path: "a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n", status: "modified" },
		],
	});
	api.getReviewMarks.mockReset().mockResolvedValue({ marks: {} });
	api.saveReviewMark.mockReset().mockResolvedValue(undefined);
});

describe("Expand on the review pane", () => {
	it("is one column at the normal width and side by side once expanded; Collapse returns", async () => {
		await page.viewport(1440, 900);
		const screen = render(Harness);
		await openFirst(screen);
		await expect
			.poll(() => screen.baseElement.querySelector('[data-testid="review-hunk"]'))
			.not.toBeNull();
		expect(screen.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		const aside = screen.getByRole("complementary", { name: "Agent changes" }).element();
		const normal = aside.getBoundingClientRect().width;
		expect(normal).toBeLessThan(720);

		expect(screen.baseElement.querySelector('[data-testid="review-view-switch"]')).toBeNull();

		await screen.getByTestId("side-pane-expand").click();
		expect(sidePane.isExpanded("diff")).toBe(true);
		// Expanded: the switch appears with Hunks selected; Side by side is a choice.
		await expect.element(screen.getByTestId("review-view-switch")).toBeVisible();
		await expect
			.element(screen.getByTestId("review-view-hunks"))
			.toHaveAttribute("aria-pressed", "true");
		expect(screen.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		await screen.getByTestId("review-view-side").click();
		await expect.element(screen.getByTestId("diff-side-by-side")).toBeVisible();
		expect(aside.getBoundingClientRect().width).toBeGreaterThan(1000);
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-mergeView .cm-editor").length)
			.toBe(2);
		await expect.element(screen.getByTestId("side-pane-expand")).toHaveTextContent("Collapse");

		await screen.getByTestId("side-pane-expand").click();
		await expect
			.poll(() => screen.baseElement.querySelector('[data-testid="review-hunk"]'))
			.not.toBeNull();
		expect(aside.getBoundingClientRect().width).toBeCloseTo(normal, 0);
	});

	it("Escape collapses first, and the next Escape closes the pane", async () => {
		await page.viewport(1440, 900);
		render(Harness);
		sidePane.setExpanded("diff", true);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
		expect(sidePane.isExpanded("diff")).toBe(false);
		expect(sidePane.open).toBe(true);
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
		expect(sidePane.open).toBe(false);
	});

	it("is remembered per pane: Files expanded does not expand the review pane", async () => {
		sidePane.setExpanded("files", true);
		expect(sidePane.isExpanded("diff")).toBe(false);
		expect(sidePane.isExpanded("files")).toBe(true);
	});

	it("has no Expand on a phone, where the pane is already full screen", async () => {
		await page.viewport(390, 800);
		const screen = render(Harness);
		await openFirst(screen);
		await expect
			.poll(() => screen.baseElement.querySelector('[data-testid="review-hunk"]'))
			.not.toBeNull();
		expect(screen.baseElement.querySelector('[data-testid="side-pane-expand"]')).toBeNull();
	});
});
