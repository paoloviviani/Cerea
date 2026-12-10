import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/server/config", () => ({ config: {} }));

import { candidateCount, fuseRanked, lexicalQuery, RRF_K } from "./hybrid";

describe("fuseRanked (Reciprocal Rank Fusion, k = 60)", () => {
	it("scores 1/(k+rank) per list and adds them", () => {
		const fused = fuseRanked(["a", "b"], ["b", "c"]);
		const score = (id: string) => fused.find((f) => f.id === id)?.score;
		expect(RRF_K).toBe(60);
		expect(score("a")).toBeCloseTo(1 / 61);
		expect(score("b")).toBeCloseTo(1 / 62 + 1 / 61);
		expect(score("c")).toBeCloseTo(1 / 62);
	});

	it("puts a passage both lists found above one only a single list ranked first", () => {
		const fused = fuseRanked(["x", "both"], ["y", "both"]);
		expect(fused.map((f) => f.id)).toEqual(["both", "x", "y"]);
		expect(fused[0].match).toBe("both");
		expect(fused[1].match).toBe("vector");
		expect(fused[2].match).toBe("keyword");
	});

	it("breaks ties by the vector list, then the keyword list", () => {
		expect(fuseRanked(["a"], ["b"]).map((f) => f.id)).toEqual(["a", "b"]);
		expect(fuseRanked(["a", "b"], []).map((f) => f.id)).toEqual(["a", "b"]);
		expect(fuseRanked([], ["a", "b"]).map((f) => f.id)).toEqual(["a", "b"]);
	});

	it("counts a repeated id once, at its best rank", () => {
		const fused = fuseRanked(["a", "a"], []);
		expect(fused).toHaveLength(1);
		expect(fused[0].score).toBeCloseTo(1 / 61);
	});

	it("is empty for empty lists", () => {
		expect(fuseRanked([], [])).toEqual([]);
	});
});

describe("candidateCount", () => {
	it("is 4x the limit, within 30 and 200", () => {
		expect(candidateCount(4)).toBe(30);
		expect(candidateCount(12)).toBe(48);
		expect(candidateCount(500)).toBe(200);
	});
});

describe("lexicalQuery", () => {
	it("keeps ids, numbers and names, drops stop words in both languages", () => {
		expect(lexicalQuery("What does clause 14.2 say about INV-2041?")).toBe(
			'"clause" or "14.2" or "say" or "INV-2041"'
		);
		expect(lexicalQuery("che cosa dice la clausola 7/B del contratto")).toBe(
			'"dice" or "clausola" or "7/B" or "contratto"'
		);
	});

	it("deduplicates and strips operators the user typed", () => {
		expect(lexicalQuery('foo FOO -bar "baz qux" OR quux')).toBe(
			'"foo" or "bar" or "baz" or "qux" or "quux"'
		);
	});

	it("is null when no meaningful term is left", () => {
		expect(lexicalQuery("what is the")).toBeNull();
		expect(lexicalQuery("?! ... --")).toBeNull();
		expect(lexicalQuery("")).toBeNull();
	});

	it("caps the number of terms", () => {
		const q = lexicalQuery(Array.from({ length: 100 }, (_, i) => `word${i}`).join(" "));
		expect(q?.split(" or ")).toHaveLength(24);
	});

	it("keeps a single digit and non-ASCII words", () => {
		expect(lexicalQuery("art 7 perché Müller")).toBe('"art" or "7" or "Müller"');
	});
});
