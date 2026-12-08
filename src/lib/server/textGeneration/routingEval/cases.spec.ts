import { describe, expect, it } from "vitest";
import { CASES, bodyOf, classify, tally } from "./cases";

describe("routing eval cases", () => {
	it("has about thirty distinct requests covering every body", () => {
		expect(CASES.length).toBeGreaterThanOrEqual(30);
		expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
		expect(new Set(CASES.map((c) => c.prompt)).size).toBe(CASES.length);
		expect(new Set(CASES.map((c) => c.expect))).toEqual(
			new Set(["doc", "table", "deck-md", "deck-html", "docx", "xlsx", "pptx", "pdf"])
		);
	});

	it("asks for an Office file only where the request names one", () => {
		for (const c of CASES.filter((x) => ["docx", "xlsx", "pptx", "pdf"].includes(x.expect))) {
			const named =
				/word|\.docx|excel|\.xlsx|spreadsheet|powerpoint|\.pptx|pdf/i.test(c.prompt) ||
				/tracked changes/i.test(c.prompt);
			expect(named, c.id).toBe(true);
		}
		for (const c of CASES.filter((x) => ["doc", "table", "deck-md"].includes(x.expect))) {
			expect(
				/word file|\.docx|excel|\.xlsx|powerpoint|\.pptx|pdf|formula/i.test(c.prompt),
				c.id
			).toBe(false);
		}
	});
});

describe("classify", () => {
	it("reads the body from the creating call", () => {
		expect(classify({ name: "artifact", args: { command: "create", type: "markdown" } })).toBe(
			"doc"
		);
		expect(classify({ name: "artifact", args: { command: "create", type: "table" } })).toBe(
			"table"
		);
		expect(
			classify({
				name: "artifact",
				args: { command: "create", type: "slides", content: "# A\n\n---\n\n## B" },
			})
		).toBe("deck-md");
		expect(
			classify({
				name: "artifact",
				args: { command: "create", type: "slides", content: "<section><h2>A</h2></section>" },
			})
		).toBe("deck-html");
		expect(classify({ name: "doc_create", args: { format: "xlsx" } })).toBe("xlsx");
		expect(classify({ name: "ask_user_question", args: {} })).toBe("asked");
		expect(classify({ name: "load_skill", args: { name: "slides" } })).toBeUndefined();
		expect(classify({ name: "artifact", args: { command: "read" } })).toBeUndefined();
	});

	it("takes the first creating call and tallies hits and misses", () => {
		const got = bodyOf([
			{ name: "load_skill", args: { name: "slides" } },
			{ name: "artifact", args: { command: "create", type: "slides", content: "# A" } },
		]);
		expect(got).toBe("deck-md");
		const t = tally([
			{ id: "deck-onboarding", got },
			{ id: "doc-memo", got: "docx" },
		]);
		expect(t).toEqual({
			total: 2,
			hits: 1,
			misses: [{ id: "doc-memo", expect: "doc", got: "docx" }],
		});
	});
});
