import { describe, expect, it } from "vitest";
import { formatHelpContext, getHelpEntryById, getHelpKbStats, searchHelpKb } from "./search";

describe("help knowledge base search", () => {
	it("loads extracted entries from docs and source code", () => {
		const stats = getHelpKbStats();
		expect(stats.entries).toBeGreaterThan(100);
		expect(stats.categories.length).toBeGreaterThan(4);
		expect(getHelpEntryById("src:shortcuts:guide")).toBeDefined();
		expect(getHelpEntryById("src:routes:overview")).toBeDefined();
		expect(getHelpEntryById("src:tools:builtin")).toBeDefined();
	});

	it("returns curated starter entries for an empty query", () => {
		const results = searchHelpKb("", { limit: 6 });
		expect(results.length).toBe(6);
		expect(results[0].id).toBe("src:shortcuts:guide");
	});

	it("ranks keyboard shortcuts at the top for shortcut queries", () => {
		const results = searchHelpKb("keyboard shortcuts", { limit: 5 });
		expect(results.length).toBeGreaterThan(0);
		expect(results.some((r) => r.id === "src:shortcuts:guide")).toBe(true);
	});

	it("filters by category when provided", () => {
		const results = searchHelpKb("connector", { category: "Connectors", limit: 5 });
		expect(results.length).toBeGreaterThan(0);
		expect(results.every((r) => r.category === "Connectors")).toBe(true);
	});

	it("formats retrieved passages for LLM prompting", () => {
		const results = searchHelpKb("slash commands", { limit: 2 });
		const context = formatHelpContext(results);
		expect(context).toContain("[1]");
		expect(context).toContain("route:");
	});
});
