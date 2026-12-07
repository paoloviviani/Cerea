import type { ObjectId } from "mongodb";
import { logger } from "$lib/server/logger";
import {
	applyOperations,
	ensureParticipant,
	readLiveContent,
	type EditorOperation,
	type ParticipantResult,
} from "./participant";
import { officeExtension } from "./kinds";

/**
 * The document tools on a document the user has open (ADR 0135 §3). `doc_outline` and `doc_read` read
 * the live content through the assistant's participant (no save, the user's last keystroke is in
 * it); `doc_edit` applies its operations in the open document. The operations are the ones the
 * stored-file engine takes (the model learns one vocabulary): this file translates the ones the
 * participant can do into its fixed operations and names the ones it cannot, so the caller can say
 * so and use the stored file instead. Pure translation and shaping here; the calls are in
 * participant.ts.
 */

export type LiveEditor = "word" | "cell" | "slide";

export interface LiveHandle {
	room: string;
	editor: LiveEditor;
	/** The editing session's document key the participant joined. */
	key: string;
	name: string;
}

const EDITOR_OF = { docx: "word", xlsx: "cell", pptx: "slide" } as const;

export type OpenLive =
	| { ok: true; live: LiveHandle }
	/** `quiet`: no editor is open or the co-editor is off, nothing to say; else the model is told why. */
	| { ok: false; quiet: boolean; reason: string };

/**
 * The assistant's participant in the document the user has open, started when needed. Not an Office
 * file, the co-editor off, or no editor open: `quiet` (the stored file is the document).
 */
export async function openLive(conversationId: ObjectId, name: string): Promise<OpenLive> {
	const kind = officeExtension(name);
	if (!kind) return { ok: false, quiet: true, reason: "not an Office file" };
	let started: ParticipantResult;
	try {
		started = await ensureParticipant(conversationId, name);
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "live_participant_open_failed");
		return {
			ok: false,
			quiet: false,
			reason: "the assistant could not join the open document",
		};
	}
	if (started.ok) {
		const editor = EDITOR_OF[kind];
		if (started.editor !== editor) {
			return { ok: false, quiet: false, reason: "the open editor does not match the file kind" };
		}
		return { ok: true, live: { room: started.room, editor, key: started.key, name } };
	}
	if (started.reason === "off" || started.reason === "no_editor_open")
		return { ok: false, quiet: true, reason: started.reason };
	return {
		ok: false,
		quiet: false,
		reason:
			started.reason === "busy"
				? "too many documents are being edited live right now"
				: "the assistant could not join the open document",
	};
}

// ---------------------------------------------------------------------------------------------
// What the editor answers, as data

type WordBlock =
	{ k: "p"; t: string; s: string } | { k: "t"; rows: string[][] } | { k: "o"; t: string };

/** The editor's reply for a Word document: blocks in order (an older reply is plain paragraph text). */
export function wordBlocks(content: unknown): WordBlock[] {
	if (!Array.isArray(content)) return [];
	return content.map((item): WordBlock => {
		if (typeof item === "string") return { k: "p", t: item.replace(/[\r\n]+$/, ""), s: "" };
		const block = item as { k?: unknown; t?: unknown; s?: unknown; rows?: unknown };
		if (block.k === "t" && Array.isArray(block.rows))
			return { k: "t", rows: (block.rows as unknown[]).map((r) => (r as unknown[]).map(String)) };
		if (block.k === "p") return { k: "p", t: String(block.t ?? ""), s: String(block.s ?? "") };
		return { k: "o", t: String(block.t ?? "object") };
	});
}

interface NumberedWord {
	id: string;
	block: WordBlock;
	/** 0-based among paragraphs (`p`) or tables (`t`). */
	ordinal: number;
}

function numberWord(blocks: WordBlock[]): NumberedWord[] {
	let p = 0;
	let t = 0;
	const out: NumberedWord[] = [];
	for (const block of blocks) {
		if (block.k === "p") out.push({ id: `p${p + 1}`, block, ordinal: p++ });
		else if (block.k === "t") out.push({ id: `t${t + 1}`, block, ordinal: t++ });
	}
	return out;
}

const PREVIEW = 160;
const preview = (text: string, max = PREVIEW) =>
	text.length > max ? `${text.slice(0, max)}...` : text;

const LIVE_NOTE =
	"This file is open in the person's Office editor, and this is the open document as it is right now, " +
	"including what they have typed. Your edits to it apply live: they see them at once.";

