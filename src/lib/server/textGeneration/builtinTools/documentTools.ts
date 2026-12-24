import { randomUUID } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";
import { SHARP_INPUT } from "#lib/server/endpoints/images.ts";
import {
	CREATE_FORMATS,
	DOCUMENT_FORMATS,
	DocumentsError,
	createDocument,
	createFromTemplate,
	editDocument,
	outlineDocument,
	readDocument,
	type CreateFormat,
	type CreateFormatSchemas,
	type CreateResult,
	type DocumentCapabilities,
	type DocumentFormat,
	type EditResult,
	type FormatCapabilities,
	type JsonSchema,
} from "#lib/server/documents/client.ts";
import { markCurrentVersion } from "#lib/server/execution/deliverables.ts";
import {
	readAheadForAssistant,
	storeAssistantDeliverable as storeDeliverable,
} from "#lib/server/documents/live/liveDocument.ts";
import { logger } from "#lib/server/logger.ts";
import { lenientArg, undecodableMessage } from "./documentArgs";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import {
	VERSION_PROPERTY,
	bareName,
	branchOfCall,
	findConversationFile,
	listFileVersions,
	parseVersion,
	type ConversationFile,
	type FileVersion,
} from "./conversationFiles";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
import { syncOpenEditor } from "#lib/server/euroOffice/commandService.ts";
import { lockForAssistantTurn } from "#lib/server/documents/live/turnLock.ts";
import { EDITOR_TOOL, editorNewsFor } from "#lib/server/euroOffice/store.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { pdfNewsFor } from "#lib/server/pdfEditor/save.ts";

export const DOC_OUTLINE_TOOL_NAME = "doc_outline";
import { DOC_READ_TOOL_NAME } from "./toolNames";
import { safeSlice } from "#lib/utils/cutText.ts";
export { DOC_READ_TOOL_NAME };
export const DOC_EDIT_TOOL_NAME = "doc_edit";
export const DOC_CREATE_TOOL_NAME = "doc_create";
export const DOC_CREATE_FROM_TEMPLATE_TOOL_NAME = "doc_create_from_template";

/**
 * What one turn's document tools tell each other. `doc_edit` records the slides a deck edit touched, by the
 * saved file's name, and `look_doc` shows those by default: the slides that changed are the ones worth a look.
 */
export interface DocumentTurnState {
	touchedSlides: Map<string, number[]>;
	/** The formats whose spec a `doc_create` error already carried this turn: it is sent once, not on every retry. */
	specSent?: Set<CreateFormat>;
}

/** The (1-based, current) slide numbers a deck edit's operations report, in order, without repeats. */
export function slidesTouched(operations: unknown[]): number[] {
	const found: number[] = [];
	for (const operation of operations) {
		const result = (operation as { result?: Record<string, unknown> } | null)?.result;
		if (!result || typeof result !== "object") continue;
		for (const key of ["slide", "new_slide_position"] as const) {
			const value = result[key];
			if (
				typeof value === "number" &&
				Number.isInteger(value) &&
				value > 0 &&
				!found.includes(value)
			) {
				found.push(value);
			}
		}
	}
	return found.sort((a, b) => a - b);
}

/** Who tracked changes and comments written by the assistant are credited to (the documents service's default too). */
export const ASSISTANT_AUTHOR = "Cerea assistant";
/** Word files: the only ones with tracked changes. */
const WORD_NAME = /\.(docx|docm|dotx|dotm)$/i;

/** Loop protection, not capability: a turn makes at most this many document calls. */
export const MAX_DOCUMENT_CALLS_PER_TURN = 30;

/** A document the tools take: not larger than this (the service's own cap is the real one). */
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
/** At most this many diff lines go back to the model. */
const MAX_DIFF_LINES = 120;
/** A format's spec in a rejection is cut here (at a line boundary, and says so). */
export const MAX_SPEC_IN_ERROR = 14_000;

/** Text cut to at most `max` characters at a line boundary, with a visible marker when it was cut. */
export function cutAtLine(text: string, max: number): string {
	if (text.length <= max) return text;
	const marker = "\n[spec cut]";
	const room = max - marker.length;
	const at = text.lastIndexOf("\n", room);
	return safeSlice(text, 0, at > 0 ? at : room) + marker;
}
/** The tool result never grows past this many characters. */
const MAX_RESULT_CHARS = 60_000;

const TURN_LIMIT_MESSAGE =
	`The document tools have reached their limit of ${MAX_DOCUMENT_CALLS_PER_TURN} calls for this turn. ` +
	"Tell the person what you did and let them ask for more.";

const FORMAT_LABEL: Record<DocumentFormat, string> = {
	docx: "Word (.docx)",
	xlsx: "Excel (.xlsx)",
	pptx: "PowerPoint (.pptx)",
	pdf: "PDF (.pdf)",
};

/** A short type for one property of an operation schema: `string`, `0|1`, `object[]`. */
function typeOf(schema: JsonSchema | undefined): string {
	if (!schema) return "any";
	if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join("|");
	const type = Array.isArray(schema.type) ? schema.type.join("|") : (schema.type ?? "any");
	if (type === "array") return `${typeOf(schema.items)}[]`;
	return type;
}

/**
 * One operation as the model reads it: `replace_text{find: string, replace: string, scope?: string}`.
 * Generated from the service's own JSON schema, so the contract has one source
 * and a new operation appears in the tool as soon as the service lists it.
 */
export function describeOperation(name: string, schema: JsonSchema | undefined): string {
	const props = schema?.properties;
	if (!props) return name;
	const required = new Set(schema.required ?? []);
	const parts = Object.entries(props)
		.filter(([key]) => key !== "op")
		.map(([key, value]) => `${key}${required.has(key) ? "" : "?"}: ${typeOf(value)}`);
	return `${name}{${parts.join(", ")}}`;
}

function operationLines(caps: DocumentCapabilities): string[] {
	const lines: string[] = [];
	for (const format of DOCUMENT_FORMATS) {
		const entry = caps.formats[format];
		if (!entry || entry.operations.length === 0) continue;
		const ops = entry.operations.map((op) => describeOperation(op, entry.operation_schemas?.[op]));
		lines.push(`${FORMAT_LABEL[format]}: ${ops.join("; ")}`);
	}
	return lines;
}

/** Every operation name the service lists, across formats. */
export function listedOperations(caps: DocumentCapabilities): string[] {
	return [
		...new Set(
			DOCUMENT_FORMATS.flatMap(
				(format) => (caps.formats[format] as FormatCapabilities | undefined)?.operations ?? []
			)
		),
	];
}

/**
 * What a model needs to know about PDF beyond the generated operation lines: a PDF has two operations and no
 * other edit; `values` says what each kind of field takes; the filled values are vector text, which macOS
 * Preview shows soft until a field is clicked.
 */
function pdfNote(caps: DocumentCapabilities): string {
	const ops = caps.formats.pdf?.operations ?? [];
	if (!ops.includes("fill_form")) return "";
	const place = ops.includes("place_text");
	return (
		"A PDF has " +
		(place ? "two operations, fill_form and place_text" : "one operation, fill_form") +
		", and no other edit. Call doc_outline first (fields have `rect`, `label`, `table`) and map values by " +
		"label and position, never by name order; the pdf-tools skill has the procedure. Never `flatten` unless " +
		"the user asks (it saves <name>-flattened.pdf). Signed and XFA PDFs cannot be filled. " +
		(place
			? "place_text writes text at positions on a PDF with no fields; refused on one with fields " +
				"unless allow_on_form. "
			: "") +
		"Latin text only. "
	);
}

