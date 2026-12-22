/**
 * Keeps a published update small: no bytes (they are named by the file that holds them, where one
 * does), and long tool values cut, so that a page of messages stays light.
 */
import { createHash } from "node:crypto";
import type { FileRefs } from "./files.ts";

/** About how many characters of one tool's values a message or a stream carries. */
export const TOOL_VALUE_CHARS = 16 * 1024;

const LEFT_OUT = "[binary data left out]";
/** With its parameters, as in `data:text/plain;charset=utf-8;base64,`. */
const DATA_URL =
	/(data:[\w.+/-]{0,100}(?:; ?[\w.+-]{1,50}=(?:"[^"\r\n]{0,100}"|[\w.+%'-]{0,100})){0,8};base64,)[A-Za-z0-9+/=]{64,}/g;
/** Shorter than this, a value under a key that names bytes is left as it is. */
const KEYED_BASE64_MIN = 64;
/** A string this long of base64 letters alone, in all three cases, is not prose. */
const BARE_BASE64_MIN = 1024;

function text(value: string): string {
	if (
		value.length >= BARE_BASE64_MIN &&
		!/[^A-Za-z0-9+/=_\r\n-]/.test(value) &&
		/[a-z]/.test(value) &&
		/[A-Z]/.test(value) &&
		/[0-9]/.test(value)
	) {
		return LEFT_OUT;
	}
	return value.includes(";base64,") ? value.replace(DATA_URL, `$1${LEFT_OUT}`) : value;
}

/** Whether `object[key]` is where MCP content and screenshots carry a file's bytes. */
const namesBytes = (object: Record<string, unknown>, key: string) =>
	key === "blob" ||
	key === "base64" ||
	(key === "data" &&
		(typeof object.mimeType === "string" ||
			typeof object.mime === "string" ||
			object.type === "image" ||
			object.type === "audio"));

/** Long, and base64 from end to end (lines may be wrapped): the key alone does not say so. */
function isBase64(value: string): boolean {
	if (value.length < KEYED_BASE64_MIN) return false;
	const joined = value.replace(/[\r\n]/g, "");
	return joined.length % 4 !== 1 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(joined);
}

export interface Leaving {
	files: FileRefs;
	/**
	 * Leave out only what a file of the chat holds, which is then named. Otherwise bytes go, and so
	 * does base64 inside a text.
	 */
	whole?: boolean;
	/** Values passed as they are: what the user is asked to approve is cut openly, never emptied. */
	keep?: ReadonlySet<unknown>;
	/** Set when something went that `whole` would give. */
	leftOut?: boolean;
}

export async function withoutBytes(value: unknown, how: Leaving): Promise<unknown> {
	if (how.keep?.has(value)) return value;
	if (typeof value === "string") {
		if (how.whole) return value;
		const out = text(value);
		if (out !== value) how.leftOut = true;
		return out;
	}
	if (Array.isArray(value)) {
		const out = [];
		for (const child of value) out.push(await withoutBytes(child, how));
		return out;
	}
	if (!value || typeof value !== "object" || value instanceof Date) return value;
	const object = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	let omitted: Record<string, unknown> | undefined;
	for (const [key, child] of Object.entries(object)) {
		if (typeof child === "string" && namesBytes(object, key) && isBase64(child)) {
			const bytes = Buffer.from(child, "base64");
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			const held = await how.files.holding(sha256);
			if (how.whole && !("fileId" in held)) {
				out[key] = child;
				continue;
			}
			if (!("fileId" in held)) how.leftOut = true;
			omitted = { omitted: true, size: bytes.length, ...held };
		} else {
			out[key] = await withoutBytes(child, how);
		}
	}
	// Last, so that a `size` the object came with does not stand for the bytes left out.
	return omitted ? { ...out, ...omitted } : out;
}

/** What each value costs besides its text, so that a great many empty ones still count. */
const NODE_CHARS = 8;

/** `value` with no more than about `TOOL_VALUE_CHARS` characters, and whether anything went. */
export function cut<T>(value: T): { value: T; truncated: boolean } {
	let left = TOOL_VALUE_CHARS;
	let truncated = false;
	const walk = (node: unknown): unknown => {
		left = Math.max(0, left - NODE_CHARS);
		if (typeof node === "string") {
			if (node.length <= left) {
				left -= node.length;
				return node;
			}
			truncated = true;
			const kept = node.slice(0, left);
			left = 0;
			// Never half of a surrogate pair.
			return /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
		}
		if (!node || typeof node !== "object" || node instanceof Date) return node;
		const list = Array.isArray(node);
		const kept: Array<[string, unknown]> = [];
		for (const [key, child] of Object.entries(node)) {
			if (left <= 0) {
				truncated = true;
				break;
			}
			if (!list) left = Math.max(0, left - key.length);
			kept.push([key, walk(child)]);
		}
		return list ? kept.map(([, child]) => child) : Object.fromEntries(kept);
	};
	return { value: walk(value) as T, truncated };
}

/** No one field of a step takes more than this. */
const STEP_FIELD_CHARS = 1000;

/**
 * A helper's steps, the newest that fit. Whole steps go, never a field of one: each has fields a
 * reader needs.
 */
export function lastSteps<T extends object>(steps: T[]): { value: T[]; truncated: boolean } {
	let left = TOOL_VALUE_CHARS;
	let truncated = false;
	const kept: T[] = [];
	for (let i = steps.length - 1; i >= 0; i--) {
		let cost = NODE_CHARS;
		const step = Object.fromEntries(
			Object.entries(steps[i]).map(([key, field]) => {
				const long = typeof field === "string" && field.length > STEP_FIELD_CHARS;
				const short = long
					? field.slice(0, STEP_FIELD_CHARS).replace(/[\uD800-\uDBFF]$/, "")
					: field;
				truncated ||= long;
				cost += NODE_CHARS + (typeof short === "string" ? short.length : 0);
				return [key, short];
			})
		) as T;
		if (cost > left) return { value: kept.reverse(), truncated: true };
		left -= cost;
		kept.push(step);
	}
	return { value: kept.reverse(), truncated };
}
