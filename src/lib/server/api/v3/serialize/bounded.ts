/**
 * Keeps a published update small: no bytes (they are named by the file that holds them, where one
 * does), and long tool values cut, so that a page of messages stays light.
 */
import { createHash } from "node:crypto";
import type { FileRefs } from "./files.ts";

/** About how many characters of one tool's values a message or a stream carries. */
export const TOOL_VALUE_CHARS = 16 * 1024;

const LEFT_OUT = "[binary data left out]";
const DATA_URL = /(data:[\w.+/-]{0,100};base64,)[A-Za-z0-9+/=]{64,}/g;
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

/** Whether `object[key]` holds a file's bytes, as MCP content and screenshots carry them. */
const holdsBytes = (object: Record<string, unknown>, key: string) =>
	key === "blob" ||
	key === "base64" ||
	(key === "data" &&
		(typeof object.mimeType === "string" ||
			typeof object.mime === "string" ||
			object.type === "image" ||
			object.type === "audio"));

export async function withoutBytes(value: unknown, files: FileRefs): Promise<unknown> {
	if (typeof value === "string") return text(value);
	if (Array.isArray(value)) {
		const out = [];
		for (const child of value) out.push(await withoutBytes(child, files));
		return out;
	}
	if (!value || typeof value !== "object" || value instanceof Date) return value;
	const object = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(object)) {
		if (typeof child === "string" && child && holdsBytes(object, key)) {
			const bytes = Buffer.from(child, "base64");
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			Object.assign(out, { omitted: true, size: bytes.length }, await files.holding(sha256));
		} else {
			out[key] = await withoutBytes(child, files);
		}
	}
	return out;
}

/** `value` with no more than about `TOOL_VALUE_CHARS` characters, and whether anything went. */
export function cut<T>(value: T): { value: T; truncated: boolean } {
	let left = TOOL_VALUE_CHARS;
	let truncated = false;
	const walk = (node: unknown): unknown => {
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
		if (!node || typeof node !== "object" || node instanceof Date) {
			left = Math.max(0, left - 8);
			return node;
		}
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