async function sheetContent(
	live: LiveHandle,
	sheet?: string
): Promise<{
	sheets: string[];
	sheet: string | null;
	rows: string[][];
	totalRows: number;
	totalCols: number;
}> {
	const raw = (await readLiveContent(live.room, sheet ? { sheet } : undefined)) as {
		sheets?: unknown;
		sheet?: unknown;
		rows?: unknown;
		total_rows?: unknown;
		total_cols?: unknown;
	} | null;
	const rows = Array.isArray(raw?.rows)
		? (raw.rows as unknown[]).map((r) => (Array.isArray(r) ? r.map(String) : []))
		: [];
	return {
		sheets: Array.isArray(raw?.sheets) ? (raw.sheets as unknown[]).map(String) : [],
		sheet: typeof raw?.sheet === "string" ? raw.sheet : null,
		rows,
		totalRows: typeof raw?.total_rows === "number" ? raw.total_rows : rows.length,
		totalCols:
			typeof raw?.total_cols === "number"
				? raw.total_cols
				: Math.max(0, ...rows.map((r) => r.length)),
	};
}

async function slideContent(live: LiveHandle): Promise<string[][]> {
	const raw = await readLiveContent(live.room);
	return Array.isArray(raw)
		? (raw as unknown[]).map((s) => (Array.isArray(s) ? s.map((t) => String(t ?? "")) : []))
		: [];
}

// ---------------------------------------------------------------------------------------------
// Outline and read

/** The structure of the open document, in the shape of the stored file's outline where it can be. */
export async function liveOutline(live: LiveHandle): Promise<Record<string, unknown>> {
	if (live.editor === "word") {
		const numbered = numberWord(wordBlocks(await readLiveContent(live.room)));
		return {
			live: true,
			note: LIVE_NOTE,
			blocks: numbered.map(({ id, block }) =>
				block.k === "p"
					? {
							id,
							type: /^heading \d/i.test(block.s) ? "heading" : "paragraph",
							...(block.s ? { style: block.s } : {}),
							text: preview(block.t),
						}
					: {
							id,
							type: "table",
							rows: (block as { rows: string[][] }).rows.length,
							cols: Math.max(0, ...(block as { rows: string[][] }).rows.map((r) => r.length)),
							first_row: (block as { rows: string[][] }).rows[0]?.map((c) => preview(c, 40)) ?? [],
						}
			),
		};
	}
	if (live.editor === "cell") {
		const content = await sheetContent(live);
		return {
			live: true,
			note: LIVE_NOTE,
			sheets: content.sheets,
			active_sheet: content.sheet,
			used_range: { rows: content.totalRows, cols: content.totalCols },
			first_rows: content.rows.slice(0, 15).map((r) => r.slice(0, 12).map((c) => preview(c, 40))),
		};
	}
	const slides = await slideContent(live);
	return {
		live: true,
		note: LIVE_NOTE,
		slides: slides.map((shapes, i) => ({
			slide: i + 1,
			shapes: shapes.map((text, shape) => ({ shape, text: preview(text, 100) })),
		})),
	};
}

const colNumber = (letters: string) =>
	[...letters].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);

/** "A1:C10" or "B2" as zero-based inclusive bounds; null when it is not a cell range. */
export function parseRange(
	range: string
): { r1: number; c1: number; r2: number; c2: number } | null {
	const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})(?::\$?([A-Za-z]{1,3})\$?(\d{1,7}))?$/.exec(
		range.trim()
	);
	if (!m) return null;
	const c1 = colNumber(m[1].toUpperCase()) - 1;
	const r1 = Number(m[2]) - 1;
	const c2 = m[3] ? colNumber(m[3].toUpperCase()) - 1 : c1;
	const r2 = m[4] ? Number(m[4]) - 1 : r1;
	return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

export type LiveReadResult = { ok: true; content: unknown[] } | { ok: false; error: string };

