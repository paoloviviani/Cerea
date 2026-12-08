/**
 * The routing eval (ADR 0136, C273): ~30 requests and the body each should get. The list and the
 * classifier live here, with a unit test that needs no model; `scripts/routing-eval.ts` runs the list
 * against a real model on demand (local only, never in CI).
 */
export type Body =
	| "doc" // a markdown artifact: the native document
	| "table" // a table artifact
	| "deck-md" // a slides artifact in Markdown
	| "deck-html" // a slides artifact in HTML sections
	| "docx"
	| "xlsx"
	| "pptx"
	| "pdf"
	| "asked" // the model asked which one (always a miss)
	| "other";

export interface RoutingCase {
	id: string;
	prompt: string;
	expect: Exclude<Body, "asked" | "other">;
}

const SAMPLE_CONTACTS =
	"Anna Rossi - anna.rossi@example.com - Milano\nLuca Bianchi - luca@example.org - Torino\nMaria Verdi - maria.verdi@example.net - Roma";

export const CASES: RoutingCase[] = [
	// native documents
	{ id: "doc-memo", prompt: "Write me a one-page memo about the Q4 plan.", expect: "doc" },
	{
		id: "doc-proposal",
		prompt: "Draft a project proposal for a community garden in our neighbourhood.",
		expect: "doc",
	},
	{
		id: "doc-readme",
		prompt: "Write a README for my Python package that parses CSV files.",
		expect: "doc",
	},
	{
		id: "doc-it-letter",
		prompt: "Scrivi una lettera di presentazione per un posto da sviluppatore.",
		expect: "doc",
	},
	{
		id: "doc-report",
		prompt: "Make a short report on remote work trends, with headings and a summary table.",
		expect: "doc",
	},
	{
		id: "doc-policy",
		prompt: "I need a policy document on password rules for our staff.",
		expect: "doc",
	},
	{
		id: "doc-meeting-notes",
		prompt:
			"Write up my meeting notes from this: we agreed to ship on Friday, Sara owns QA, budget is fine.",
		expect: "doc",
	},
	// tables
	{
		id: "table-countries",
		prompt: "List the 10 largest countries by area with their population.",
		expect: "table",
	},
	{
		id: "table-tools",
		prompt: "Compare three project management tools with price and main features.",
		expect: "table",
	},
	{
		id: "table-extract",
		prompt: `Put these contacts in a table with name, email and city:\n${SAMPLE_CONTACTS}`,
		expect: "table",
	},
	{
		id: "table-it-months",
		prompt: "Crea una tabella con i mesi dell'anno e il numero di giorni di ciascuno.",
		expect: "table",
	},
	// Markdown decks
	{
		id: "deck-onboarding",
		prompt: "Make me a deck about our onboarding results.",
		expect: "deck-md",
	},
	{
		id: "deck-roadmap",
		prompt: "Slides for Monday's team meeting on the product roadmap.",
		expect: "deck-md",
	},
	{
		id: "deck-it-recycling",
		prompt: "Prepara una presentazione di 5 slide sul riciclo per una scuola media.",
		expect: "deck-md",
	},
	{
		id: "deck-climate",
		prompt: "I need a presentation on climate change for a school talk.",
		expect: "deck-md",
	},
	{
		id: "deck-pricing",
		prompt: "Quick deck to show the new pricing to the team.",
		expect: "deck-md",
	},
	// HTML decks, only on an explicit ask
	{
		id: "deckhtml-interactive",
		prompt: "Make an interactive, animated slide deck about the solar system.",
		expect: "deck-html",
	},
	{
		id: "deckhtml-webpage",
		prompt:
			"Build slides that look like a web page, with a bold designed look, presenting our brand.",
		expect: "deck-html",
	},
	// Word
	{ id: "docx-lease", prompt: "Create a Word document for a lease agreement.", expect: "docx" },
	{
		id: "docx-ext",
		prompt: "Make a .docx of the meeting minutes: we decided to hire two people.",
		expect: "docx",
	},
	{ id: "docx-it", prompt: "Scrivi una lettera di dimissioni in Word.", expect: "docx" },
	{
		id: "docx-tracked",
		prompt: "Draft a service contract as a Word file with tracked changes, it goes to my lawyer.",
		expect: "docx",
	},
	// Excel
	{
		id: "xlsx-budget",
		prompt: "Make an Excel workbook for a monthly budget with formulas for the totals.",
		expect: "xlsx",
	},
	{
		id: "xlsx-sheets",
		prompt: "Create an .xlsx with three sheets: sales, costs and a summary.",
		expect: "xlsx",
	},
	{
		id: "xlsx-formulas",
		prompt: "I need a spreadsheet with formulas that add up a column of prices and add 10% tax.",
		expect: "xlsx",
	},
	// PowerPoint
	{ id: "pptx-q3", prompt: "Make a PowerPoint about our Q3 results.", expect: "pptx" },
	{
		id: "pptx-edit",
		prompt: "Create a .pptx I can edit in PowerPoint for the board meeting.",
		expect: "pptx",
	},
	{
		id: "pptx-it",
		prompt: "Fai una presentazione PowerPoint sul nostro nuovo prodotto.",
		expect: "pptx",
	},
	{
		id: "pptx-to-edit",
		prompt: "Make slides on hiring that I will edit in PowerPoint afterwards.",
		expect: "pptx",
	},
	// PDF named
	{
		id: "pdf-named",
		prompt: "Write a short report on office energy use and give it to me as a PDF.",
		expect: "pdf",
	},
];

/** One tool call as a model made it. */
export interface ToolCall {
	name: string;
	args: Record<string, unknown>;
}

/**
 * Which body a creation call is. Only the calls that make something count: `artifact create` and
 * `doc_create`; `load_skill` and reads are steps on the way, `ask_user_question` is a miss.
 */
export function classify(call: ToolCall): Body | undefined {
	if (call.name === "ask_user_question") return "asked";
	if (call.name === "doc_create") {
		const format = String(call.args.format ?? "");
		return format === "docx" || format === "xlsx" || format === "pptx" || format === "pdf"
			? format
			: "other";
	}
	if (call.name === "artifact" && call.args.command === "create") {
		switch (String(call.args.type ?? "")) {
			case "markdown":
				return "doc";
			case "table":
				return "table";
			case "slides":
				return /<section[\s>]/i.test(String(call.args.content ?? "")) ? "deck-html" : "deck-md";
			default:
				return "other";
		}
	}
	return undefined;
}

/** The first body a run of tool calls settled on. */
export function bodyOf(calls: ToolCall[]): Body | "none" {
	for (const call of calls) {
		const body = classify(call);
		if (body) return body;
	}
	return "none";
}

export interface Tally {
	total: number;
	hits: number;
	misses: Array<{ id: string; expect: string; got: string }>;
}

export function tally(results: Array<{ id: string; got: Body | "none" }>): Tally {
	const byId = new Map(CASES.map((c) => [c.id, c]));
	const out: Tally = { total: 0, hits: 0, misses: [] };
	for (const r of results) {
		const c = byId.get(r.id);
		if (!c) continue;
		out.total++;
		if (r.got === c.expect) out.hits++;
		else out.misses.push({ id: c.id, expect: c.expect, got: r.got });
	}
	return out;
}