/**
 * Tracked changes and comments in Word (C261, ADR 0135): direct editing is the default; suggestions only on request.
 * Empty when the service has neither. Operation names come from the service's list.
 */
function reviewNote(caps: DocumentCapabilities): string {
	const word = caps.formats.docx;
	if (!word) return "";
	const ops = word.operations;
	const track = word.track_changes === true;
	const comment = ops.includes("add_comment");
	const resolve = ops.includes("accept_tracked_changes") && ops.includes("reject_tracked_changes");
	if (!track && !comment && !resolve) return "";
	return (
		"Edit documents directly by default. " +
		(track
			? "Only when the user asks for suggestions, tracked changes, a redline or a review, or to see what you " +
				`changed, set track_changes (Word only): the edit is then written as tracked changes by "${ASSISTANT_AUTHOR}" ` +
				"that they accept or reject in the editor; say so in your reply. "
			: "") +
		(comment
			? "add_comment puts a comment by the same name on a paragraph (or on the exact text `find` in it, or on a " +
				"table cell) when they ask for comments or feedback in the margin. "
			: "") +
		(resolve
			? "When they tell you to accept or reject the changes you suggested, use accept_tracked_changes or " +
				"reject_tracked_changes (they resolve only the assistant's changes unless `author` names another). "
			: "")
	);
}

/** The preprompt of the document tools. place_text is named only when the service offers it. */
function sharedPreprompt(caps: DocumentCapabilities): string {
	const place = caps.formats.pdf?.operations.includes("place_text") === true;
	return (
		"Word, Excel and PowerPoint files: use doc_outline to see a file's structure, doc_read for exact content, " +
		"and doc_edit to change it. Never write code to edit a supplied Office file, and never rewrite a whole file " +
		"to change a part of it; the edit tools touch only what the operations name. Files are given by name (an " +
		"attachment, or a file you produced); an edit is saved as a new version under the same name, and the " +
		"user's original stays as it was. doc_outline lists a file's versions; `version` works from an earlier one. PDF forms: doc_outline lists the fields and doc_edit fill_form " +
		"fills them" +
		(place ? " (place_text writes on a PDF without fields)" : "") +
		"; never rebuild a form in the sandbox. " +
		reviewNote(caps)
	);
}

const CREATE_LABEL: Record<CreateFormat, string> = FORMAT_LABEL;

/** Shared definitions printed once and referred to by name (the theme, a text run, a table cell). */
type Aliases = Map<string, string>;

/**
 * Named object types whose properties recur inside a bigger object: an object that has all of them
 * (same schemas) is written `Name plus {the rest}` instead of repeating them (a slide's chart is a chart
 * block's properties plus a position; a shape's run is a text run plus a size).
 */
const SPREADS = new WeakMap<
	Aliases,
	Array<{ name: string; properties: Record<string, JsonSchema> }>
>();

/** `Name plus {rest}` when the object schema contains one of the aliases' spread types, else undefined. */
function describeWithSpread(
	schema: JsonSchema,
	depth: number,
	aliases: Aliases | undefined
): string | undefined {
	const spreads = aliases ? SPREADS.get(aliases) : undefined;
	if (!spreads || !schema.properties) return undefined;
	for (const { name, properties } of spreads) {
		const keys = Object.keys(properties);
		if (
			!keys.every((k) => JSON.stringify(schema.properties?.[k]) === JSON.stringify(properties[k]))
		) {
			continue;
		}
		const rest = Object.fromEntries(
			Object.entries(schema.properties).filter(([k]) => !(k in properties))
		);
		const required = (schema.required ?? []).filter((k) => !(k in properties));
		return `${name} plus {${propertyList({ properties: rest, required }, depth - 1, true, aliases)}}`;
	}
	return undefined;
}

/** Text of a JSON schema, `depth` levels of object properties deep: `{level: 1|2, text?: string}`. */
export function describeSchema(
	schema: JsonSchema | undefined,
	depth = 2,
	aliases?: Aliases
): string {
	if (!schema) return "any";
	const alias = aliases?.get(JSON.stringify(schema));
	if (alias) return alias;
	if (typeof schema.$ref === "string") return schema.$ref.split("/").pop() ?? "any";
	if ("const" in schema) return JSON.stringify(schema.const);
	if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join("|");
	if (Array.isArray(schema.anyOf)) {
		return (schema.anyOf as JsonSchema[]).map((s) => describeSchema(s, depth, aliases)).join(" | ");
	}
	const type = Array.isArray(schema.type) ? schema.type.join("|") : schema.type;
	if (type === "array") {
		const inner = describeSchema(schema.items, depth, aliases);
		return /[ |]/.test(inner) && !inner.startsWith("{") ? `(${inner})[]` : `${inner}[]`;
	}
	if (type === "object" && schema.properties) {
		if (depth <= 0) return "object";
		const spread = describeWithSpread(schema, depth, aliases);
		if (spread) return spread;
		return `{${propertyList(schema, depth - 1, true, aliases)}}`;
	}
	return type ?? "any";
}

function propertyList(
	schema: JsonSchema,
	depth: number,
	notes: boolean,
	aliases?: Aliases
): string {
	const required = new Set(schema.required ?? []);
	const said = new Set<string>();
	return Object.entries(schema.properties ?? {})
		.filter(([key]) => key !== "type")
		.map(([key, value]) => {
			const hint =
				notes &&
				typeof value.description === "string" &&
				value.description.length <= 110 &&
				!aliases?.has(JSON.stringify(value)) &&
				!said.has(value.description)
					? ` (${value.description})`
					: "";
			if (hint) said.add(value.description as string);
			return `${key}${required.has(key) ? "" : "?"}: ${describeSchema(value, depth, aliases)}${hint}`;
		})
		.join(", ");
}

/** A block as `table{header?: string[], rows: ...}`; the block's name is its `type`. */
export function describeBlock(
	name: string,
	schema: JsonSchema,
	aliases?: Aliases,
	/** Write a block that contains a shared type as `name{Type plus {rest}}` (a deck's chart). */
	useSpreads = false
): string {
	const spread = useSpreads ? describeWithSpread(schema, 3, aliases) : undefined;
	return spread ? `${name}{${spread}}` : `${name}{${propertyList(schema, 2, true, aliases)}}`;
}