/** What `doc_read` asks for, answered from the open document. */
export async function liveRead(live: LiveHandle, targets: unknown[]): Promise<LiveReadResult> {
	const out: unknown[] = [];
	if (live.editor === "word") {
		const numbered = numberWord(wordBlocks(await readLiveContent(live.room)));
		for (const target of targets) {
			const id = typeof target === "string" ? target.trim() : "";
			const hit = numbered.find((n) => n.id === id);
			if (!hit) {
				return {
					ok: false,
					error: `No paragraph or table "${String(target).slice(0, 40)}" in the open document (ids are p1... and t1...; doc_outline lists them).`,
				};
			}
			out.push(
				hit.block.k === "p"
					? { id, text: hit.block.t, ...(hit.block.s ? { style: hit.block.s } : {}) }
					: { id, type: "table", cells: (hit.block as { rows: string[][] }).rows }
			);
		}
		return { ok: true, content: out };
	}
	if (live.editor === "cell") {
		const cache = new Map<string, Awaited<ReturnType<typeof sheetContent>>>();
		for (const target of targets) {
			const t = (target ?? {}) as { sheet?: unknown; range?: unknown };
			const sheet = typeof t.sheet === "string" && t.sheet ? t.sheet : undefined;
			const range = typeof t.range === "string" ? parseRange(t.range) : null;
			if (!range) {
				return {
					ok: false,
					error: 'Each Excel target is {"sheet": "Data", "range": "A1:C10"}.',
				};
			}
			let content = cache.get(sheet ?? "");
			if (!content) {
				content = await sheetContent(live, sheet);
				cache.set(sheet ?? "", content);
			}
			if (sheet && content.sheet !== sheet) {
				return {
					ok: false,
					error: `No sheet "${sheet.slice(0, 40)}" in the open workbook (sheets: ${content.sheets.join(", ")}).`,
				};
			}
			const rows = content.rows
				.slice(range.r1, range.r2 + 1)
				.map((row) => row.slice(range.c1, range.c2 + 1));
			out.push({
				sheet: content.sheet,
				range: t.range,
				values: rows,
				note: "Values as the editor shows them; formulas are not part of the live read.",
				...(range.r2 >= content.rows.length && content.totalRows > content.rows.length
					? {
							cut: `the live read holds the first ${content.rows.length} rows of ${content.totalRows}`,
						}
					: {}),
			});
		}
		return { ok: true, content: out };
	}
	const slides = await slideContent(live);
	for (const target of targets) {
		const n = Number((target as { slide?: unknown } | null)?.slide);
		if (!Number.isInteger(n) || n < 1 || n > slides.length) {
			return {
				ok: false,
				error: `No slide ${String((target as { slide?: unknown } | null)?.slide).slice(0, 12)} in the open presentation (it has ${slides.length}).`,
			};
		}
		out.push({
			slide: n,
			shapes: slides[n - 1].map((text, shape) => ({ shape, text })),
		});
	}
	return { ok: true, content: out };
}

// ---------------------------------------------------------------------------------------------
// Edits

export type Translated =
	| {
			ok: true;
			/** What the participant is asked, in an order that keeps every reference meaning the document as it was. */
			ops: EditorOperation[];
			/** One line per model operation, in the model's order, for the result. */
			labels: string[];
			/** A check against the live content before anything is applied; the error names the operation. */
			checks: Array<(state: LiveState) => string | null>;
	  }
	| { ok: false; unsupported: string[] };

export interface LiveState {
	editor: LiveEditor;
	word: NumberedWord[];
	sheets: string[];
	slides: string[][];
}

const MAX_CELLS = 200;
const WORD_SCOPES = new Set(["all", "body"]);

const asObject = (v: unknown) =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const idOf = (v: unknown, kind: "p" | "t") => {
	const m = typeof v === "string" ? new RegExp(`^${kind}([0-9]+)$`).exec(v.trim()) : null;
	return m ? Number(m[1]) - 1 : null;
};

/**
 * Turn the engine-vocabulary operations of one `doc_edit` call into the participant's. Anything the
 * participant cannot do is listed in `unsupported` and the whole call goes to the stored file
 * (the engine's rule: all operations apply or none do).
 */
