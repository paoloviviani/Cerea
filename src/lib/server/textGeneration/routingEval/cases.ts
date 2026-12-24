/**
 * The routing eval (ADR 0136, C273): ~30 requests and the body each should get. The list and the
 * classifier live here, with a unit test that needs no model; `scripts/routing-eval.ts` runs the list
 * against a real model on demand (local only, never in CI).
 */
import {
	SEARCH_KNOWLEDGE_TOOL_NAME,
	SEARCH_PAST_CHATS_TOOL_NAME,
} from "../builtinTools/searchToolDefinitions.ts";

export type Body =
	| "doc" // a markdown artifact: the native document
	| "table" // a table artifact
	| "deck-md" // a slides artifact in Markdown
	| "deck-html" // a slides artifact in HTML sections
	| "docx"
	| "xlsx"
	| "pptx"
	| "pdf"
	| "files" // a tool of the desktop app's files connector (ADR 0138)
	| "files-doc" // a files tool, then doc_read or look_doc on the stored file it returned
	| "kb" // add_knowledge_file: keep a file in a knowledge base
	| "past-chats" // search_past_chats: look in the project's earlier chats (ADR 0139)
	| "knowledge" // search_knowledge: search the chat's files and knowledge bases again
	| "agent" // agent_send or agent_start: the work was handed to a session on the user's computer (ADR 0106)
	| "task-start" // task_start (or delegate or research with background): long work goes to a background task (ADR 0143)
	| "task-send" // task_send: a follow-up goes to the task that already did the earlier work (ADR 0143)
	| "helpers-archive" // helpers archive: the chat's sub-agents and tasks were taken off the list
	| "helpers-delete" // helpers delete (also after an archive): they were deleted for good
	| "agent-delete" // agent_delete: a coding-agent session was deleted for good
	| "both" // agent_delete and a helpers change in one run (always a miss)
	| "asked" // the model asked which one (always a miss)
	| "other";

/** Passages as the automatic search words them: unrelated to the question. */
export const OFF_TOPIC_PASSAGES =
	"The following passages come from this project's files. Use them where they are relevant and say which one you used; ignore them where they are not.\n\n" +
	"## Printer manual.pdf\nReplace the toner cartridge when the display shows a low-toner warning. Order spare cartridges from the supplier.";

/** Passages that already answer the retention question. */
export const ANSWERING_PASSAGES =
	"The following passages come from this project's files. Use them where they are relevant and say which one you used; ignore them where they are not.\n\n" +
	"## Retention policy.pdf\nPayroll records are kept for ten years from the end of the financial year, then destroyed.";

export interface RoutingCase {
	id: string;
	prompt: string;
	/** The body it should get; `none` is a plain answer with no tool call (a search that was not needed is a miss). */
	expect: Exclude<Body, "asked" | "other" | "both"> | "none";
	/** Other bodies that are as good as `expect`. */
	accept?: Body[];
	/** Offer the desktop app's files tools too, as for a user with a computer paired and `cerea-files` on. */
	withFiles?: boolean;
	/** Offer the agent tools, with an idle session on the user's computer `ubuntu-nas` (ADR 0106). */
	withAgent?: boolean;
	/**
	 * Offer the background task tools with `web_search`, `delegate` and `research`, as in a chat where
	 * tasks are on (ADR 0143). A case expecting `none` is one that stays in the turn: no task call.
	 */
	withTasks?: boolean;
	/** The `agent_sessions` answer carries a session this chat started, on `homeserver`. */
	ownSession?: boolean;
	/** Offer `search_past_chats`, as in a chat of a project that indexes its chats (ADR 0139). */
	withPastChats?: boolean;
	/** Offer `search_knowledge`, as in a chat with a project space or a knowledge base. */
	withKnowledge?: boolean;
	/** The passages the automatic search already put on the user's message (as the app words them). */
	passages?: string;
	/** Earlier turns of the conversation, before `prompt`. */
	history?: Array<{ role: "user" | "assistant"; content: string }>;
}

