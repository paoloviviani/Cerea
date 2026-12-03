import { describe, it, expect } from "vitest";
import { gitChangeGroups } from "./codeGit";

describe("gitChangeGroups", () => {
	it("splits staged from changed, and files with both into both", () => {
		const { staged, changes } = gitChangeGroups([
			{ path: "b.ts", x: ".", y: "M" },
			{ path: "a.ts", x: "M", y: "." },
			{ path: "both.ts", x: "A", y: "M" },
			{ path: "gone.ts", x: ".", y: "D" },
			{ path: "new.txt", x: "?", y: "?" },
			{ path: "moved.ts", x: "R", y: ".", origPath: "old.ts" },
		]);
		expect(staged).toEqual([
			{ path: "a.ts", letter: "M" },
			{ path: "both.ts", letter: "A" },
			{ path: "moved.ts", letter: "R" },
		]);
		expect(changes).toEqual([
			{ path: "b.ts", letter: "M" },
			{ path: "both.ts", letter: "M" },
			{ path: "gone.ts", letter: "D" },
			{ path: "new.txt", letter: "?" },
		]);
	});

	it("shows an unmerged file once, as a conflict, never as staged", () => {
		const { staged, changes } = gitChangeGroups([
			{ path: "c.ts", x: "U", y: "U" },
			{ path: "d.ts", x: "A", y: "A" },
		]);
		expect(staged).toEqual([]);
		expect(changes).toEqual([
			{ path: "c.ts", letter: "U" },
			{ path: "d.ts", letter: "U" },
		]);
	});
});