export function translateOperations(
	editor: LiveEditor,
	operations: unknown[],
	options: { track: boolean }
): Translated {
	const unsupported: string[] = [];
	const ops: EditorOperation[] = [];
	const labels: string[] = [];
	const checks: Array<(state: LiveState) => string | null> = [];
	const track = options.track && editor === "word";
	// Paragraph ordinals mean the document as it was before the call: an insert shifts the ones after it.
	const inserts: number[] = [];
	const shifted = (ordinal: number) =>
		ordinal + inserts.filter((anchor) => anchor < ordinal).length;

	for (const raw of operations) {
		const op = asObject(raw);
		const name = String(op.op);
		const no = (why: string) => unsupported.push(`${name}${why ? ` (${why})` : ""}`);
		labels.push(name);
		if (editor === "word") {
			if (name === "replace_text") {
				if (typeof op.find !== "string" || !op.find || typeof op.replace !== "string") {
					no("needs find and replace");
					continue;
				}
				if (op.scope !== undefined && !WORD_SCOPES.has(String(op.scope))) {
					no("scope other than the whole body");
					continue;
				}
				const matchCase = op.match_case !== false;
				const find = op.find;
				ops.push({
					op: "replace",
					find,
					replace: op.replace,
					match_case: matchCase,
					...(track ? { track: true } : {}),
				});
				checks.push((state) =>
					state.word.some(
						(n) =>
							n.block.k === "p" &&
							(matchCase
								? n.block.t.includes(find)
								: n.block.t.toLowerCase().includes(find.toLowerCase()))
					) ||
					state.word.some(
						(n) =>
							n.block.k === "t" &&
							n.block.rows.some((r) =>
								r.some((c) =>
									matchCase ? c.includes(find) : c.toLowerCase().includes(find.toLowerCase())
								)
							)
					)
						? null
						: `replace_text: no match for "${find.slice(0, 60)}" in the open document. Matching is ${matchCase ? "case-sensitive" : "case-insensitive"}; copy the exact text from doc_outline or doc_read.`
				);
			} else if (name === "set_paragraph_text") {
				const id = idOf(op.paragraph, "p");
				if (id === null || typeof op.text !== "string") {
					no("needs paragraph p# and text");
					continue;
				}
				const target = shifted(id);
				ops.push({
					op: "set_paragraph",
					paragraph: target,
					text: op.text,
					...(track ? { track: true } : {}),
				});
				checks.push((state) =>
					state.word.some((n) => n.block.k === "p" && n.ordinal === id)
						? null
						: `set_paragraph_text: no paragraph p${id + 1} in the open document.`
				);
			} else if (name === "insert_paragraph_after") {
				const id = idOf(op.anchor, "p");
				if (id === null) {
					no("anchor is a table or not a paragraph id");
					continue;
				}
				if (typeof op.style === "string" && op.style) {
					no("style");
					continue;
				}
				if (typeof op.text !== "string") {
					no("needs text");
					continue;
				}
				// After the paragraphs this call already put after the same anchor, so they read in order.
				const before = inserts.filter((anchor) => anchor === id).length;
				ops.push({
					op: "insert_after",
					paragraph: shifted(id) + before,
					text: op.text,
					...(track ? { track: true } : {}),
				});
				inserts.push(id);
				checks.push((state) =>
					state.word.some((n) => n.block.k === "p" && n.ordinal === id)
						? null
						: `insert_paragraph_after: no paragraph p${id + 1} in the open document.`
				);
			} else if (name === "set_table_cell") {
				const table = idOf(op.table, "t");
				const row = Number(op.row);
				const col = Number(op.col);
				if (
					table === null ||
					!Number.isInteger(row) ||
					!Number.isInteger(col) ||
					typeof op.text !== "string"
				) {
					no("needs table t#, row, col and text");
					continue;
				}
				ops.push({
					op: "table_cell",
					table,
					row,
					col,
					text: op.text,
					...(track ? { track: true } : {}),
				});
				checks.push((state) => {
					const hit = state.word.find((n) => n.block.k === "t" && n.ordinal === table);
					const rows = hit && hit.block.k === "t" ? hit.block.rows : null;
					if (!rows) return `set_table_cell: no table t${table + 1} in the open document.`;
					if (row < 0 || row >= rows.length || col < 0 || col >= (rows[row]?.length ?? 0))
						return `set_table_cell: t${table + 1} has no cell at row ${row}, col ${col} (rows and columns count from 0).`;
					return null;
				});
			} else if (name === "add_comment") {
				if (typeof op.find !== "string" || !op.find || typeof op.text !== "string" || !op.text) {
					no("only a comment on a phrase (`find`) can be made live");
					continue;
				}
				const find = op.find;
				ops.push({ op: "comment", find, text: op.text });
				checks.push((state) =>
					state.word.some((n) => n.block.k === "p" && n.block.t.includes(find))
						? null
						: `add_comment: no "${find.slice(0, 60)}" in the open document.`
				);
			} else {
				no("");
			}
		} else if (editor === "cell") {
			if (name !== "set_cells") {
				no("");
				continue;
			}
			const sheet = typeof op.sheet === "string" && op.sheet ? op.sheet : null;
			const cells = asObject(op.cells);
			const refs = Object.keys(cells);
			if (!sheet || refs.length === 0) {
				no("needs sheet and cells");
				continue;
			}
			if (refs.length > MAX_CELLS) {
				no(`more than ${MAX_CELLS} cells`);
				continue;
			}
			const built: EditorOperation[] = [];
			let bad = false;
			for (const ref of refs) {
				const spec = cells[ref];
				let value: unknown = spec;
				if (spec && typeof spec === "object" && !Array.isArray(spec)) {
					const s = spec as Record<string, unknown>;
					if (Object.keys(s).some((k) => k !== "value" && k !== "formula")) bad = true;
					else if (typeof s.formula === "string" && s.formula)
						value = s.formula.startsWith("=") ? s.formula : `=${s.formula}`;
					else value = s.value;
				}
				if (value === null || value === undefined || value === "") value = "";
				if (typeof value === "boolean") value = String(value).toUpperCase();
				if (typeof value !== "string" && typeof value !== "number") bad = true;
				built.push({ op: "set_cell", cell: ref.toUpperCase(), sheet, value });
			}
			if (bad) {
				no("a date, a style or another cell form");
				continue;
			}
			ops.push(...built);
			checks.push((state) =>
				state.sheets.length === 0 || state.sheets.includes(sheet)
					? null
					: `set_cells: no sheet "${sheet.slice(0, 40)}" in the open workbook (sheets: ${state.sheets.join(", ")}).`
			);
		} else {
			if (name !== "set_placeholder_text") {
				no("");
				continue;
			}
			const slide = Number(op.slide);
			const shape = typeof op.placeholder === "number" ? op.placeholder : NaN;
			const text = Array.isArray(op.text) && op.text.length === 1 ? op.text[0] : op.text;
			if (
				!Number.isInteger(slide) ||
				slide < 1 ||
				!Number.isInteger(shape) ||
				typeof text !== "string"
			) {
				no("needs slide, a shape number and one text");
				continue;
			}
			ops.push({ op: "set_slide_text", slide: slide - 1, shape, text });
			checks.push((state) => {
				const shapes = state.slides[slide - 1];
				if (!shapes) return `set_placeholder_text: no slide ${slide} in the open presentation.`;
				if (shape >= shapes.length)
					return `set_placeholder_text: slide ${slide} has no shape ${shape} (shapes count from 0; doc_outline lists them).`;
				return null;
			});
		}
	}
	if (unsupported.length > 0) return { ok: false, unsupported };
	return { ok: true, ops, labels, checks };
}

