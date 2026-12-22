/**
 * The opaque list cursor (ADR 0169, section 10): versioned, tied to the list that made it, and
 * checked against that list's own schema when it comes back.
 */
import type { z } from "zod";
import { ApiProblem } from "./problem.ts";

const VERSION = 1;

export function encodeCursor<S extends z.ZodType>(
	list: string,
	schema: S,
	position: z.input<S>
): string {
	return Buffer.from(JSON.stringify([VERSION, list, schema.parse(position)])).toString("base64url");
}

export function decodeCursor<S extends z.ZodType>(
	list: string,
	schema: S,
	cursor: string
): z.output<S> {
	const invalid = () => new ApiProblem("invalid_cursor", "This cursor is not valid here.");
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch {
		throw invalid();
	}
	if (!Array.isArray(value) || value.length !== 3 || value[0] !== VERSION || value[1] !== list) {
		throw invalid();
	}
	const parsed = schema.safeParse(value[2]);
	if (!parsed.success) throw invalid();
	return parsed.data;
}