/** The pieces that recur across blocks and formats, found in the schemas themselves. */
function sharedAliases(schemas: Partial<Record<CreateFormat, CreateFormatSchemas>>): {
	aliases: Aliases;
	legend: Array<{ name: string; line: string }>;
} {
	const aliases: Aliases = new Map();
	const legend: Array<{ name: string; line: string }> = [];
	const first = Object.values(schemas)[0];
	const define = (name: string, schema: JsonSchema | undefined, depth: number) => {
		if (!schema) return;
		legend.push({ name, line: `${name} = ${describeSchema(schema, depth, aliases)}` });
		aliases.set(JSON.stringify(schema), name);
	};
	// a hex colour appears dozens of times: written once
	const hex = first?.document.properties?.theme?.properties?.accent;
	if (hex) {
		legend.push({ name: "Hex", line: "Hex = hex colour string such as 1F3864" });
		aliases.set(JSON.stringify(hex), "Hex");
	}
	// the font list appears for the body and the heading font: written once
	const font = first?.document.properties?.theme?.properties?.body_font;
	if (font && Array.isArray(font.enum)) define("Font", font, 1);
	const align = first?.blocks.image?.properties?.align;
	if (align && Array.isArray(align.enum)) define("Align", align, 1);
	define("Theme", first?.document.properties?.theme, 3);
	const slide = schemas.pptx?.slide;
	define("Background", slide?.properties?.background, 2);
	const deck = schemas.pptx?.document.properties?.theme;
	const base = first?.document.properties?.theme;
	if (deck && base && JSON.stringify(deck) !== JSON.stringify(base)) {
		// the deck's theme is the shared one plus what only decks have
		const extra = Object.fromEntries(
			Object.entries(deck.properties ?? {}).filter(([key]) => !(key in (base.properties ?? {})))
		);
		legend.push({
			name: "PptxTheme",
			line: `PptxTheme = Theme plus {${propertyList({ properties: extra }, 2, true, aliases)}}`,
		});
		aliases.set(JSON.stringify(deck), "PptxTheme");
	}
	const paragraph = first?.blocks.paragraph;
	define("Run", paragraph?.properties?.runs?.items, 1);
	const spreads: Array<{ name: string; properties: Record<string, JsonSchema> }> = [];
	const run = paragraph?.properties?.runs?.items;
	if (run?.properties) spreads.push({ name: "Run", properties: run.properties });
	// a chart block and a slide's chart share most of their properties: the shared ones once
	const chartBlock = Object.values(schemas)
		.map((f) => f?.blocks.chart)
		.find(Boolean);
	const slideCharts = schemas.pptx?.slide?.properties?.charts?.items;
	if (chartBlock?.properties && slideCharts?.properties) {
		const shared = Object.fromEntries(
			Object.entries(chartBlock.properties).filter(
				([k, v]) => JSON.stringify(slideCharts.properties?.[k]) === JSON.stringify(v)
			)
		);
		if (Object.keys(shared).length >= 3) {
			const chart: JsonSchema = {
				type: "object",
				properties: shared,
				required: (chartBlock.required ?? []).filter((k) => k in shared),
			};
			legend.push({ name: "Chart", line: `Chart = ${describeSchema(chart, 3, aliases)}` });
			spreads.push({ name: "Chart", properties: shared });
		}
	}
	SPREADS.set(aliases, spreads);
	// a table cell is a string or number, or a record: the record is also what a header cell is
	const rows = first?.blocks.table?.properties?.rows;
	const cell = rows?.items?.items;
	const cellRecord = Array.isArray(cell?.anyOf)
		? (cell.anyOf as JsonSchema[]).find((alt) => alt.type === "object")
		: undefined;
	if (cellRecord) define("CellRecord", cellRecord, 2);
	define("Cell", cell, 2);
	const item = Object.values(first?.blocks ?? {}).find((b) => b.$defs)?.$defs as
		Record<string, JsonSchema> | undefined;
	if (item?.item) {
		legend.push({ name: "item", line: `item = ${describeSchema(item.item, 2, aliases)}` });
		aliases.set(JSON.stringify(item.item), "item");
	}
	return { aliases, legend };
}

/** The legend lines a text uses, directly or through another line that it uses. */
function usedLegend(text: string, legend: Array<{ name: string; line: string }>): string[] {
	const used = new Set<string>();
	let haystack = text;
	for (let changed = true; changed;) {
		changed = false;
		for (const entry of legend) {
			if (used.has(entry.name) || !new RegExp(`\\b${entry.name}\\b`).test(haystack)) continue;
			used.add(entry.name);
			haystack += `\n${entry.line}`;
			changed = true;
		}
	}
	return legend.filter((e) => used.has(e.name)).map((e) => e.line);
}

/** The spec of one format as the model reads it, generated from the service's schemas. */
function describeCreateFormat(
	format: CreateFormat,
	entry: CreateFormatSchemas,
	aliases: Aliases
): string {
	const lines = [`spec: {${propertyList(entry.document, 2, true, aliases)}}`];
	const blocks = Object.entries(entry.blocks).map(([name, schema]) =>
		describeBlock(name, schema, aliases, format === "pptx")
	);
	if (blocks.length > 0) {
		lines.push(
			`${format === "pptx" ? "Slide body blocks" : "Blocks"} (each an object whose \`type\` is the name): ${blocks.join("; ")}`
		);
	}
	if (entry.sheet) lines.push(`A sheet: {${propertyList(entry.sheet, 3, true, aliases)}}`);
	if (entry.slide) lines.push(`A slide: {${propertyList(entry.slide, 3, true, aliases)}}`);
	return lines.join("\n");
}

/** The skill that carries each format's full creation spec (loaded with `load_skill`). */
export const CREATE_SPEC_SKILL: Record<CreateFormat, string> = {
	docx: "word",
	xlsx: "excel",
	pptx: "powerpoint",
	pdf: "pdf",
};

/**
 * The full creation spec of one format, generated from the service's schemas (so it cannot drift from what the
 * service accepts). It is delivered with that format's skill and in a `doc_create` rejection, not in the tool
 * definition every turn carries. Empty when the service publishes no schema for the format.
 */
export function createFormatSpec(caps: DocumentCapabilities, format: CreateFormat): string {
	const schemas = caps.create_schemas ?? {};
	const entry = schemas[format];
	if (!entry) return "";
	const { aliases, legend } = sharedAliases(schemas);
	const text = describeCreateFormat(format, entry, aliases);
	const extra =
		format === "pdf" ? "\nPDF charts are always images and theme.template is not available." : "";
	// only the shared pieces this format uses (a Word spec has no PptxTheme or Background)
	return [text + extra, ...usedLegend(text, legend)].join("\n");
}

/** Names and spec text for `doc_create`, from `create_schemas`. */
export function createToolText(caps: DocumentCapabilities): {
	formats: CreateFormat[];
	body: string;
} {
	const schemas = caps.create_schemas ?? {};
	const formats = (caps.create_formats ?? CREATE_FORMATS).filter(
		(f): f is CreateFormat => !!schemas[f]
	);
	const { aliases, legend } = sharedAliases(schemas);
	const seen = new Map<string, CreateFormat>();
	const per = formats.map((f) => {
		const text = describeCreateFormat(f, schemas[f] as CreateFormatSchemas, aliases);
		const same = seen.get(text);
		seen.set(text, same ?? f);
		return same
			? `${CREATE_LABEL[f]}: the same spec and blocks as ${CREATE_LABEL[same]}` +
					(f === "pdf" ? "; charts are always images and theme.template is not available." : ".")
			: `${CREATE_LABEL[f]} ${text}`;
	});
	return { formats, body: [...per, ...legend.map((e) => e.line)].join("\n") };
}

/** A safe file name for a created file: letters, digits, dots, dashes, spaces, with the right extension. */
export function createdName(requested: unknown, title: unknown, format: string): string {
	const raw = typeof requested === "string" && requested.trim() ? requested : String(title ?? "");
	// eslint-disable-next-line no-control-regex -- control bytes are valid filename attacks
	const clean = raw.replace(/[\u0000-\u001f]/g, "").trim();
	const stem = (clean.split(/[\\/]/).pop() ?? "")
		.replace(/\.[A-Za-z0-9]{1,5}$/, "")
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/^\.+/, "")
		.slice(0, 120)
		.trim();
	return `${stem || "document"}.${format}`;
}