export async function liveState(live: LiveHandle): Promise<LiveState> {
	if (live.editor === "word")
		return {
			editor: "word",
			word: numberWord(wordBlocks(await readLiveContent(live.room))),
			sheets: [],
			slides: [],
		};
	if (live.editor === "cell") {
		const content = await sheetContent(live);
		return { editor: "cell", word: [], sheets: content.sheets, slides: [] };
	}
	return { editor: "slide", word: [], sheets: [], slides: await slideContent(live) };
}

export type LiveEditOutcome =
	| { ok: true; applied: Array<{ op: string; changed: number | string }> }
	| { ok: false; error: string; applied: number };

/** Check the operations against the open document, then apply them. Nothing is applied when a check fails. */
export async function applyLive(
	live: LiveHandle,
	translated: Extract<Translated, { ok: true }>
): Promise<LiveEditOutcome> {
	const state = await liveState(live);
	for (const check of translated.checks) {
		const problem = check(state);
		if (problem) return { ok: false, error: `${problem} Nothing was changed.`, applied: 0 };
	}
	const results = await applyOperations(live.room, translated.ops);
	const done = results.filter((r) => r.ok).length;
	const failed = results.findIndex((r) => !r.ok);
	if (failed >= 0 || results.length < translated.ops.length) {
		const at = failed >= 0 ? failed : results.length;
		const why =
			failed >= 0 ? (results[failed].error ?? "the editor refused it") : "the editor stopped";
		return {
			ok: false,
			applied: done,
			error:
				`The editor stopped at operation ${at + 1} of ${translated.ops.length} (${why}); ${done} before it were applied ` +
				`to the open document (live edits cannot be undone as a group: read it again to see where it stands).`,
		};
	}
	return {
		ok: true,
		applied: results.map((r, i) => ({
			op: String(translated.ops[i].op),
			changed: typeof r.result === "number" || typeof r.result === "string" ? r.result : 1,
		})),
	};
}