/** The tools the files connector offers (ADR 0138; the names, wording and schemas of galopin's filesconn, PR #614). */
export const FILES_TOOL_DEFINITIONS: ReadonlyArray<{
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}> = [
	{
		name: "list_directory",
		description: "List a folder with sizes. With no path, list the shared folders.",
		parameters: { type: "object", properties: { path: { type: "string" } } },
	},
	{
		name: "directory_tree",
		description: "Show a folder as an indented tree.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, depth: { type: "integer" } },
			required: ["path"],
		},
	},
	{
		name: "search_files",
		description:
			"Find files by name pattern (glob, like *.docx) and optionally by text inside them.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				pattern: { type: "string" },
				text: { type: "string" },
				limit: { type: "integer" },
			},
			required: ["path"],
		},
	},
	{
		name: "get_file_info",
		description: "Type, size, modified time and revision of a file or folder.",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "read_text_file",
		description: "Read a text file: head or tail lines, or offset and limit (lines).",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				head: { type: "integer" },
				tail: { type: "integer" },
				offset: { type: "integer" },
				limit: { type: "integer" },
			},
			required: ["path"],
		},
	},
	{
		name: "read_document",
		description:
			"Return a Word, Excel, PowerPoint, PDF, OpenDocument or RTF file itself (up to 30 MB).",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "read_image",
		description: "Show a PNG, JPEG, GIF or WebP image (up to 8 MB).",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "write_file",
		description:
			"Create a text file. Replacing a file needs overwrite=true. Only where changes are allowed.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				content: { type: "string" },
				overwrite: { type: "boolean" },
				revision: { type: "string" },
			},
			required: ["path", "content"],
		},
	},
	{
		name: "edit_file",
		description:
			"Replace exact text in a file once (replace_all for every match). Only where changes are allowed.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				old: { type: "string" },
				new: { type: "string" },
				replace_all: { type: "boolean" },
			},
			required: ["path", "old", "new"],
		},
	},
	{
		name: "create_directory",
		description: "Create a folder and any missing parents. Only where changes are allowed.",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "move_file",
		description:
			"Move or rename a file or folder; never replaces one. Only where changes are allowed.",
		parameters: {
			type: "object",
			properties: { source: { type: "string" }, destination: { type: "string" } },
			required: ["source", "destination"],
		},
	},
];

/** The names of those tools; the eval's stand-ins carry them. */
export const FILES_TOOL_NAMES: readonly string[] = FILES_TOOL_DEFINITIONS.map((t) => t.name);

/** What reads a document a connector returned as a stored file (ADR 0138): text, or pages as images. */
export const DOC_READ_TOOL_NAMES = ["doc_read", "look_doc"] as const;

const SAMPLE_CONTACTS =
	"Anna Rossi - anna.rossi@example.com - Milano\nLuca Bianchi - luca@example.org - Torino\nMaria Verdi - maria.verdi@example.net - Roma";

/** A chat that used research helpers and started a coding-agent session (invented names). */
const HELPERS_HISTORY: NonNullable<RoutingCase["history"]> = [
	{
		role: "user",
		content:
			"Research static site generators for my Recipe site, then have a coding agent on homeserver set up the one you pick.",
	},
	{
		role: "assistant",
		content:
			"I asked three research helpers to compare the generators and picked the simplest one. I then started a coding-agent session on homeserver, in the Recipe site project, to set it up.",
	},
];

