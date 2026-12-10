import { logger } from "$lib/server/logger";

export type ArgShape = "object" | "array";

export type LenientArg =
	| { ok: true; value: unknown; stringified: boolean }
	| { ok: false; reason: "missing" | "undecodable" | "shape"; value?: unknown };

const matches = (value: unknown, shape: ArgShape): boolean =>
	shape === "array"
		? Array.isArray(value)
		: typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * An object or array argument of a document tool, as a model sent it.
 *
 * Some servers (vLLM's Qwen parsers among them) hand a nested argument over as a JSON *string*
 * instead of a parsed value; a string that parses to the expected shape is accepted, once or
 * twice encoded. A string that does not parse is its own failure (`undecodable`): the text arrived
 * cut off or malformed, which is not the same as "no spec given" and needs different advice.
 */
export function lenientArg(tool: string, name: string, raw: unknown, shape: ArgShape): LenientArg {
	if (raw === undefined || raw === null) return { ok: false, reason: "missing" };
	if (matches(raw, shape)) return { ok: true, value: raw, stringified: false };
	if (typeof raw !== "string") return { ok: false, reason: "shape", value: raw };
	let value: unknown = raw;
	for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
		try {
			value = JSON.parse(value);
		} catch {
			logger.warn({ tool, argument: name, length: raw.length }, "doc_tool_argument_undecodable");
			return { ok: false, reason: "undecodable", value: raw };
		}
	}
	if (!matches(value, shape)) return { ok: false, reason: "shape", value };
	// A counter, never the content.
	logger.info({ tool, argument: name, length: raw.length }, "doc_tool_argument_stringified");
	return { ok: true, value, stringified: true };
}

/**
 * What to tell the model when an argument arrived as text that is not valid JSON: its call was most
 * likely cut off (output limit) or malformed, so asking for the same payload again would fail the
 * same way. The advice is to send less per call.
 */
export function undecodableMessage(name: string, shape: ArgShape, splitAdvice: string): string {
	return (
		`\`${name}\` arrived cut off or as text that is not valid JSON, so it could not be read as ` +
		`${shape === "array" ? "a list" : "an object"}. This usually means the call was too long and ` +
		`was truncated. Send a smaller call: ${splitAdvice}`
	);
}
