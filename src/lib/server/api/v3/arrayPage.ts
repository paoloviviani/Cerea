/** A cursor page of a list that is built whole, such as the model catalogue. */
import { z } from "zod";
import { decodeCursor, encodeCursor } from "./cursor.ts";

/** The last item sent, and where it was in case it has gone since. */
const position = z.object({ after: z.string(), index: z.number().int().min(0) });

export function pageOfArray<T>(
	list: string,
	items: readonly T[],
	idOf: (item: T) => string,
	{ cursor, limit }: { cursor?: string; limit: number }
): { items: T[]; nextCursor: string | null } {
	let start = 0;
	if (cursor) {
		const { after, index } = decodeCursor(list, position, cursor);
		const found = items.findIndex((item) => idOf(item) === after);
		start = found >= 0 ? found + 1 : index;
	}
	const page = items.slice(start, start + limit);
	const last = page.at(-1);
	const next = start + page.length;
	return {
		items: page,
		nextCursor:
			last && next < items.length
				? encodeCursor(list, position, { after: idOf(last), index: next - 1 })
				: null,
	};
}

const key = z.object({ after: z.string() });

/**
 * A page in id order, the cursor meaning "the ids after this one": for a list asked afresh for each
 * page from someone whose order changes between calls, where a position would skip items.
 */
export function pageById<T>(
	list: string,
	items: readonly T[],
	idOf: (item: T) => string,
	{ cursor, limit }: { cursor?: string; limit: number }
): { items: T[]; nextCursor: string | null } {
	const after = cursor ? decodeCursor(list, key, cursor).after : null;
	const rest = items
		.filter((item) => after === null || idOf(item) > after)
		.sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
	const page = rest.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page,
		nextCursor:
			last && rest.length > page.length ? encodeCursor(list, key, { after: idOf(last) }) : null,
	};
}
