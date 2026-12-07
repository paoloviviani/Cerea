import { randomUUID } from "node:crypto";
import { collections } from "$lib/server/database";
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
} from "$lib/server/documents/client";
import { markCurrentVersion } from "$lib/server/execution/deliverables";
import {
	ASSISTANT_EDITING_MAX_MS,
	ASSISTANT_EDITING_TAIL_MS,
	markAssistantEditing,
} from "$lib/server/euroOffice/liveDocumentStore";
import {
	readAheadForAssistant,
	snapshotBeforeAssistant,
	snapshotWorking,
	storeAssistantDeliverable as storeDeliverable,
} from "$lib/server/euroOffice/liveDocument";
import {
	applyLive,
	liveOutline,
	liveRead,
	openLive,
	translateOperations,
	type LiveHandle,
} from "$lib/server/euroOffice/liveTools";
import { coeditorSettings, stopParticipant } from "$lib/server/euroOffice/participant";
import { officeExtension } from "$lib/server/euroOffice/kinds";
import { logger } from "$lib/server/logger";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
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
import { syncOpenEditor } from "$lib/server/euroOffice/commandService";
import { EDITOR_TOOL, editorNewsFor } from "$lib/server/euroOffice/store";

export const DOC_OUTLINE_TOOL_NAME = "doc_outline";
export const DOC_READ_TOOL_NAME = "doc_read";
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
	return text.slice(0, at > 0 ? at : room) + marker;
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
		", and no other edit. Call doc_outline first (fields have `rect`, `label`, `table`); map values by " +
		"label and position, never by name order. fill_form `values`: text; true/false or a checkbox's " +
		"on-state; a radio option; a list option's value or label (a list for a multi-select). Never " +
		"`flatten` unless the user asks: it saves <name>-flattened.pdf. Signed and XFA PDFs cannot be " +
		"filled. Values are vector text (Helvetica): sharp in the file; macOS Preview shows them soft " +
		"until a field is clicked (a viewer quirk). If it will be sent or printed and must look the same " +
		"everywhere, offer the flattened copy. " +
		(place
			? "place_text writes text at positions on a PDF with no fields; refused on one with fields " +
				"unless allow_on_form. "
			: "") +
		"Latin text only. "
	);
}

/** The preprompt of the document tools. place_text is named only when the service offers it. */
function sharedPreprompt(caps: DocumentCapabilities): string {
	const place = caps.formats.pdf?.operations.includes("place_text") === true;
	return (
		(coeditorSettings()
			? "When the person has a Word, Excel or PowerPoint file open in their Office editor, doc_outline and doc_read " +
				"give the open document as it is right now (their typing included) and doc_edit changes it live, as " +
				'"Cerea assistant", directly (tracked changes only when they ask for them); the result says so. ' +
				"A call with an operation that cannot be made live is applied to the saved copy instead, and says so. "
			: "") +
		"Word, Excel and PowerPoint files: use doc_outline to see a file's structure, doc_read for exact content, " +
		"and doc_edit to change it. Never write code to edit a supplied Office file, and never rewrite a whole file " +
		"to change a part of it; the edit tools touch only what the operations name. Files are given by name (an " +
		"attachment, or a file you produced); an edit is saved as a new version under the same name, and the " +
		"user's original stays as it was. doc_outline lists a file's versions; `version` works from an earlier one. To fill a PDF form, doc_outline lists its fields and doc_edit fill_form " +
		"fills them; " +
		(place ? "to write on a PDF without fields, doc_edit place_text; " : "") +
		"fill form fields only with fill_form; never touch a digitally signed PDF, flatten unasked or rebuild a form in the sandbox."
	);
}

const CREATE_LABEL: Record<CreateFormat, string> = FORMAT_LABEL;

