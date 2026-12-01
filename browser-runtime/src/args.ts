/**
 * Lenient parsing of tool arguments. The caller is a model, and weak models send malformed calls:
 * a JSON string where an array belongs, a lone object instead of a list, a number where text is
 * wanted. What can be read unambiguously is accepted; the rest fails whole, with a message that
 * says what to send, and nothing runs.
 */

import { z } from "zod";
import {
	approvalGrantSchema,
	browserActionSchema,
	fileReadRequestSchema,
	fileWriteRequestSchema,
	type FileReadRequest,
	type FileWriteRequest,
	type ApprovalGrant,
	type BrowserAction,
} from "./contract.ts";
import { ToolError } from "./errors.ts";

const MAX_ACTIONS = 12;

function maybeJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const text = value.trim();
	if (!text || !/^[[{]/.test(text)) return value;
	try {
		return JSON.parse(text);
	} catch {
		return value;
	}
}

export function asObject(args: unknown): Record<string, unknown> {
	const value = maybeJson(args ?? {});
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new ToolError("The arguments must be a JSON object.");
	}
	return value as Record<string, unknown>;
}

const ACTION_TYPES = browserActionSchema.options.map((o) => o.shape.type.value);

function describeIssue(issue: z.ZodIssue): string {
	const where = issue.path.length > 0 ? issue.path.join(".") : "action";
	if (issue.code === "invalid_union_discriminator") {
		return `${where}: unknown type (use one of ${ACTION_TYPES.join(", ")})`;
	}
	if (issue.code === "invalid_type" && issue.received === "undefined") {
		return `${where} is required`;
	}
	return `${where}: ${issue.message}`;
}

export function parseActions(raw: unknown): BrowserAction[] {
	let value = maybeJson(raw);
	if (value && typeof value === "object" && !Array.isArray(value)) value = [value];
	if (!Array.isArray(value)) {
		throw new ToolError(
			`act needs "actions": a list such as [{"type":"click","ref":"e5"}]. Types: ${ACTION_TYPES.join(", ")}.`
		);
	}
	if (value.length === 0) throw new ToolError("act needs at least one action.");
	if (value.length > MAX_ACTIONS) throw new ToolError(`At most ${MAX_ACTIONS} actions per call.`);
	return value.map((item, i) => {
		const coerced = coerceAction(maybeJson(item));
		const parsed = browserActionSchema.safeParse(coerced);
		if (!parsed.success) {
			throw new ToolError(
				`actions[${i}] is not valid (${describeIssue(parsed.error.issues[0])}). Nothing was run.`
			);
		}
		return parsed.data;
	});
}

/** Numbers where text is meant, and `ref` sent as `[ref=e5]` or `@e5`. */
function coerceAction(item: unknown): unknown {
	if (!item || typeof item !== "object" || Array.isArray(item)) return item;
	const out: Record<string, unknown> = { ...(item as Record<string, unknown>) };
	for (const key of ["text", "value"]) {
		if (typeof out[key] === "number") out[key] = String(out[key]);
	}
	if (typeof out.ref === "string") {
		const match = /^\s*(?:\[ref=|@|\[)?([A-Za-z0-9_-]+)\]?\s*$/.exec(out.ref);
		if (match) out.ref = match[1];
	}
	return out;
}

export function parseApprovals(raw: unknown): ApprovalGrant[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	let value = maybeJson(raw);
	if (value && typeof value === "object" && !Array.isArray(value)) value = [value];
	const parsed = z.array(approvalGrantSchema).max(MAX_ACTIONS).safeParse(value);
	if (!parsed.success) {
		throw new ToolError(
			'approvals must be a list of {"index": number, "id": string, "digest": string}. Nothing was run.'
		);
	}
	return parsed.data;
}

const extractSchema = z.object({
	ref: z.string().min(1).max(64).optional(),
	mode: z.enum(["auto", "tables", "lists", "text"]).optional(),
});

/**
 * The contract's request is `{ref?, mode?}`. A request nested under `schema` (an earlier draft of
 * the contract) is accepted too; any JSON Schema in it is ignored: the runtime has no model.
 */
export function parseExtract(raw: unknown): {
	ref?: string;
	mode?: "auto" | "tables" | "lists" | "text";
} {
	const args = asObject(raw);
	const inner = maybeJson(args.schema);
	const source: Record<string, unknown> = {
		...(inner && typeof inner === "object" && !Array.isArray(inner)
			? (inner as Record<string, unknown>)
			: {}),
		...args,
	};
	const picked = {
		ref: typeof source.ref === "string" && source.ref ? coerceRef(source.ref) : undefined,
		mode: typeof source.mode === "string" ? source.mode : undefined,
	};
	const parsed = extractSchema.safeParse(picked);
	if (!parsed.success) {
		throw new ToolError('extract takes optional "ref" and "mode" (auto, tables, lists or text).');
	}
	return parsed.data;
}

function coerceRef(ref: string): string {
	return /^\s*(?:\[ref=|@|\[)?([A-Za-z0-9_-]+)\]?\s*$/.exec(ref)?.[1] ?? ref;
}

const screenshotSchema = z.object({
	ref: z.string().min(1).max(64).optional(),
	format: z.enum(["png", "jpeg"]).optional(),
	marks: z.boolean().optional(),
	maxWidth: z.number().int().min(200).max(4000).optional(),
});
export type ScreenshotArgs = z.infer<typeof screenshotSchema>;
export function parseScreenshot(raw: unknown): ScreenshotArgs {
	const args = asObject(raw);
	const parsed = screenshotSchema.safeParse({
		ref: typeof args.ref === "string" && args.ref ? coerceRef(args.ref) : undefined,
		format: args.format,
		marks: args.marks === true ? true : undefined,
		maxWidth: typeof args.maxWidth === "number" ? Math.round(args.maxWidth) : undefined,
	});
	if (!parsed.success)
		throw new ToolError(
			'screenshot takes an optional "ref", "format" (png or jpeg), "marks" (true) and "maxWidth" (200 to 4000).'
		);
	return parsed.data;
}

const querySchema = z.object({
	selector: z.string().min(1).max(300),
	limit: z.number().int().min(1).max(50).optional(),
});
export function parseQuery(raw: unknown): z.infer<typeof querySchema> {
	const args = asObject(raw);
	const parsed = querySchema.safeParse({
		selector: typeof args.selector === "string" ? args.selector.trim() : undefined,
		limit: typeof args.limit === "number" ? Math.round(args.limit) : undefined,
	});
	if (!parsed.success)
		throw new ToolError(
			'query takes a CSS "selector" (for example textarea[name=Notes] or a.project) and an optional "limit" (1 to 50).'
		);
	return parsed.data;
}

/** `file_read {id, offset, length}`, read strictly: it is called by Cerea, never by a model. */
export function parseFileRead(raw: unknown): FileReadRequest {
	const parsed = fileReadRequestSchema.safeParse(asObject(raw));
	if (!parsed.success) {
		throw new ToolError(
			`file_read needs {id, offset, length}: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`
		);
	}
	return parsed.data;
}

/** `file_write {id, name, size, sha256, offset, data}`, read strictly. */
export function parseFileWrite(raw: unknown): FileWriteRequest {
	const parsed = fileWriteRequestSchema.safeParse(asObject(raw));
	if (!parsed.success) {
		throw new ToolError(
			`file_write needs {id, name, size, sha256, offset, data}: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`
		);
	}
	return parsed.data;
}
