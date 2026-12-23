import ToolCallsSummary from "./ToolCallsSummary.svelte";
import { render } from "vitest-browser-svelte";
import { describe, expect, it } from "vitest";

describe("ToolCallsSummary", () => {
	it("labels the header by tool count, and a tool-less run as 'Thought'", async () => {
		const { baseElement, rerender } = await render(ToolCallsSummary, { toolCount: 1 });
		expect(baseElement.textContent).toContain("Used 1 tool");
		await rerender({ toolCount: 2 });
		expect(baseElement.textContent).toContain("Used 2 tools");
		await rerender({ toolCount: 0 });
		expect(baseElement.textContent).toContain("Thought");
	});
});
