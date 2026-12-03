import { describe, expect, it } from "vitest";
import { groupMatches, snippet, splitPath } from "./codeFileSearch";
import { fileSearchAllowed, fileWatchAllowed } from "./codeFiles";

const hit = (path: string, line: number) => ({ path, line, column: 1, text: "x" });

describe("search results", () => {
	it("groups matches by file, keeping the machine's order", () => {
		const groups = groupMatches([hit("a.ts", 1), hit("a.ts", 9), hit("b/c.ts", 2)]);
		expect(groups.map((g) => [g.path, g.matches.map((m) => m.line)])).toEqual([
			["a.ts", [1, 9]],
			["b/c.ts", [2]],
		]);
		expect(groupMatches([])).toEqual([]);
	});

	it("cuts a long line around the hit and marks the part it hides", () => {
		const text = `${"x".repeat(60)}needle${"y".repeat(10)}`;
		expect(snippet(text, 61, 6)).toEqual({
			before: "x".repeat(24),
			hit: "needle",
			after: "y".repeat(10),
			cut: true,
		});
		expect(snippet("a needle", 3, 6)).toEqual({
			before: "a ",
			hit: "needle",
			after: "",
			cut: false,
		});
		// A pattern search does not know the hit's length: nothing is marked.
		expect(snippet("a needle", 3, 0).hit).toBe("");
		// Columns count characters, not UTF-16 units.
		expect(snippet("😀😀 hit", 4, 3)).toMatchObject({ before: "😀😀 ", hit: "hit" });
	});

	it("splits a path into name and folder", () => {
		expect(splitPath("src/lib/a.ts")).toEqual({ name: "a.ts", dir: "src/lib" });
		expect(splitPath("README.md")).toEqual({ name: "README.md", dir: "" });
	});
});

describe("the capabilities the explorer reads", () => {
	it("search and watch are on only when the galopin says so", () => {
		expect(fileSearchAllowed({ machine: { capabilities: { fileSearch: true } } })).toBe(true);
		expect(fileSearchAllowed({ machine: { capabilities: { files: true } } })).toBe(false);
		expect(fileSearchAllowed(undefined)).toBe(false);
		expect(fileWatchAllowed({ machine: { capabilities: { fileWatch: true } } })).toBe(true);
		expect(fileWatchAllowed({ machine: null })).toBe(false);
	});
});