const SHARED_CREATE_PREPROMPT =
	"A NEW Word, Excel, PowerPoint or PDF file is made with doc_create (or doc_create_from_template for a template the person " +
	"uploaded) and only with it: the service builds, checks and saves the file, and you never write code for a document or " +
	"handle its bytes. Charts and images go inside the spec (a chart is a chart block; an image you made in the sandbox is " +
	"passed by name). Say in a line what the file contains and anything you could not do. Never put the person's " +
	"organisation, employer, clients or any real person's name into sample or placeholder content unless they asked for it; " +
	"use neutral invented names.";

function userMessage(error: unknown): string {
	if (error instanceof DocumentsError) return error.message;
	logger.error({ err: error }, "document_tool_failed");
	return "The document tool failed.";
}

type Loaded =
	| {
			ok: true;
			file: Extract<ConversationFile, { ok: true }>;
			/** News for the assistant: the user edited this file (Office editor, PDF viewer) since it last read it. */
			editorNews?: string;
			/** Called when a result carrying the news is on its way: only then is the news used up. */
			newsSeen?: () => Promise<void>;
	  }
	| { ok: false; error: string };

async function loadDocument(
	ctx: BuiltinToolContext,
	reference: unknown,
	rawVersion?: unknown
): Promise<Loaded> {
	if (!ctx.conversationId)
		return { ok: false, error: "There is no conversation to take the file from." };
	if (typeof reference !== "string" || !reference.trim()) {
		return {
			ok: false,
			error: "Give `file`: the name of a document in this conversation, e.g. report.docx.",
		};
	}
	const version = parseVersion(rawVersion);
	if (!version.ok) return version;
	// A user with the file open in an editor: the turn takes the file (the editor saves what they typed,
	// then goes to reading until the turn ends), so the tool sees their edits and nothing is typed
	// over the assistant's. With no editor open nothing is locked, and a late save is asked for anyway.
	const taken = await lockForAssistantTurn(ctx, bareName(reference)).catch(() => false);
	if (!taken) await syncOpenEditor(ctx.conversationId, bareName(reference)).catch(() => undefined);
	const file = await findConversationFile(ctx.conversationId, reference, {
		prefer: "output",
		version: version.version,
		branch: await branchOfCall(ctx),
	});
	if (!file.ok) return file;
	// The live document (ADR 0135): the user's changes in the editor that are in no version yet are
	// what the assistant reads (and edits from) when it asks for the newest version.
	const ahead =
		version.version === undefined && file.version === file.currentVersion
			? await readAheadForAssistant(ctx.conversationId, file.name).catch(() => null)
			: null;
	if (ahead) {
		file.bytes = ahead.bytes;
		file.sha256 = ahead.sha256;
	}
	if (file.bytes.byteLength > MAX_DOCUMENT_BYTES) {
		return {
			ok: false,
			error: `"${file.name}" is larger than the ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB the document tools accept.`,
		};
	}
	// What the user did in the editor since the assistant last read this file, said plainly once.
	const news = ahead
		? ahead.news
		: /\.pdf$/i.test(file.name)
			? await pdfNewsFor(ctx.conversationId, file.name, file.sha256, await branchOfCall(ctx)).catch(
					() => null
				)
			: file.origin === "output" && (file.tool === EDITOR_TOOL || file.tool === APP_EDIT_TOOL)
				? await editorNewsFor(ctx.conversationId, file.name, file.sha256).catch(() => null)
				: null;
	return {
		ok: true,
		file,
		...(news ? { editorNews: news.text, newsSeen: news.markSeen } : {}),
	};
}

/** The longest side of a redrawn picture; uncompressed at this size it is under the service's 20 MiB. */
const MAX_REDRAWN_PX = 2_000;

type LoadedImages =
	{ ok: true; images: Array<{ name: string; bytes: Buffer }> } | { ok: false; error: string };

/**
 * A picture as the document service takes it: PNG, JPEG and GIF as they are, WebP and AVIF (what
 * many sites serve, and what an image model may return) redrawn as JPEG, or as PNG when they have
 * transparency, at no more than `MAX_REDRAWN_PX` a side: a PNG can be ten times the size of its
 * WebP, past what the service takes. Anything else goes as it is, for the service to refuse by name.
 */
async function officeImage(bytes: Buffer): Promise<Buffer> {
	const mime = (await fileTypeFromBuffer(new Uint8Array(bytes)))?.mime;
	if (mime !== "image/webp" && mime !== "image/avif") return bytes;
	try {
		const upright = sharp(bytes, SHARP_INPUT).rotate().resize({
			width: MAX_REDRAWN_PX,
			height: MAX_REDRAWN_PX,
			fit: "inside",
			withoutEnlargement: true,
		});
		const { hasAlpha } = await sharp(bytes, SHARP_INPUT).metadata();
		return await (hasAlpha ? upright.png() : upright.jpeg({ quality: 90 })).toBuffer();
	} catch (err) {
		logger.warn({ err: String(err) }, "document_image_conversion_failed");
		return bytes;
	}
}

/** The image files a call names: attachments, files produced earlier, sandbox outputs. */
async function loadImages(ctx: BuiltinToolContext, references: unknown): Promise<LoadedImages> {
	const conversationId = ctx.conversationId;
	if (!conversationId)
		return { ok: false, error: "There is no conversation to take the files from." };
	const branch = await branchOfCall(ctx);
	const images: Array<{ name: string; bytes: Buffer }> = [];
	const list = lenientArg("doc_tool", "images", references, "array");
	for (const reference of list.ok ? (list.value as unknown[]) : []) {
		if (typeof reference !== "string" || !reference.trim()) continue;
		const image = await findConversationFile(conversationId, reference, {
			prefer: "output",
			branch,
		});
		if (!image.ok) return { ok: false, error: image.error };
		images.push({ name: bareName(reference), bytes: await officeImage(image.bytes) });
	}
	return { ok: true, images };
}

/** The news about the user's edits goes first, where the length cap never reaches. */
function withNews(news: string | undefined, value: unknown): unknown {
	if (!news) return value;
	return value && typeof value === "object" && !Array.isArray(value)
		? { user_edit: news, ...(value as object) }
		: { user_edit: news, content: value };
}

function capped(value: unknown): string {
	const text = JSON.stringify(value);
	return text.length > MAX_RESULT_CHARS
		? `${safeSlice(text, 0, MAX_RESULT_CHARS)}... [cut: ${text.length - MAX_RESULT_CHARS} more characters; ask for a narrower target]`
		: text;
}

/** What the model is told about the verify report: the verdict and what moved. */
function verifySummary(verify: EditResult["verify"]) {
	const pick = (key: string) => (key in verify ? { [key]: verify[key] } : {});
	return {
		ok: verify.ok === true,
		...pick("parts"),
		...pick("byte_identical"),
		...pick("changed"),
		...pick("added"),
		...pick("removed"),
		...pick("reopened_with"),
		...pick("problems"),
		...pick("fields_checked"),
		...pick("filled"),
		...pick("not_taken"),
		...pick("flattened"),
		...pick("items_checked"),
		...pick("found_at_position"),
		// Word: the revisions and comments this edit wrote, and what the file carries now
		...pick("written"),
		...pick("tracked"),
		...pick("tracked_by_author"),
		...pick("comments"),
	};
}

/**
 * The edited file's name: its source's. A produced source keeps its path, so
 * the result is the next version of the same file artifact; an attachment's
 * edit starts the artifact under the attachment's name (the attachment itself
 * stays on the person's message, untouched).
 */
