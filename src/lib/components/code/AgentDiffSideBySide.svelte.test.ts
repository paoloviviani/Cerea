import AgentDiff from "./AgentDiff.svelte";
import { render } from "vitest-browser-svelte";
import { page } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";

/** The review pane's per-file view (ADR 0135 part 4): a Hunks / Side by side switch when wide (default Hunks), the hunk listing only otherwise. */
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

beforeEach(() => {
	sessionStorage.clear();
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

async function open(screen: ReturnType<typeof render>) {
	await expect.element(screen.getByTestId("review-files")).toBeVisible();
	screen.baseElement.querySelector<HTMLElement>('[data-testid="review-file"]')?.click();
	await expect.element(screen.getByTestId("review-file-view")).toBeVisible();
}

describe("AgentDiff layout", () => {
	it("offers a Hunks / Side by side switch when wide: Hunks first, with the hunk controls", async () => {
		await page.viewport(1200, 800);
		const screen = render(AgentDiff, { deviceId: "d", agentId: "a", workspaceId: null });
		await open(screen);
		await expect.element(screen.getByTestId("review-view-switch")).toBeVisible();
		await expect
			.element(screen.getByTestId("review-view-hunks"))
			.toHaveAttribute("aria-pressed", "true");
		await expect
			.element(screen.getByTestId("review-view-side"))
			.toHaveAttribute("aria-pressed", "false");
		await expect.element(screen.getByTestId("review-keep-hunk")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
	});

	it("shows the merge view on Side by side and restores the hunk controls on Hunks", async () => {
		await page.viewport(1200, 800);
		const screen = render(AgentDiff, { deviceId: "d", agentId: "a", workspaceId: null });
		await open(screen);
		await screen.getByTestId("review-view-side").click();
		await expect.element(screen.getByTestId("diff-side-by-side")).toBeVisible();
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-mergeView .cm-editor").length)
			.toBe(2);
		expect(screen.baseElement.querySelector('[data-testid="review-hunk"]')).toBeNull();
		// File-level Keep stays in both views.
		await expect.element(screen.getByTestId("review-keep-file")).toBeVisible();

		await screen.getByTestId("review-view-hunks").click();
		await expect.element(screen.getByTestId("review-keep-hunk")).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		await expect.element(screen.getByTestId("review-keep-file")).toBeVisible();
	});

	it("remembers the choice for the browser session", async () => {
		await page.viewport(1200, 800);
		const first = render(AgentDiff, { deviceId: "d", agentId: "a", workspaceId: null });
		await open(first);
		await first.getByTestId("review-view-side").click();
		await expect.element(first.getByTestId("diff-side-by-side")).toBeVisible();
		first.unmount();
		const again = render(AgentDiff, { deviceId: "d", agentId: "a", workspaceId: null });
		await open(again);
		await expect.element(again.getByTestId("diff-side-by-side")).toBeVisible();
	});

	it("keeps the hunk listing on a phone, and when switched off", async () => {
		await page.viewport(390, 800);
		const phone = render(AgentDiff, { deviceId: "d", agentId: "a", workspaceId: null });
		await open(phone);
		await expect
			.poll(() => phone.baseElement.querySelector('[data-testid="review-hunk"]'))
			.not.toBeNull();
		expect(phone.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		expect(phone.baseElement.querySelector('[data-testid="review-view-switch"]')).toBeNull();
		phone.unmount();

		await page.viewport(1200, 800);
		const off = render(AgentDiff, {
			deviceId: "d",
			agentId: "a",
			workspaceId: null,
			sideBySide: false,
		});
		await open(off);
		await expect
			.poll(() => off.baseElement.querySelector('[data-testid="review-hunk"]'))
			.not.toBeNull();
		expect(off.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		expect(off.baseElement.querySelector('[data-testid="review-view-switch"]')).toBeNull();
	});
});
