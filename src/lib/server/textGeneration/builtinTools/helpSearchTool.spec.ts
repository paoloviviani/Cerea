import { describe, expect, it } from "vitest";
import { createHelpSearchBuiltin, SEARCH_HELP_TOOL_NAME } from "./helpSearchTool";

describe("search_help builtin tool", () => {
	const tool = createHelpSearchBuiltin();

	it("exposes expected name and definition", () => {
		expect(tool.name).toBe(SEARCH_HELP_TOOL_NAME);
		expect(tool.definition.function.name).toBe("search_help");
	});

	it("returns passages for a valid query", async () => {
		const res = await tool.execute({ query: "keyboard shortcuts", limit: 3 }, {} as never);
		expect(res.error).toBeUndefined();
		expect(res.resultText).toContain("Keyboard shortcuts");
	});

	it("rejects empty queries", async () => {
		const res = await tool.execute({ query: "   " }, {} as never);
		expect(res.error).toBeDefined();
	});
});
