/** A cursor page of a list that is built whole, such as the model catalogue. */
import { z } from "zod";
import { decodeCursor, encodeCursor } from "./cursor.ts";

/** The last item sent, and where it was in case it has gone since. */
const place = z.object({ after: z.string(), index: z.number().int().min(0) });

export function pageOfArray<T>(
	list: string,
	items: readonly T[],
	idOf: (item: T) => string,
	{ cursor, limit }: { cursor?: string; limit: number }
): { items: T[]; nextCursor: string | null } {
	let start = 0;
	if (cursor) {
		const { after, index } = decodeCursor(list, place, cursor);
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
				? encodeCursor(list, place, { after: idOf(last), index: next - 1 })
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

const position = z.object({ key: z.string(), id: z.string() });
type Position = z.infer<typeof position>;

/**
 * A page of a list ordered by a key of its items, the id settling two alike. The cursor means
 * "after this position", so items removed between pages move nothing past it.
 */
export function pageByKey<T>(
	list: string,
	items: readonly T[],
	positionOf: (item: T) => Position,
	{ cursor, limit, descending }: { cursor?: string; limit: number; descending?: boolean }
): { items: T[]; nextCursor: string | null } {
	const way = descending ? -1 : 1;
	const order = (a: Position, b: Position) =>
		way * (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	const after = cursor ? decodeCursor(list, position, cursor) : null;
	const rest = items
		.map((item) => ({ item, at: positionOf(item) }))
		.filter(({ at }) => !after || order(at, after) > 0)
		.sort((a, b) => order(a.at, b.at));
	const page = rest.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(({ item }) => item),
		nextCursor: last && rest.length > page.length ? encodeCursor(list, position, last.at) : null,
	};
}

/** `pageByKey` over the creation dates: oldest first, or newest first with `newestFirst`. */
export function pageByCreation<T extends { createdAt: string | Date; id: string }>(
	list: string,
	items: readonly T[],
	{ cursor, limit, newestFirst }: { cursor?: string; limit: number; newestFirst?: boolean }
): { items: T[]; nextCursor: string | null } {
	return pageByKey(
		list,
		items,
		({ createdAt, id }) => ({
			key: typeof createdAt === "string" ? createdAt : createdAt.toISOString(),
			id,
		}),
		{ cursor, limit, descending: newestFirst }
	);
}