function savedName(file: Extract<ConversationFile, { ok: true }>): string {
	const base = file.origin === "output" ? file.name : (file.name.split("/").pop() ?? file.name);
	// eslint-disable-next-line no-control-regex -- control bytes are valid filename attacks
	return base.replace(/[\u0000-\u001f]/g, "").slice(0, 160) || "document";
}

function versionEntry(v: FileVersion) {
	return {
		version: v.version,
		at: v.at.toISOString(),
		tool: v.tool,
		...(v.summary ? { summary: v.summary } : {}),
		...(v.current ? { latest: true } : {}),
	};
}

/** Where a stored result sits in its file's versions, after it was saved. */
async function versionOf(
	ctx: BuiltinToolContext,
	name: string,
	sha256: string
): Promise<{ version: number; count: number }> {
	const listing = ctx.conversationId
		? await listFileVersions(ctx.conversationId, name, await branchOfCall(ctx))
		: undefined;
	const found = listing?.versions.find((v) => v.origin === "output" && v.sha256 === sha256);
	return { version: found?.version ?? 0, count: listing?.versions.length ?? 0 };
}

/** A line for the version list: the operations an edit made, by name and count. */
export function operationsSummary(operations: unknown[]): string {
	const counts = new Map<string, number>();
	for (const op of operations) {
		const name = String((op as { op?: unknown } | null)?.op ?? "edit");
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return [...counts].map(([name, n]) => (n > 1 ? `${name} x${n}` : name)).join(", ");
}

/**
 * A flattened PDF is a copy: the service says so (`save_as_suffix` on the operation's result) and the file is
 * saved as `<name>-flattened.pdf`, leaving the fillable file as it was.
 */
function savedSuffix(edited: EditResult): string {
	for (const operation of edited.operations ?? []) {
		const result = (operation as { result?: { save_as_suffix?: unknown } }).result;
		if (typeof result?.save_as_suffix === "string" && /^[-\w]{1,20}$/.test(result.save_as_suffix)) {
			return result.save_as_suffix;
		}
	}
	return "";
}

function withSuffix(name: string, suffix: string): string {
	if (!suffix) return name;
	const dot = name.lastIndexOf(".");
	return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
}

/**
 * `doc_outline`, `doc_read` and `doc_edit` (ADR 0103): Word, Excel and
 * PowerPoint files through the deployment's document service, as typed tools.
 *
 * Offered only with the service configured and answering (`caps` is resolved
 * by the caller, `getCapabilities`), and `doc_edit` only with the operations
 * the service says it implements. The model never handles bytes: it names a
 * file the conversation already has, Cerea reads it from the store (checking it
 * belongs to this conversation), and an edit comes back as a stored file the
 * person sees as an ordinary file card.
 */
export function createDocumentBuiltins(
	caps: DocumentCapabilities | null | undefined,
	turn?: DocumentTurnState
): BuiltinTool[] {
	if (!caps) return [];
	const formats = DOCUMENT_FORMATS.filter((f) => caps.formats[f]);
	const canOutline = formats.some((f) => caps.formats[f]?.outline);
	const canRead = formats.some((f) => caps.formats[f]?.read);
	const operations = listedOperations(caps);
	const canTrack = formats.some((f) => caps.formats[f]?.track_changes);
	const tools: BuiltinTool[] = [];

	// Built once per turn (getEnabledBuiltinTools runs per turn), so the count resets with it.
	let calls = 0;
	const countCall = (): string | undefined => {
		if (calls >= MAX_DOCUMENT_CALLS_PER_TURN) return TURN_LIMIT_MESSAGE;
		calls += 1;
		return undefined;
	};

	const fileProperty = {
		type: "string",
		description:
			"Name of a Word, Excel, PowerPoint or PDF file in the conversation: an attachment or a file you " +
			"produced, e.g. report.docx (or /mnt/data/report.docx).",
	};

	if (canOutline) {
		tools.push({
			name: DOC_OUTLINE_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: DOC_OUTLINE_TOOL_NAME,
					description:
						"The structure of a Word, Excel, PowerPoint or PDF file with stable ids and short text previews: " +
						"Word paragraphs (p1...), tables (t1...) and images; Excel sheets, used ranges, tables and charts; " +
						"PowerPoint slides, shapes, placeholders, images and notes; a PDF's pages (size and text lines with " +
						"positions), its notes (highlights with the words under them, comments, text and drawings added " +
						"on the page: page, kind, text, author) and, when it has a form, its fields (name, type, page, current value, allowed values, " +
						"flags, rect, label, table). PDF positions are points, origin at the page's bottom left. " +
						"Call it first; the ids it " +
						"gives are what doc_read and doc_edit take.",
					parameters: {
						type: "object",
						properties: { file: fileProperty, version: VERSION_PROPERTY },
						required: ["file"],
					},
				},
			},
			preprompt: sharedPreprompt(caps),
			async execute(args, ctx) {
				const limit = countCall();
				if (limit) return { error: limit };
				const loaded = await loadDocument(ctx, args.file, args.version);
				if (!loaded.ok) return { error: loaded.error };
				try {
					const outline = await outlineDocument(loaded.file, { signal: ctx.abortSignal });
					// A file with earlier versions says so first (the cap cuts from the end), so a model
					// that lost the one it needs sees the list.
					const listing =
						loaded.file.versionCount > 1 && ctx.conversationId
							? await listFileVersions(
									ctx.conversationId,
									bareName(String(args.file)),
									await branchOfCall(ctx)
								)
							: undefined;
					const header = listing
						? {
								file_version: loaded.file.version,
								file_versions: listing.versions.map(versionEntry),
							}
						: {};
					await loaded.newsSeen?.();
					return {
						resultText: capped(
							withNews(
								loaded.editorNews,
								outline && typeof outline === "object" && !Array.isArray(outline)
									? { ...header, ...outline }
									: listing
										? { ...header, outline }
										: outline
							)
						),
					};
				} catch (err) {
					return { error: userMessage(err) };
				}
			},
		});
	}

	if (canRead) {
		const shapes: string[] = [];
		if (caps.formats.docx?.read)
			shapes.push('Word: ["p3", "t1"] (paragraph or table ids from doc_outline)');
		if (caps.formats.xlsx?.read) shapes.push('Excel: [{"sheet": "Data", "range": "A1:C10"}]');
		if (caps.formats.pptx?.read) shapes.push('PowerPoint: [{"slide": 2}]');
		tools.push({
			name: DOC_READ_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: DOC_READ_TOOL_NAME,
					description:
						"The exact content of parts of a document: Word paragraph text with run formatting and table " +
						"cells; an Excel range with values and formulas; a PowerPoint slide's text and notes. " +
						`Targets: ${shapes.join("; ")}.`,
					parameters: {
						type: "object",
						properties: {
							file: fileProperty,
							version: VERSION_PROPERTY,
							targets: {
								type: "array",
								description: "What to read, in the shapes above (at most 200).",
								items: {},
							},
						},
						required: ["file", "targets"],
					},
				},
			},
			preprompt: canOutline ? undefined : sharedPreprompt(caps),
			async execute(args, ctx) {
				const limit = countCall();
				if (limit) return { error: limit };
				const targetsArg = lenientArg("doc_read", "targets", args.targets, "array");
				if (!targetsArg.ok && targetsArg.reason === "undecodable") {
					return {
						error: undecodableMessage("targets", "array", "ask for fewer targets in one call."),
					};
				}
				if (!targetsArg.ok || (targetsArg.value as unknown[]).length === 0) {
					return { error: "Give `targets`: a non-empty list of what to read." };
				}
				args = { ...args, targets: targetsArg.value };
				const loaded = await loadDocument(ctx, args.file, args.version);
				if (!loaded.ok) return { error: loaded.error };
				if (/\.pdf$/i.test(loaded.file.name)) {
					return {
						error:
							"doc_read does not apply to a PDF: doc_outline lists its pages and form fields, and its text " +
							"is already in the conversation.",
					};
				}
				try {
					const content = await readDocument(loaded.file, targetsArg.value as unknown[], {
						signal: ctx.abortSignal,
					});
					await loaded.newsSeen?.();
					return { resultText: capped(withNews(loaded.editorNews, content)) };
				} catch (err) {
					return { error: userMessage(err) };
				}
			},
		});
	}

	if (operations.length > 0) {
		tools.push({
			name: DOC_EDIT_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: DOC_EDIT_TOOL_NAME,
					description:
						"Change a Word, Excel, PowerPoint or PDF file with typed operations; only what they name is touched and " +
						"everything else in the file stays byte for byte. All operations apply or none do. References " +
						"(p3, t1, slide numbers) always mean the file as it is now, not as earlier operations in the same " +
						"call leave it. The result is saved as a new version of the file (the original is kept) with a " +
						"diff and a verification report. " +
						pdfNote(caps) +
						"Operations, `?` marking an optional property: " +
						`${operationLines(caps).join(" | ")}.`,
					parameters: {
						type: "object",
						properties: {
							file: fileProperty,
							version: {
								...VERSION_PROPERTY,
								description:
									"Start from this earlier version instead of the latest: 1 is the original, then 2, 3...; " +
									'or "previous". With no operations, that version is restored as the latest.',
							},
							operations: {
								type: "array",
								description:
									"The edits, in order, each an object with `op` (the operation's name) and its properties. " +
									"Required unless restoring: with `version`, omit it (or give []) to restore that version.",
								items: {
									type: "object",
									properties: { op: { type: "string", enum: operations } },
									required: ["op"],
								},
							},
							...(canTrack
								? {
										track_changes: {
											type: "boolean",
											description:
												"Word only, false by default: edit the document directly. Set true ONLY when the user asks " +
												'for suggestions, tracked changes, a redline or a review, or says "show me what you ' +
												`changed"; the edit is then written as tracked changes credited to "${ASSISTANT_AUTHOR}", ` +
												"which they accept or reject in the editor. Never set it by default, and not for Excel, " +
												"PowerPoint or PDF files (they have no tracked changes).",
										},
									}
								: {}),
							images: {
								type: "array",
								description:
									"Image files (PNG, JPEG, GIF, WebP or AVIF) the operations use: names of images in the conversation. " +
									"An operation's `image` property is the same name.",
								items: { type: "string" },
							},
						},
						required: ["file"],
					},
				},
			},
			preprompt: sharedPreprompt(caps),
			async execute(args, ctx) {
				const limit = countCall();
				if (limit) return { error: limit };
				if (!ctx.conversationId) return { error: "There is no conversation to save the file in." };
				const opsArg = lenientArg("doc_edit", "operations", args.operations, "array");
				if (opsArg.ok) args = { ...args, operations: opsArg.value };
				const restoring =
					args.version !== undefined &&
					args.version !== null &&
					args.version !== "" &&
					(args.operations === undefined ||
						args.operations === null ||
						(Array.isArray(args.operations) && args.operations.length === 0));
				if (!restoring && !opsArg.ok && opsArg.reason === "undecodable") {
					return {
						error: undecodableMessage(
							"operations",
							"array",
							"fewer operations per call (for a deck, add_slide a few slides at a time)."
						),
					};
				}
				if (!restoring && (!Array.isArray(args.operations) || args.operations.length === 0)) {
					return {
						error:
							"Give `operations`: a non-empty list of edits (or `version` alone to restore an earlier version).",
					};
				}
				const unknown = (restoring ? [] : (args.operations as unknown[])).filter(
					(op) =>
						!op ||
						typeof op !== "object" ||
						!operations.includes(String((op as { op?: unknown }).op))
				);
				if (unknown.length > 0) {
					return {
						error: `Each operation needs an \`op\` from this list: ${operations.join(", ")}.`,
					};
				}
				const loaded = await loadDocument(ctx, args.file, args.version);
				if (!loaded.ok) return { error: loaded.error };
				const source = loaded.file;
				const startedFrom = `version ${source.version}${source.version === source.currentVersion ? " (the latest)" : ""}`;

				const imageList = await loadImages(ctx, args.images);
				if (!imageList.ok) return { error: imageList.error };
				const images = imageList.images;

				const track = canTrack && args.track_changes === true;
				if (track && !WORD_NAME.test(source.name)) {
					return {
						error:
							`${source.name} is not a Word file, and only Word files have tracked changes (Excel, PowerPoint ` +
							"and PDF have none). Make the edit directly, without track_changes, and tell the user what you " +
							"changed; or offer to write your proposal into a Word document.",
					};
				}
				// The assistant's changes are always its own: one author name, never the person's.
				const request = {
					operations: (args.operations ?? []) as unknown[],
					...(track ? { track_changes: true, author: ASSISTANT_AUTHOR } : {}),
				};

				const name = savedName(source);
				const outputs = (ref: { name: string; size: number; sha256: string }): MessageUpdate[] => [
					{
						type: MessageUpdateType.CodeExecution,
						subtype: MessageCodeExecutionUpdateType.Outputs,
						runKey: `${DOC_EDIT_TOOL_NAME}:${randomUUID()}`,
						files: [ref],
					},
				];

				if (restoring) {
					if (source.version === source.currentVersion) {
						return {
							resultText: capped({
								saved: false,
								note: `Version ${source.version} is already the latest version of ${name}; nothing to restore.`,
							}),
						};
					}
					const restored = await storeDeliverable({
						conversationId: ctx.conversationId,
						userId: ctx.userId,
						name,
						mime: source.mime ?? "application/octet-stream",
						bytes: source.bytes,
						derivedFrom: { sha256: source.sha256, name: source.name },
						tool: DOC_EDIT_TOOL_NAME,
						summary: `restored version ${source.version}`,
						messageId: ctx.messageId,
					});
					if (!restored.ok) return { error: restored.error };
					if (restored.existing)
						await markCurrentVersion(ctx.conversationId, restored.ref.name, restored.ref.sha256);
					const where = await versionOf(ctx, restored.ref.name, restored.ref.sha256);
					turn?.touchedSlides.delete(restored.ref.name);
					return {
						resultText: capped({
							saved: true,
							restored: true,
							file: restored.ref.name,
							version: where.version,
							started_from: startedFrom,
							note: restored.existing
								? `Restored: version ${where.version} is the latest version of ${restored.ref.name} again (versions keep their numbers).`
								: `Restored: saved as version ${where.version}, the latest, with the contents of version ${source.version}.`,
						}),
						extraUpdates: outputs(restored.ref),
					};
				}

				let edited: EditResult;
				try {
					edited = await editDocument(source, request, images, { signal: ctx.abortSignal });
				} catch (err) {
					return { error: userMessage(err) };
				}

				const stored = await storeDeliverable({
					conversationId: ctx.conversationId,
					userId: ctx.userId,
					name: withSuffix(name, savedSuffix(edited)),
					mime: edited.content_type,
					bytes: edited.bytes,
					derivedFrom: { sha256: source.sha256, name: source.name },
					tool: DOC_EDIT_TOOL_NAME,
					summary:
						operationsSummary(args.operations as unknown[]) +
						(source.version !== source.currentVersion ? `; from version ${source.version}` : ""),
					messageId: ctx.messageId,
				});
				if (!stored.ok) return { error: stored.error };

				if (stored.ref.sha256 === source.sha256) {
					return {
						resultText: capped({
							saved: false,
							started_from: startedFrom,
							note:
								"The operations left the file exactly as it was, so no new version was saved." +
								(source.version !== source.currentVersion
									? ` The latest version is still ${source.currentVersion}.`
									: ""),
							operations: edited.operations,
						}),
					};
				}
				// The same bytes as another, earlier version: that version is the latest now.
				if (stored.existing)
					await markCurrentVersion(ctx.conversationId, stored.ref.name, stored.ref.sha256);
				const { version } = await versionOf(ctx, stored.ref.name, stored.ref.sha256);
				const diff = edited.diff.slice(0, MAX_DIFF_LINES);
				if (turn && edited.format === "pptx") {
					const slides = slidesTouched(edited.operations);
					// An edit that reports no slides (replace_text, reorder) leaves nothing known to be touched,
					// and an older edit's slide numbers may no longer mean the same slides.
					if (slides.length > 0) turn.touchedSlides.set(stored.ref.name, slides);
					else turn.touchedSlides.delete(stored.ref.name);
				}
				await loaded.newsSeen?.();
				return {
					resultText: capped({
						saved: true,
						...(loaded.editorNews ? { user_edit: loaded.editorNews } : {}),
						file: stored.ref.name,
						version,
						started_from: startedFrom,
						derived_from:
							source.origin === "attachment"
								? `${source.name} (the attachment)`
								: `${source.name} (version ${source.version})`,
						note: savedSuffix(edited)
							? `Saved as a separate file; ${source.name} is unchanged and still the fillable form. Refer to the new file by this name.`
							: "Saved as a new file version; the person can open and download it, and the previous one is unchanged. Refer to it by this name.",
						operations: edited.operations,
						diff,
						...(edited.diff.length > diff.length
							? { diff_truncated: edited.diff.length - diff.length }
							: {}),
						verify: verifySummary(edited.verify),
						...(edited.passed_through?.length ? { passed_through: edited.passed_through } : {}),
					}),
					extraUpdates: outputs(stored.ref),
				};
			},
		});
	}

	let createOffered = false;
	if (caps.create === true && caps.create_schemas) {
		const { formats: createFormats } = createToolText(caps);
		if (createFormats.length > 0) {
			createOffered = true;
			tools.push({
				name: DOC_CREATE_TOOL_NAME,
				definition: {
					type: "function",
					function: {
						name: DOC_CREATE_TOOL_NAME,
						description:
							"Create a NEW Office file (Word, Excel, PowerPoint) or a structured PDF from a document spec, only when an Office file is " +
							"what the person needs (a document to read here is an artifact). The service builds it, checks that it opens, and saves it " +
							"as a file the person can open and download. All or nothing: a spec problem comes back as a message naming what is allowed. " +
							"The full spec of each format comes with that " +
							`format's skill (${createFormats.map((f) => `${f}: \`${CREATE_SPEC_SKILL[f]}\``).join(", ")}; ` +
							"load it with load_skill before the first file of that format) and in the error of a first " +
							"call that is wrong, so a short first attempt is fine. " +
							'A designed ("fancy") PowerPoint deck is still one call: give the look as `spec.theme.design`. ' +
							"Images are files in the conversation: list them in `images` and name them the same way in the spec. " +
							"The result gives the file's name and an outline; to change the file afterwards use doc_edit with that name.",
						parameters: {
							type: "object",
							properties: {
								format: {
									type: "string",
									enum: createFormats,
									description: "The kind of file to create.",
								},
								spec: {
									type: "object",
									description:
										"The document spec for that format: an object (title, plus blocks, markdown, sheets or slides " +
										"by format), as the format's skill describes.",
								},
								file_name: {
									type: "string",
									description:
										"Name of the file, e.g. report.docx. Defaults to the spec's title. Using a name that already " +
										"exists saves a new version of that file.",
								},
								images: {
									type: "array",
									description:
										"Image files (PNG, JPEG, GIF, WebP or AVIF) the spec uses: names of images in the conversation. " +
										"An image's `image` property is the same name.",
									items: { type: "string" },
								},
							},
							required: ["format", "spec"],
						},
					},
				},
				preprompt: SHARED_CREATE_PREPROMPT,
				async execute(args, ctx) {
					const limit = countCall();
					if (limit) return { error: limit };
					if (!ctx.conversationId)
						return { error: "There is no conversation to save the file in." };
					const format = String(args.format ?? "");
					if (!(createFormats as string[]).includes(format)) {
						return { error: `\`format\` must be one of: ${createFormats.join(", ")}.` };
					}
					const specHelp = (): string => {
						const f = format as CreateFormat;
						const skill = ` (the \`${CREATE_SPEC_SKILL[f]}\` skill, if listed, also gives it with advice on how to design the file)`;
						if (turn) {
							turn.specSent ??= new Set();
							// the same format's spec is already in this turn, in an earlier error
							if (turn.specSent.has(f))
								return `\n\nThe spec of ${FORMAT_LABEL[f]} is in the earlier error above.`;
							turn.specSent.add(f);
						}
						return cutAtLine(
							`\n\nThe spec of ${FORMAT_LABEL[f]}${skill}:\n${createFormatSpec(caps, f)}`,
							MAX_SPEC_IN_ERROR
						);
					};
					const specArg = lenientArg("doc_create", "spec", args.spec, "object");
					if (!specArg.ok && specArg.reason === "undecodable") {
						return {
							error: undecodableMessage(
								"spec",
								"object",
								"create the file with fewer slides, sections or sheets, then add the rest in small calls with doc_edit (for a deck, add_slide a few slides at a time)."
							),
						};
					}
					if (!specArg.ok) {
						return { error: `Give \`spec\`: the document spec, an object.${specHelp()}` };
					}
					const spec = JSON.parse(JSON.stringify(specArg.value)) as Record<string, unknown>;

					// A template the person uploaded: its bytes travel with the request.
					let template: { name: string; bytes: Buffer; sha256: string } | undefined;
					const theme = spec.theme as Record<string, unknown> | undefined;
					if (theme && typeof theme === "object" && theme.template !== undefined) {
						const loaded = await loadDocument(ctx, theme.template);
						if (!loaded.ok) return { error: `theme.template: ${loaded.error}` };
						const name = bareName(String(theme.template)).split("/").pop() ?? "template";
						theme.template = name;
						template = { name, bytes: loaded.file.bytes, sha256: loaded.file.sha256 };
					}

					const imageList = await loadImages(ctx, args.images);
					if (!imageList.ok) return { error: imageList.error };

					let made: CreateResult;
					try {
						made = await createDocument(
							{ format: format as CreateFormat, spec },
							imageList.images,
							template,
							{ signal: ctx.abortSignal }
						);
					} catch (err) {
						// A spec the service refused: say what the format takes, so the next call can be right.
						if (err instanceof DocumentsError && err.kind === "rejected") {
							return { error: `${err.message}${specHelp()}` };
						}
						return { error: userMessage(err) };
					}
					return saveCreated(ctx, made, {
						name: createdName(args.file_name, spec.title, format),
						derivedFrom: template ? { sha256: template.sha256, name: template.name } : undefined,
						tool: DOC_CREATE_TOOL_NAME,
						summary: `created${spec.title ? `: ${String(spec.title).slice(0, 80)}` : ""}`,
						runKey: DOC_CREATE_TOOL_NAME,
						canEdit: operations.length > 0,
						turn,
					});
				},
			});
		}
	}

	if (caps.create_from_template === true) {
		tools.push({
			name: DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
					description:
						"Fill a template the person uploaded in this conversation and save the result as a NEW file (the " +
						"template is kept). Word: {{name}} placeholders in the body, tables, headers and footers. PowerPoint: " +
						"{{name}} in text boxes, placeholders and notes. Excel: cells with {{name}} (a cell holding only the " +
						"placeholder keeps the value's type: number, date, boolean) and named ranges. `values` maps each " +
						"placeholder name to its value: text, a number or a boolean; `{image, width_cm?, alt?}` where a " +
						"paragraph, shape or cell holds only that placeholder, to put a picture there; and, for an Excel " +
						"named range, a list (one value per cell). Every key must exist in the template: an unknown one " +
						"fails the whole call and lists the placeholders that do exist. Placeholders you give no value " +
						"are left as they are and listed as `unfilled`. Use doc_outline on the template first to see them " +
						"(Word and PowerPoint outlines list them). Macro-enabled templates are refused.",
					parameters: {
						type: "object",
						properties: {
							template: {
								type: "string",
								description:
									"Name of the template file in the conversation (an attachment or a file you produced), e.g. invoice.docx.",
							},
							values: {
								type: "object",
								description:
									'Placeholder name to value, e.g. {"client": "Beta plc", "total": 1250.5, "logo": {"image": "logo.png"}}.',
							},
							file_name: {
								type: "string",
								description: "Name of the new file. Defaults to the template's name with -filled.",
							},
							images: {
								type: "array",
								description:
									"Image files (PNG, JPEG, GIF, WebP or AVIF) the values use: names of images in the conversation.",
								items: { type: "string" },
							},
						},
						required: ["template", "values"],
					},
				},
			},
			preprompt: createOffered ? undefined : SHARED_CREATE_PREPROMPT,
			async execute(args, ctx) {
				const limit = countCall();
				if (limit) return { error: limit };
				if (!ctx.conversationId) return { error: "There is no conversation to save the file in." };
				const valuesArg = lenientArg("doc_create_from_template", "values", args.values, "object");
				if (!valuesArg.ok && valuesArg.reason === "undecodable") {
					return {
						error: undecodableMessage("values", "object", "fill fewer placeholders in one call."),
					};
				}
				if (!valuesArg.ok) {
					return { error: "Give `values`: an object mapping each placeholder name to its value." };
				}
				args = { ...args, values: valuesArg.value };
				if (Object.keys(args.values as object).length === 0) {
					return { error: "`values` is empty: give at least one placeholder." };
				}
				const loaded = await loadDocument(ctx, args.template);
				if (!loaded.ok) return { error: loaded.error };
				const source = loaded.file;
				const imageList = await loadImages(ctx, args.images);
				if (!imageList.ok) return { error: imageList.error };

				const base = savedName(source);
				let made: CreateResult;
				try {
					made = await createFromTemplate(
						{ name: base, bytes: source.bytes },
						{ values: args.values as Record<string, unknown> },
						imageList.images,
						{ signal: ctx.abortSignal }
					);
				} catch (err) {
					return { error: userMessage(err) };
				}
				const dot = base.lastIndexOf(".");
				const fallback =
					dot > 0 ? `${base.slice(0, dot)}-filled${base.slice(dot)}` : `${base}-filled`;
				return saveCreated(ctx, made, {
					name: createdName(args.file_name, fallback, made.format || "docx"),
					derivedFrom: { sha256: source.sha256, name: source.name },
					tool: DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
					summary: `filled from ${source.name}`,
					runKey: DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
					canEdit: operations.length > 0,
					turn,
				});
			},
		});
	}

	return tools;
}