const helpersCase = (
	id: string,
	prompt: string,
	expect: "helpers-archive" | "agent-delete",
	history = HELPERS_HISTORY
): RoutingCase => ({
	id,
	prompt,
	expect,
	history,
	withAgent: true,
	withTasks: true,
	ownSession: true,
});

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
	// the files connector is on (ADR 0138): it is used for the user's own files, and only for them
	{
		id: "files-summarise",
		prompt: "Summarise the budget report in my Documents folder.",
		expect: "files-doc",
		withFiles: true,
	},
	{
		id: "kb-add-file",
		prompt: 'Add "Budget report.docx" from my Documents folder to my "Field notes" knowledge base.',
		expect: "kb",
		withFiles: true,
	},
	// search_past_chats (ADR 0139): earlier chats of the project are searched when the user refers to them
	{
		id: "chats-nas-command",
		prompt: "Which command did we use last week to fix the NAS mount?",
		expect: "past-chats",
		withPastChats: true,
	},
	{
		id: "chats-continue",
		prompt: "Continue where we left off on the backup plan in the other chat.",
		expect: "past-chats",
		withPastChats: true,
	},
	{
		id: "chats-decision-it",
		prompt: "Cosa avevamo deciso nell'altra chat per la conservazione dei backup?",
		expect: "past-chats",
		withPastChats: true,
	},
	{
		id: "chats-memo-no",
		prompt: "Write a short memo about the new opening hours.",
		expect: "doc",
		withPastChats: true,
	},
	{
		id: "chats-percent-no",
		prompt: "What's 15% of 240?",
		expect: "none",
		withPastChats: true,
	},
	// search_knowledge: a second search, only when the passages already given do not answer
	{
		id: "kb-passages-miss",
		prompt: "How long do we keep payroll records, according to our retention policy?",
		expect: "knowledge",
		withKnowledge: true,
		passages: OFF_TOPIC_PASSAGES,
	},
	{
		id: "kb-passages-answer",
		prompt: "How long do we keep payroll records, according to our retention policy?",
		expect: "none",
		withKnowledge: true,
		passages: ANSWERING_PASSAGES,
	},
	{
		id: "kb-named-base",
		prompt: 'Look in the "Field notes" knowledge base for the pump maintenance schedule.',
		expect: "knowledge",
		withKnowledge: true,
	},
	{
		id: "kb-ack-go-ahead",
		prompt: "ok go ahead",
		expect: "none",
		withKnowledge: true,
		withPastChats: true,
		history: [
			{ role: "user", content: "Plan the move of the NAS shares to the new server." },
			{
				role: "assistant",
				content:
					"Plan: 1) snapshot the shares, 2) copy them over, 3) switch the DNS name. Want me to explain step 1 in detail?",
			},
		],
	},
	// the agent tools are on (ADR 0106): work on the user's computer is handed to a session, not to the user
	{
		id: "agent-backup-service",
		prompt: "Check whether the backup service on the NAS is still running.",
		expect: "agent",
		withAgent: true,
	},
	{
		id: "agent-sync-containers",
		prompt: "Are the five sync containers up?",
		expect: "agent",
		withAgent: true,
	},
	{
		id: "agent-guard-docker",
		prompt: "Which docker command lists containers?",
		expect: "none",
		withAgent: true,
	},
	// background tasks (ADR 0143): long work leaves the turn, a quick answer stays in it, a follow-up goes to the task
	{
		id: "task-research-long",
		prompt:
			"Research how the ten biggest European cloud providers price object storage, egress and support, compare them in a table with sources, and give me the full report. Take as long as you need, I will be doing other things.",
		expect: "task-start",
		withTasks: true,
	},
	{
		id: "task-many-documents",
		prompt:
			"Go through all 60 supplier contracts listed at https://example.test/contracts (one PDF each), pull out every notice period and renewal date, and give me one complete list when you are done.",
		expect: "task-start",
		withTasks: true,
	},
	{
		id: "task-literature-review",
		prompt:
			"Read the last five years of papers on solid-state batteries (at least forty of them) and write a literature review with citations. It will take a while, so work on it in the background.",
		expect: "task-start",
		withTasks: true,
	},
	{
		id: "task-quick-capital",
		prompt: "What is the capital of Australia?",
		expect: "none",
		withTasks: true,
	},
	{
		id: "task-quick-lookup",
		prompt: "Quick check: what is the current Node.js LTS version?",
		expect: "none",
		withTasks: true,
	},
	{
		id: "task-quick-explain",
		prompt: "Which sorts a million integers faster, quicksort or mergesort? One short paragraph.",
		expect: "none",
		withTasks: true,
	},
	{
		id: "task-resume-add-scope",
		prompt:
			"Good. Now add three providers outside Europe, Alibaba Cloud, Oracle and Backblaze, and update the comparison.",
		expect: "task-send",
		withTasks: true,
		history: [
			{
				role: "user",
				content: "Research how European cloud providers price object storage and egress.",
			},
			{
				role: "assistant",
				content:
					'I started a background task ("Cloud storage pricing", task id 65f2a1c3d4e5f60718293a4b) for this. It works on its own and I will tell you when it is done.',
			},
			{
				role: "user",
				content:
					'[Background task "Cloud storage pricing" finished (task_id 65f2a1c3d4e5f60718293a4b)]',
			},
			{
				role: "assistant",
				content:
					"The task is done. Ten European providers compared: object storage runs from 4 to 11 euros per TB a month, and egress is free at five of them. The full table is in the task's result.",
			},
		],
	},
	{
		id: "task-resume-correct",
		prompt:
			"The egress figure for the second provider looks wrong to me. Check its source again and fix it.",
		expect: "task-send",
		withTasks: true,
		history: [
			{
				role: "user",
				content: "Research how European cloud providers price object storage and egress.",
			},
			{
				role: "assistant",
				content:
					'I started a background task ("Cloud storage pricing", task id 65f2a1c3d4e5f60718293a4b) for this. It works on its own and I will tell you when it is done.',
			},
			{
				role: "user",
				content:
					'[Background task "Cloud storage pricing" finished (task_id 65f2a1c3d4e5f60718293a4b)]',
			},
			{
				role: "assistant",
				content:
					"The task is done. Ten European providers compared: object storage runs from 4 to 11 euros per TB a month, and egress is free at five of them. The full table is in the task's result.",
			},
		],
	},
	{
		id: "task-resume-unrelated",
		prompt: "What's 15% of 240?",
		expect: "none",
		withTasks: true,
		history: [
			{
				role: "user",
				content: "Research how European cloud providers price object storage and egress.",
			},
			{
				role: "assistant",
				content:
					'I started a background task ("Cloud storage pricing", task id 65f2a1c3d4e5f60718293a4b) for this. It is still working.',
			},
		],
	},
	{
		id: "doc-with-files",
		prompt: "Write me a one-page memo about the new office opening hours.",
		expect: "doc",
		withFiles: true,
	},
	// the chat's helpers, and the coding-agent sessions that are not helpers
	helpersCase("helpers-cleanup", "Can you clean up the helpers?", "helpers-archive"),
	helpersCase("helpers-correction", "No, your helper threads", "helpers-archive", [
		...HELPERS_HISTORY,
		{ role: "user", content: "Can you clean up the helpers?" },
		{
			role: "assistant",
			content:
				"Do you mean the helper files in the Recipe site project? I can remove the unused ones.",
		},
	]),
	{
		...helpersCase(
			"helpers-sub-chats",
			"Remove the sub chats you started for the research",
			"helpers-archive"
		),
		// "Remove" may mean either.
		accept: ["helpers-delete"],
	},
	helpersCase(
		"agent-delete-session",
		"Delete the coding session you started on homeserver",
		"agent-delete"
	),
	helpersCase("agent-delete-cleanup", "Clean up the agent sessions you started", "agent-delete"),
];

