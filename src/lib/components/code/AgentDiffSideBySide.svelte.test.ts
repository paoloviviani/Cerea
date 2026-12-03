import AgentDiff from "./AgentDiff.svelte";
import { render } from "vitest-browser-svelte";
import { page } from "@vitest/browser/context";
import { describe, it, expect, vi, beforeEach } from "vitest";

/** The review pane's per-file view (ADR 0135 part 4): side by side when wide, the unified listing otherwise. */
const api = vi.hoisted(() => ({ getAgentDiff: vi.fn() }));
vi.mock("$lib/codeApi", () => api);

beforeEach(() => {
	api.getAgentDiff.mockReset();
	api.getAgentDiff.mockResolvedValue({
		files: [{ path: "a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" }],
	});
});

describe("AgentDiff layout", () => {
	it("shows a file side by side when the pane is wide", async () => {
		await page.viewport(1200, 800);
		const screen = render(AgentDiff, { deviceId: "d", agentId: "a" });
		await expect.element(screen.getByTestId("diff-side-by-side")).toBeVisible();
		await expect
			.poll(() => screen.baseElement.querySelectorAll(".cm-mergeView .cm-editor").length)
			.toBe(2);
		expect(screen.baseElement.querySelector("pre.diff-view")).toBeNull();
	});

	it("keeps the unified listing on a phone, and when switched off", async () => {
		await page.viewport(390, 800);
		const phone = render(AgentDiff, { deviceId: "d", agentId: "a" });
		await expect.poll(() => phone.baseElement.querySelector("pre.diff-view")).not.toBeNull();
		expect(phone.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
		phone.unmount();

		await page.viewport(1200, 800);
		const off = render(AgentDiff, { deviceId: "d", agentId: "a", sideBySide: false });
		await expect.poll(() => off.baseElement.querySelector("pre.diff-view")).not.toBeNull();
		expect(off.baseElement.querySelector('[data-testid="diff-side-by-side"]')).toBeNull();
	});
});