/** Shared definitions printed once and referred to by name (the theme, a text run, a table cell). */
type Aliases = Map<string, string>;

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
	return Object.entries(schema.properties ?? {})
		.filter(([key]) => key !== "type")
		.map(([key, value]) => {
			const hint =
				notes &&
				typeof value.description === "string" &&
				value.description.length <= 110 &&
				!aliases?.has(JSON.stringify(value))
					? ` (${value.description})`
					: "";
			return `${key}${required.has(key) ? "" : "?"}: ${describeSchema(value, depth, aliases)}${hint}`;
		})
		.join(", ");
}

/** A block as `table{header?: string[], rows: ...}`; the block's name is its `type`. */
export function describeBlock(name: string, schema: JsonSchema, aliases?: Aliases): string {
	return `${name}{${propertyList(schema, 2, true, aliases)}}`;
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
	const rows = first?.blocks.table?.properties?.rows;
	define("Cell", rows?.items?.items, 2);
	const item = Object.values(first?.blocks ?? {}).find((b) => b.$defs)?.$defs as
		Record<string, JsonSchema> | undefined;
	if (item?.item) {
		legend.push({ name: "item", line: `item = ${describeSchema(item.item, 2, aliases)}` });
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
		describeBlock(name, schema, aliases)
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
	"To make a NEW Word, Excel, PowerPoint or PDF file, use doc_create (or doc_create_from_template for a " +
	"template the person uploaded). These tools are the only way to create documents here: the service builds, " +
	"checks and saves the file, and you never write code for a document or handle its bytes. Charts and images " +
	"go inside the spec (a chart is a chart block; an image you made in the sandbox is passed by name). Say in " +
	"a line what the file contains and anything you could not do.";

function userMessage(error: unknown): string {
	if (error instanceof DocumentsError) return error.message;
	logger.error({ err: error }, "document_tool_failed");
	return "The document tool failed.";
}

/** The person's display name, the default author of tracked changes. */
async function authorFor(userId: BuiltinToolContext["userId"]): Promise<string> {
	if (!userId) return "Cerea";
	const user = await collections.users
		.findOne({ _id: userId }, { projection: { name: 1, username: 1 } })
		.catch(() => null);
	return (user?.name || user?.username || "Cerea").slice(0, 120);
}

/** The open document for a call on the latest version of an Office file, else nothing (or why not). */
async function liveFor(
	ctx: BuiltinToolContext,
	reference: unknown,
	version: unknown
): Promise<{ live?: LiveHandle; note?: string }> {
	if (!ctx.conversationId || typeof reference !== "string") return {};
	if (version !== undefined && version !== null && version !== "") return {};
	const name = bareName(reference);
	if (!officeExtension(name)) return {};
	const opened = await openLive(ctx.conversationId, name);
	if (opened.ok) return { live: opened.live };
	return opened.quiet
		? {}
		: {
				note: `${name} is open in the person's editor, but ${opened.reason}: this is its saved copy, which may be behind what they see.`,
			};
}

type Loaded =
	| {
			ok: true;
			file: Extract<ConversationFile, { ok: true }>;
			/** News for the assistant: the user edited this file in the Office editor since it last read it. */
			editorNews?: string;
			/** Called when a result carrying the news is on its way: only then is the news used up. */
			newsSeen?: () => Promise<void>;
	  }
	| { ok: false; error: string };

async function loadDocument(
	ctx: BuiltinToolContext,
	reference: unknown,
	rawVersion?: unknown,
	extraNote?: string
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
	// A user with the file open in the Office editor: have it saved first, so the tool sees their edits.
	await syncOpenEditor(ctx.conversationId, bareName(reference)).catch(() => undefined);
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
		: file.origin === "output" && file.tool === EDITOR_TOOL
			? await editorNewsFor(ctx.conversationId, file.name, file.sha256).catch(() => null)
			: null;
	const text = [extraNote, news?.text].filter(Boolean).join(" ");
	return {
		ok: true,
		file,
		...(text ? { editorNews: text, ...(news ? { newsSeen: news.markSeen } : {}) } : {}),
	};
}

type LoadedImages =
	{ ok: true; images: Array<{ name: string; bytes: Buffer }> } | { ok: false; error: string };

/** The image files a call names: attachments, files produced earlier, sandbox outputs. */
async function loadImages(ctx: BuiltinToolContext, references: unknown): Promise<LoadedImages> {
	const conversationId = ctx.conversationId;
	if (!conversationId)
		return { ok: false, error: "There is no conversation to take the files from." };
	const branch = await branchOfCall(ctx);
	const images: Array<{ name: string; bytes: Buffer }> = [];
	for (const reference of Array.isArray(references) ? references : []) {
		if (typeof reference !== "string" || !reference.trim()) continue;
		const image = await findConversationFile(conversationId, reference, {
			prefer: "output",
			branch,
		});
		if (!image.ok) return { ok: false, error: image.error };
		images.push({ name: bareName(reference), bytes: image.bytes });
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
		? `${text.slice(0, MAX_RESULT_CHARS)}... [cut: ${text.length - MAX_RESULT_CHARS} more characters; ask for a narrower target]`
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
/**
 * `doc_edit` on a document the person has open (ADR 0135 §3): the operations are applied in the open
 * document through the assistant's participant, direct unless `track_changes`. The person's own
 * unsaved typing is saved and kept as a version first ("Before the assistant's changes"), so the
 * assistant's changes can be undone by restoring it; after the operations the editor saves and the
 * result is kept as the assistant's version of the reply (one per reply once the per-reply rule
 * lands: it is the same `storeDeliverable` path).
 */
async function editLive(
	ctx: BuiltinToolContext,
	live: LiveHandle,
	translated: Extract<ReturnType<typeof translateOperations>, { ok: true }>,
	args: Record<string, unknown>,
	canTrack: boolean,
	turn: DocumentTurnState | undefined
): Promise<BuiltinToolResult> {
	// The pane says "Cerea assistant is editing" from here until a few seconds past the end.
	const conversationId = ctx.conversationId;
	if (conversationId)
		await markAssistantEditing(conversationId, live.name, ASSISTANT_EDITING_MAX_MS);
	try {
		return await editLiveNow(ctx, live, translated, args, canTrack, turn);
	} finally {
		if (conversationId)
			await markAssistantEditing(conversationId, live.name, ASSISTANT_EDITING_TAIL_MS);
	}
}

async function editLiveNow(
	ctx: BuiltinToolContext,
	live: LiveHandle,
	translated: Extract<ReturnType<typeof translateOperations>, { ok: true }>,
	args: Record<string, unknown>,
	canTrack: boolean,
	turn: DocumentTurnState | undefined
): Promise<BuiltinToolResult> {
	const conversationId = ctx.conversationId;
	if (!conversationId) return { error: "There is no conversation to save the file in." };
	const name = live.name;
	const track = canTrack && args.track_changes === true && live.editor === "word";
	// What the person typed so far is in the working copy, and in a version of its own before the assistant writes.
	await syncOpenEditor(conversationId, name).catch(() => undefined);
	await snapshotBeforeAssistant(conversationId, name);
	let outcome: Awaited<ReturnType<typeof applyLive>>;
	try {
		outcome = await applyLive(live, translated);
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "live_edit_failed");
		return {
			error:
				"The edit could not be made in the open document (the live editing service did not answer). " +
				"Nothing was reported as changed; read the document again, and try once more.",
		};
	}
	if (!outcome.ok && outcome.applied === 0) return { error: outcome.error };

	// The editor saves what the assistant did, and that is kept as the assistant's version.
	await syncOpenEditor(conversationId, name).catch(() => undefined);
	const summary = operationsSummary(args.operations as unknown[]);
	const snapshot = await snapshotWorking({
		conversationId,
		userId: ctx.userId,
		name,
		reason: "assistant",
		messageId: ctx.messageId,
		sessionKey: live.key,
		tool: DOC_EDIT_TOOL_NAME,
		summary,
	}).catch((err) => {
		logger.warn({ err: (err as Error)?.message }, "live_edit_snapshot_failed");
		return { kind: "nothing" as const };
	});
	if (turn && live.editor === "slide") {
		const slides = slidesTouched(args.operations as unknown[]);
		if (slides.length > 0) turn.touchedSlides.set(name, slides);
	}
	const saved = snapshot.kind === "stored" ? snapshot : null;
	const body = {
		live: true,
		saved: saved !== null,
		file: name,
		...(saved ? { version: saved.version } : {}),
		...(outcome.ok
			? { applied: outcome.applied }
			: { applied_before_stop: outcome.applied, error: outcome.error }),
		tracked: track,
		note:
			(track
				? 'Applied in the open document as tracked changes by "Cerea assistant" (the person accepts or rejects them in Review). '
				: 'Applied directly in the open document, as "Cerea assistant": the person sees it now. ') +
			(saved
				? "It is kept as a version of the file (the person's own typing before it is a version of its own), so it can be restored."
				: "No new version was made yet: it will be kept when the editor saves or closes."),
	};
	return {
		resultText: capped(body),
		...(saved
			? {
					extraUpdates: [
						{
							type: MessageUpdateType.CodeExecution,
							subtype: MessageCodeExecutionUpdateType.Outputs,
							runKey: `${DOC_EDIT_TOOL_NAME}:${randomUUID()}`,
							files: [saved.ref],
						} satisfies MessageUpdate,
					],
				}
			: {}),
	};
}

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
						"positions) and, when it has a form, its fields (name, type, page, current value, allowed values, " +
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
				const open = await liveFor(ctx, args.file, args.version);
				if (open.live) {
					try {
						return {
							resultText: capped({
								file: open.live.name,
								...(await liveOutline(open.live)),
							}),
						};
					} catch (err) {
						logger.warn({ err: (err as Error)?.message }, "live_outline_failed");
						open.note = `${open.live.name} is open in the person's editor, but its live content could not be read: this is the saved copy, which may be behind what they see.`;
					}
				}
				const loaded = await loadDocument(ctx, args.file, args.version, open.note);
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
				if (!Array.isArray(args.targets) || args.targets.length === 0) {
					return { error: "Give `targets`: a non-empty list of what to read." };
				}
				const open = await liveFor(ctx, args.file, args.version);
				if (open.live) {
					try {
						const read = await liveRead(open.live, args.targets);
						if (!read.ok) return { error: read.error };
						return {
							resultText: capped({
								live: true,
								file: open.live.name,
								note: "The open document as it is right now, including what the person has typed.",
								content: read.content,
							}),
						};
					} catch (err) {
						logger.warn({ err: (err as Error)?.message }, "live_read_failed");
						open.note = `${open.live.name} is open in the person's editor, but its live content could not be read: this is the saved copy, which may be behind what they see.`;
					}
				}
				const loaded = await loadDocument(ctx, args.file, args.version, open.note);
				if (!loaded.ok) return { error: loaded.error };
				if (/\.pdf$/i.test(loaded.file.name)) {
					return {
						error:
							"doc_read does not apply to a PDF: doc_outline lists its pages and form fields, and its text " +
							"is already in the conversation.",
					};
				}
				try {
					const content = await readDocument(loaded.file, args.targets, {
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
						(coeditorSettings()
							? "A file the person has open in the Office editor is edited live instead, in the open document " +
								"(the operations replace_text, set_paragraph_text, insert_paragraph_after, set_table_cell and " +
								"add_comment with `find` for Word; set_cells for Excel; set_placeholder_text for PowerPoint, " +
								"with a shape number as `placeholder`): one version per reply, kept for you to restore. " +
								"Anything else in the call makes the whole call apply to the saved copy, and the result says so. "
							: "") +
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
												"Word only: record the edit as tracked changes the person can accept or reject.",
										},
										author: {
											type: "string",
											description:
												"Author shown on tracked changes; defaults to the person's name.",
										},
									}
								: {}),
							images: {
								type: "array",
								description:
									"Image files (PNG, JPEG or GIF) the operations use: names of images in the conversation. " +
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
				const restoring =
					args.version !== undefined &&
					args.version !== null &&
					args.version !== "" &&
					(args.operations === undefined ||
						args.operations === null ||
						(Array.isArray(args.operations) && args.operations.length === 0));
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
				// A file the person has open in the Office editor: the edit goes into the open document, live.
				let liveNote: string | undefined;
				let liveHandle: LiveHandle | undefined;
				const wantsImages = Array.isArray(args.images) && args.images.length > 0;
				if (!restoring && !wantsImages) {
					const open = await liveFor(ctx, args.file, args.version);
					liveNote = open.note;
					if (open.live) {
						const editor = open.live.editor;
						const translated = translateOperations(editor, args.operations as unknown[], {
							track: canTrack && args.track_changes === true,
						});
						if (!translated.ok) {
							liveHandle = open.live;
							liveNote =
								`${open.live.name} is open in the person's editor, but ${translated.unsupported.join(", ")} cannot be ` +
								"made in an open document: the edit was applied to the saved copy instead, and their editor reloads onto it.";
						} else {
							return await editLive(ctx, open.live, translated, args, canTrack, turn);
						}
					}
				}
				const loaded = await loadDocument(ctx, args.file, args.version, liveNote);
				if (!loaded.ok) return { error: loaded.error };
				const source = loaded.file;
				const startedFrom = `version ${source.version}${source.version === source.currentVersion ? " (the latest)" : ""}`;

				const imageList = await loadImages(ctx, args.images);
				if (!imageList.ok) return { error: imageList.error };
				const images = imageList.images;

				const track = canTrack && args.track_changes === true;
				const request = {
					operations: (args.operations ?? []) as unknown[],
					...(track
						? {
								track_changes: true,
								author:
									typeof args.author === "string" && args.author.trim()
										? args.author.trim().slice(0, 120)
										: await authorFor(ctx.userId),
							}
						: {}),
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
				// The editor reloads onto this version: the assistant's place in the old session is gone.
				if (liveHandle) await stopParticipant(liveHandle.key);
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
							"Create a NEW Word, Excel, PowerPoint or PDF file from a document spec. The service builds it, " +
							"checks that it opens, and saves it as a file the person can open and download; you never write " +
							"code for it. All or nothing: a spec problem comes back as a message naming what is allowed. " +
							"The full spec of each format (blocks, sheets, slides, theme, charts, cells) comes with that " +
							`format's skill when it is listed in your skills (${createFormats.map((f) => `${f}: \`${CREATE_SPEC_SKILL[f]}\``).join(", ")}; ` +
							"load it with load_skill before the first file of that format), and in the error of a first " +
							"call that is wrong, so a short first attempt is fine. " +
							"Images are files in the " +
							"conversation: list them in `images` and name them the same way in the spec. The result gives " +
							"the file's name and an outline; to change the file afterwards use doc_edit with that name.",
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
										"Image files (PNG, JPEG or GIF) the spec uses: names of images in the conversation. " +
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
					if (!args.spec || typeof args.spec !== "object" || Array.isArray(args.spec)) {
						return { error: `Give \`spec\`: the document spec, an object.${specHelp()}` };
					}
					const spec = JSON.parse(JSON.stringify(args.spec)) as Record<string, unknown>;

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
									"Image files (PNG, JPEG or GIF) the values use: names of images in the conversation.",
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
				if (!args.values || typeof args.values !== "object" || Array.isArray(args.values)) {
					return { error: "Give `values`: an object mapping each placeholder name to its value." };
				}
				if (Object.keys(args.values).length === 0) {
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
				files: [stored.ref],
			},
		],
	};
}