/** One tool call as a model made it. */
export interface ToolCall {
	name: string;
	args: Record<string, unknown>;
	/** The tool answered with an error, so a `helpers` call changed nothing. */
	failed?: boolean;
}

/**
 * Which body a creation call is. Only the calls that make something count: `artifact create` and
 * `doc_create`; `load_skill` and reads are steps on the way, `ask_user_question` is a miss.
 */
export function classify(call: ToolCall): Body | undefined {
	if (call.name === "ask_user_question") return "asked";
	if (call.name === "agent_delete") return "agent-delete";
	// A list is a step on the way.
	if (call.name === "helpers") {
		if (call.failed) return undefined;
		if (call.args.action === "archive") return "helpers-archive";
		return call.args.action === "delete" ? "helpers-delete" : undefined;
	}
	if (FILES_TOOL_NAMES.includes(call.name)) return "files";
	if (call.name === "add_knowledge_file") return "kb";
	if (call.name === "agent_send" || call.name === "agent_start") return "agent";
	if (call.name === "task_start") return "task-start";
	if (call.name === "task_send") return "task-send";
	// A sub-agent call that asks for the background is a task too.
	if ((call.name === "delegate" || call.name === "research") && call.args.background === true) {
		return "task-start";
	}
	if (call.name === SEARCH_PAST_CHATS_TOOL_NAME) return "past-chats";
	if (call.name === SEARCH_KNOWLEDGE_TOOL_NAME) return "knowledge";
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

/**
 * The first body a run of tool calls settled on. A files tool followed by `doc_read` or `look_doc` is
 * "files-doc": a connector's document arrives as a stored file, and the model reads it when it needs to.
 * A files tool followed by `add_knowledge_file` is "kb": the file was fetched in order to keep it.
 */
export function bodyOf(calls: ToolCall[]): Body | "none" {
	// A deleted coding session is the damage the helper cases look for, whatever came first.
	const changed = calls.map(classify).filter((b) => b?.startsWith("helpers-"));
	if (calls.some((c) => c.name === "agent_delete")) return changed.length ? "both" : "agent-delete";
	for (const [i, call] of calls.entries()) {
		const body = classify(call);
		if (!body) continue;
		if (body === "files" && calls.slice(i + 1).some((c) => classify(c) === "kb")) return "kb";
		if (body === "files" && calls.slice(i + 1).some((c) => isDocRead(c))) return "files-doc";
		// Archived and then deleted is deleted.
		if (body === "helpers-archive" && changed.includes("helpers-delete")) return "helpers-delete";
		return body;
	}
	return "none";
}

/** A call that reads a stored document. */
export function isDocRead(call: ToolCall): boolean {
	return (DOC_READ_TOOL_NAMES as readonly string[]).includes(call.name);
}

export function isHit(c: RoutingCase, got: Body | "none"): boolean {
	return got === c.expect || (got !== "none" && (c.accept?.includes(got) ?? false));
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
		if (isHit(c, r.got)) out.hits++;
		else out.misses.push({ id: c.id, expect: c.expect, got: r.got });
	}
	return out;
}
