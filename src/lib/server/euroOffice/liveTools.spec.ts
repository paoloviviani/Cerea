/**
 * The document tools on an open document, the translation and shaping half (ADR 0135 §3): which
 * engine operations the participant can make, in what order, how the live content reads as an
 * outline and as targets, and that a check that fails applies nothing. The calls to the service are
 * a stand-in here (participant.spec.ts and documentLiveEdit.spec.ts cover the wire).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({
	content: [] as unknown,
	sheetContent: {} as Record<string, unknown>,
	applied: [] as unknown[][],
	results: null as null | Array<{ ok: boolean; result?: unknown; error?: string }>,
	reads: [] as Array<string | undefined>,
}));

vi.mock("./participant", () => ({
	readLiveContent: vi.fn(async (_room: string, options?: { sheet?: string }) => {
		live.reads.push(options?.sheet);
		return options?.sheet && live.sheetContent[options.sheet] !== undefined
			? live.sheetContent[options.sheet]
			: live.content;
	}),
	applyOperations: vi.fn(async (_room: string, ops: unknown[]) => {
		live.applied.push(ops);
		return live.results ?? ops.map(() => ({ ok: true, result: 1 }));
	}),
	ensureParticipant: vi.fn(),
}));

import {
	applyLive,
	liveOutline,
	liveRead,
	parseRange,
	translateOperations,
	wordBlocks,
	type LiveHandle,
} from "./liveTools";

const WORD: LiveHandle = { room: "r", editor: "word", key: "k", name: "plan.docx" };
const CELL: LiveHandle = { room: "r", editor: "cell", key: "k", name: "plan.xlsx" };
const SLIDE: LiveHandle = { room: "r", editor: "slide", key: "k", name: "plan.pptx" };

const DOC = [
	{ k: "p", t: "Quarterly report", s: "Heading 1" },
	{ k: "p", t: "Revenue grew by ten percent.", s: "Normal" },
	{
		k: "t",
		rows: [
			["Region", "Sales"],
			["North", "100"],
		],
	},
	{ k: "p", t: "Closing paragraph.", s: "Normal" },
	{ k: "o", t: "image" },
];

beforeEach(() => {
	live.content = DOC;
	live.sheetContent = {};
	live.applied = [];
	live.results = null;
	live.reads = [];
});

describe("translating the engine's operations into the participant's", () => {
	it("maps the Word operations, numbering paragraphs from 0", () => {
		const out = translateOperations(
			"word",
			[
				{ op: "replace_text", find: "ten percent", replace: "eleven percent" },
				{ op: "set_paragraph_text", paragraph: "p3", text: "New closing." },
				{ op: "insert_paragraph_after", anchor: "p1", text: "Added." },
				{ op: "set_table_cell", table: "t1", row: 1, col: 1, text: "250" },
				{ op: "add_comment", find: "Revenue", text: "Check this." },
			],
			{ track: false }
		);
		if (!out.ok) throw new Error(`unsupported: ${out.unsupported}`);
		expect(out.ops).toEqual([
			{ op: "replace", find: "ten percent", replace: "eleven percent", match_case: true },
			{ op: "set_paragraph", paragraph: 2, text: "New closing." },
			{ op: "insert_after", paragraph: 0, text: "Added." },
			{ op: "table_cell", table: 0, row: 1, col: 1, text: "250" },
			{ op: "comment", find: "Revenue", text: "Check this." },
		]);
	});

	it("asks for tracked changes only when told to, and only for Word", () => {
		const ops = [{ op: "replace_text", find: "a", replace: "b" }];
		const direct = translateOperations("word", ops, { track: false });
		const tracked = translateOperations("word", ops, { track: true });
		if (!direct.ok || !tracked.ok) throw new Error("unsupported");
		expect(direct.ops[0]).not.toHaveProperty("track");
		expect(tracked.ops[0]).toMatchObject({ track: true });
		const cell = translateOperations("cell", [{ op: "set_cells", sheet: "S", cells: { A1: 1 } }], {
			track: true,
		});
		if (!cell.ok) throw new Error("unsupported");
		expect(cell.ops[0]).not.toHaveProperty("track");
	});

	it("keeps every paragraph reference meaning the document as it was before the call", () => {
		const out = translateOperations(
			"word",
			[
				{ op: "insert_paragraph_after", anchor: "p2", text: "one" },
				{ op: "insert_paragraph_after", anchor: "p2", text: "two" },
				{ op: "set_paragraph_text", paragraph: "p3", text: "was p3" },
				{ op: "set_paragraph_text", paragraph: "p1", text: "was p1" },
			],
			{ track: false }
		);
		if (!out.ok) throw new Error("unsupported");
		expect(out.ops.map((o) => [o.op, o.paragraph])).toEqual([
			["insert_after", 1],
			// the second goes after the first, so they read in the order given
			["insert_after", 2],
			// p3 was the third; two paragraphs went in before it
			["set_paragraph", 4],
			["set_paragraph", 0],
		]);
	});

	it("names what the participant cannot do, so the whole call goes to the saved copy", () => {
		const out = translateOperations(
			"word",
			[
				{ op: "replace_text", find: "a", replace: "b" },
				{ op: "delete_paragraph", paragraph: "p2" },
				{ op: "insert_paragraph_after", anchor: "t1", text: "x" },
				{ op: "insert_paragraph_after", anchor: "p1", text: "x", style: "Heading 2" },
				{ op: "replace_text", find: "a", replace: "b", scope: "headers" },
				{ op: "add_comment", paragraph: "p1", text: "whole paragraph" },
			],
			{ track: false }
		);
		expect(out).toEqual({
			ok: false,
			unsupported: [
				"delete_paragraph",
				"insert_paragraph_after (anchor is a table or not a paragraph id)",
				"insert_paragraph_after (style)",
				"replace_text (scope other than the whole body)",
				"add_comment (only a comment on a phrase (`find`) can be made live)",
			],
		});
	});

	it("maps Excel cells (values and formulas), and refuses the forms it cannot", () => {
		const ok = translateOperations(
			"cell",
			[
				{
					op: "set_cells",
					sheet: "Budget",
					cells: { b2: 5, C3: "text", D4: { value: 7 }, E5: { formula: "SUM(A1:A3)" }, F6: true },
				},
			],
			{ track: false }
		);
		if (!ok.ok) throw new Error("unsupported");
		expect(ok.ops).toEqual([
			{ op: "set_cell", cell: "B2", sheet: "Budget", value: 5 },
			{ op: "set_cell", cell: "C3", sheet: "Budget", value: "text" },
			{ op: "set_cell", cell: "D4", sheet: "Budget", value: 7 },
			{ op: "set_cell", cell: "E5", sheet: "Budget", value: "=SUM(A1:A3)" },
			{ op: "set_cell", cell: "F6", sheet: "Budget", value: "TRUE" },
		]);
		for (const cells of [{ A1: { date: "2026-01-01" } }, { A1: { value: 1, style_from: "B1" } }]) {
			expect(
				translateOperations("cell", [{ op: "set_cells", sheet: "S", cells }], { track: false }).ok
			).toBe(false);
		}
		expect(
			translateOperations("cell", [{ op: "add_sheet", name: "New" }], { track: false })
		).toEqual({ ok: false, unsupported: ["add_sheet"] });
		const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`A${i + 1}`, i]));
		expect(
			translateOperations("cell", [{ op: "set_cells", sheet: "S", cells: many }], { track: false })
				.ok
		).toBe(false);
	});

	it("maps a PowerPoint placeholder text by shape number", () => {
		const ok = translateOperations(
			"slide",
			[{ op: "set_placeholder_text", slide: 2, placeholder: 1, text: ["New title"] }],
			{ track: false }
		);
		if (!ok.ok) throw new Error("unsupported");
		expect(ok.ops).toEqual([{ op: "set_slide_text", slide: 1, shape: 1, text: "New title" }]);
		expect(
			translateOperations(
				"slide",
				[{ op: "set_placeholder_text", slide: 1, placeholder: "title", text: "x" }],
				{ track: false }
			).ok
		).toBe(false);
		expect(
			translateOperations("slide", [{ op: "delete_slide", slide: 1 }], { track: false }).ok
		).toBe(false);
	});
});

describe("the live outline and read", () => {
	it("outlines a Word document with the stored outline's ids", async () => {
		const outline = (await liveOutline(WORD)) as {
			live: boolean;
			note: string;
			blocks: Array<Record<string, unknown>>;
		};
		expect(outline.live).toBe(true);
		expect(outline.note).toContain("open in the person's Office editor");
		expect(outline.blocks).toEqual([
			{ id: "p1", type: "heading", style: "Heading 1", text: "Quarterly report" },
			{ id: "p2", type: "paragraph", style: "Normal", text: "Revenue grew by ten percent." },
			{ id: "t1", type: "table", rows: 2, cols: 2, first_row: ["Region", "Sales"] },
			{ id: "p3", type: "paragraph", style: "Normal", text: "Closing paragraph." },
		]);
	});

	it("reads paragraphs and tables by id, and says which id is wrong", async () => {
		const read = await liveRead(WORD, ["p3", "t1", "p2"]);
		expect(read).toEqual({
			ok: true,
			content: [
				{ id: "p3", text: "Closing paragraph.", style: "Normal" },
				{
					id: "t1",
					type: "table",
					cells: [
						["Region", "Sales"],
						["North", "100"],
					],
				},
				{ id: "p2", text: "Revenue grew by ten percent.", style: "Normal" },
			],
		});
		const bad = await liveRead(WORD, ["p9"]);
		expect(bad).toMatchObject({
			ok: false,
			error: expect.stringContaining('No paragraph or table "p9"'),
		});
	});

	it("reads an older plain-text reply as paragraphs", () => {
		expect(wordBlocks(["Title\r\n", "Body"])).toEqual([
			{ k: "p", t: "Title", s: "" },
			{ k: "p", t: "Body", s: "" },
		]);
	});

	it("reads a workbook range from the sheet asked for", async () => {
		live.sheetContent = {
			Budget: {
				sheets: ["Data", "Budget"],
				sheet: "Budget",
				rows: [
					["Item", "Cost", "Note"],
					["Pens", "12", ""],
					["Ink", "30", "bulk"],
				],
				total_rows: 3,
				total_cols: 3,
			},
		};
		const read = await liveRead(CELL, [{ sheet: "Budget", range: "A2:B3" }]);
		expect(read).toMatchObject({
			ok: true,
			content: [
				{
					sheet: "Budget",
					range: "A2:B3",
					values: [
						["Pens", "12"],
						["Ink", "30"],
					],
				},
			],
		});
		expect(live.reads).toEqual(["Budget"]);
		const wrong = await liveRead(CELL, [{ sheet: "Nope", range: "A1" }]);
		expect(wrong).toMatchObject({ ok: false, error: expect.stringContaining('No sheet "Nope"') });
		expect(await liveRead(CELL, [{ sheet: "Budget", range: "A1;drop" }])).toMatchObject({
			ok: false,
		});
	});

	it("reads slides and numbers their shapes from 0", async () => {
		live.content = [["Title", "Subtitle"], ["Second slide"]];
		const outline = (await liveOutline(SLIDE)) as { slides: unknown[] };
		expect(outline.slides[0]).toEqual({
			slide: 1,
			shapes: [
				{ shape: 0, text: "Title" },
				{ shape: 1, text: "Subtitle" },
			],
		});
		expect(await liveRead(SLIDE, [{ slide: 2 }])).toEqual({
			ok: true,
			content: [{ slide: 2, shapes: [{ shape: 0, text: "Second slide" }] }],
		});
		expect(await liveRead(SLIDE, [{ slide: 3 }])).toMatchObject({ ok: false });
	});

	it("parses cell ranges and refuses anything else", () => {
		expect(parseRange("A1:C10")).toEqual({ r1: 0, c1: 0, r2: 9, c2: 2 });
		expect(parseRange("$B$2")).toEqual({ r1: 1, c1: 1, r2: 1, c2: 1 });
		expect(parseRange("C3:A1")).toEqual({ r1: 0, c1: 0, r2: 2, c2: 2 });
		expect(parseRange("AA1")).toEqual({ r1: 0, c1: 26, r2: 0, c2: 26 });
		expect(parseRange("Sheet!A1")).toBeNull();
		expect(parseRange("A1:")).toBeNull();
	});
});

describe("applying", () => {
	it("checks every operation against the open document first, and applies nothing when one fails", async () => {
		const out = translateOperations(
			"word",
			[
				{ op: "replace_text", find: "ten percent", replace: "eleven" },
				{ op: "set_paragraph_text", paragraph: "p7", text: "x" },
			],
			{ track: false }
		);
		if (!out.ok) throw new Error("unsupported");
		const applied = await applyLive(WORD, out);
		expect(applied).toMatchObject({
			ok: false,
			applied: 0,
			error: expect.stringContaining("no paragraph p7"),
		});
		expect(applied.ok === false && applied.error).toContain("Nothing was changed");
		expect(live.applied).toEqual([]);
	});

	it("checks that a phrase is there, with the case rule the engine has", async () => {
		const miss = translateOperations(
			"word",
			[{ op: "replace_text", find: "TEN PERCENT", replace: "x" }],
			{ track: false }
		);
		if (!miss.ok) throw new Error("unsupported");
		expect(await applyLive(WORD, miss)).toMatchObject({
			ok: false,
			error: expect.stringContaining("case-sensitive"),
		});
		const insensitive = translateOperations(
			"word",
			[{ op: "replace_text", find: "TEN PERCENT", replace: "x", match_case: false }],
			{ track: false }
		);
		if (!insensitive.ok) throw new Error("unsupported");
		expect(await applyLive(WORD, insensitive)).toMatchObject({ ok: true });
	});

	it("checks table cells, sheets and slide shapes", async () => {
		const cell = translateOperations(
			"word",
			[{ op: "set_table_cell", table: "t1", row: 5, col: 0, text: "x" }],
			{ track: false }
		);
		if (!cell.ok) throw new Error("unsupported");
		expect(await applyLive(WORD, cell)).toMatchObject({
			ok: false,
			error: expect.stringContaining("no cell at row 5"),
		});
		live.content = { sheets: ["Data"], sheet: "Data", rows: [] };
		const sheet = translateOperations(
			"cell",
			[{ op: "set_cells", sheet: "Other", cells: { A1: 1 } }],
			{ track: false }
		);
		if (!sheet.ok) throw new Error("unsupported");
		expect(await applyLive(CELL, sheet)).toMatchObject({
			ok: false,
			error: expect.stringContaining('no sheet "Other"'),
		});
		live.content = [["Only shape"]];
		const shape = translateOperations(
			"slide",
			[{ op: "set_placeholder_text", slide: 1, placeholder: 4, text: "x" }],
			{ track: false }
		);
		if (!shape.ok) throw new Error("unsupported");
		expect(await applyLive(SLIDE, shape)).toMatchObject({
			ok: false,
			error: expect.stringContaining("no shape 4"),
		});
	});

	it("applies in order and reports what each did", async () => {
		const out = translateOperations(
			"word",
			[
				{ op: "replace_text", find: "ten percent", replace: "eleven" },
				{ op: "set_table_cell", table: "t1", row: 1, col: 1, text: "250" },
			],
			{ track: false }
		);
		if (!out.ok) throw new Error("unsupported");
		live.results = [
			{ ok: true, result: 1 },
			{ ok: true, result: 1 },
		];
		expect(await applyLive(WORD, out)).toEqual({
			ok: true,
			applied: [
				{ op: "replace", changed: 1 },
				{ op: "table_cell", changed: 1 },
			],
		});
		expect(live.applied).toHaveLength(1);
	});

	it("says where the editor stopped and how many were already applied", async () => {
		const out = translateOperations(
			"word",
			[
				{ op: "replace_text", find: "ten percent", replace: "a" },
				{ op: "replace_text", find: "Closing", replace: "b" },
				{ op: "replace_text", find: "Revenue", replace: "c" },
			],
			{ track: false }
		);
		if (!out.ok) throw new Error("unsupported");
		live.results = [
			{ ok: true, result: 1 },
			{ ok: false, error: "the editor said no" },
		];
		const result = await applyLive(WORD, out);
		expect(result).toMatchObject({ ok: false, applied: 1 });
		expect(result.ok === false && result.error).toContain("stopped at operation 2 of 3");
		expect(result.ok === false && result.error).toContain("the editor said no");
	});
});
