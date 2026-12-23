/**
 * Stored data is not always what its type says (a `null` written for `undefined`, a row from an
 * old version). One such value must cost its own field, never a chat's page.
 */
import type { z } from "zod";
import { logger } from "#lib/server/logger.ts";
import type { Message } from "#lib/types/Message.ts";

type Node = Record<PropertyKey, unknown>;

const isObject = (value: unknown): value is Node => !!value && typeof value === "object";

const at = (value: unknown, path: PropertyKey[]): unknown =>
	path.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), value);

/**
 * `value` as `schema` has it, leaving out what does not fit: the field itself, or where that one
 * is required, whatever holds it. Undefined when nothing is left. Changes `value`.
 */
export function tolerant<T extends z.ZodType>(
	schema: T,
	value: unknown,
	what: string,
	/** False where the same source has been logged already. */
	log = true
): z.output<T> | undefined {
	const dropped: string[] = [];
	// Bounded: data broken all over is not worth repairing field by field.
	for (let attempt = 0; attempt < 50; attempt++) {
		const parsed = schema.safeParse(value);
		if (parsed.success) {
			// Field paths only, never content.
			if (dropped.length && log) logger.warn({ what, dropped }, "api: stored data left out");
			return parsed.data;
		}
		const path = [...parsed.error.issues[0].path];
		while (path.length && at(value, path) === undefined) path.pop();
		const key = path.pop();
		if (key === undefined) break;
		const holder = at(value, path) as Node;
		if (Array.isArray(holder)) holder.splice(Number(key), 1);
		else delete holder[key];
		dropped.push([...path, key].map(String).join("."));
	}
	if (log) logger.warn({ what, dropped }, "api: stored data is off contract");
	return undefined;
}

const objects = <T>(list: T[] | undefined): T[] | undefined =>
	Array.isArray(list) ? list.filter(isObject) : undefined;

/** A stored message with what no reader can walk taken out. */
export function usableMessage(message: Message): Message {
	const updates = objects(message.updates);
	if (updates && updates.length !== message.updates?.length) {
		logger.warn({ what: "message.updates" }, "api: stored data left out");
	}
	return {
		...message,
		content: typeof message.content === "string" ? message.content : "",
		reasoning: typeof message.reasoning === "string" ? message.reasoning : undefined,
		updates,
		files: objects(message.files),
		artifactEdits: objects(message.artifactEdits),
	};
}