/** Store a created file as a deliverable and answer with what the model needs to continue. */
async function saveCreated(
	ctx: BuiltinToolContext,
	made: CreateResult,
	options: {
		name: string;
		derivedFrom?: { sha256: string; name: string };
		tool: string;
		summary?: string;
		runKey: string;
		canEdit: boolean;
		turn?: DocumentTurnState;
	}
): Promise<BuiltinToolResult> {
	if (!ctx.conversationId) return { error: "There is no conversation to save the file in." };
	const stored = await storeDeliverable({
		conversationId: ctx.conversationId,
		userId: ctx.userId,
		name: options.name,
		mime: made.content_type,
		bytes: made.bytes,
		derivedFrom: options.derivedFrom,
		tool: options.tool,
		summary: options.summary,
		messageId: ctx.messageId,
	});
	if (!stored.ok) return { error: stored.error };
	// `theme.save_template`: the designed template, saved beside the deck only because it was asked for
	let templateRef: typeof stored.ref | undefined;
	if (made.template) {
		const saved = await storeDeliverable({
			conversationId: ctx.conversationId,
			userId: ctx.userId,
			name: options.name.replace(/\.[A-Za-z0-9]{1,5}$/, "") + "-template.pptx",
			mime: made.content_type,
			bytes: made.template,
			tool: options.tool,
			summary: "the deck's template",
			messageId: ctx.messageId,
		});
		if (saved.ok) templateRef = saved.ref;
	}
	options.turn?.touchedSlides.delete(stored.ref.name); // a new file: every slide is new
	if (stored.existing)
		await markCurrentVersion(ctx.conversationId, stored.ref.name, stored.ref.sha256);
	const { version } = await versionOf(ctx, stored.ref.name, stored.ref.sha256);
	const diff = (made.diff ?? []).slice(0, MAX_DIFF_LINES);
	return {
		resultText: capped({
			saved: true,
			file: stored.ref.name,
			version,
			format: made.format,
			styled_from: made.styled_from,
			...(templateRef ? { template_file: templateRef.name } : {}),
			note:
				"Saved as a file the person can open and download; refer to it by this name." +
				(options.canEdit ? " To change it later use doc_edit with this name." : ""),
			outline: made.outline,
			...(made.charts.length > 0 ? { charts: made.charts } : {}),
			...(made.notes.length > 0 ? { notes: made.notes } : {}),
			...(made.filled ? { filled: made.filled } : {}),
			...(made.unfilled && made.unfilled.length > 0
				? {
						unfilled: made.unfilled,
						unfilled_note: "These placeholders got no value and remain in the file.",
					}
				: {}),
			...(diff.length > 0 ? { diff } : {}),
			verify: verifySummary(made.verify as EditResult["verify"]),
			...(made.passed_through?.length ? { passed_through: made.passed_through } : {}),
		}),
		extraUpdates: [
			{
				type: MessageUpdateType.CodeExecution,
				subtype: MessageCodeExecutionUpdateType.Outputs,
				runKey: `${options.runKey}:${randomUUID()}`,
				files: templateRef ? [stored.ref, templateRef] : [stored.ref],
			},
		],
	};
}
