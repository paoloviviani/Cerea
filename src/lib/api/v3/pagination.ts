/**
 * Lists take an opaque `cursor` and a `limit`, and answer `items` and `nextCursor` (ADR 0169,
 * section 10). The cursor itself is made and checked by `#lib/server/api/v3/cursor.ts`.
 */
import { z } from "zod";

/** The query fields of a list, to spread into an entry's `query` object. */
export function pageQuery(defaultLimit = 30, maxLimit = 100) {
	return {
		cursor: z.string().min(1).max(2048).optional(),
		limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
	};
}

export function pageOf<T extends z.ZodType>(item: T) {
	return z.object({
		items: z.array(item),
		nextCursor: z.string().nullable().describe("Null on the last page."),
	});
}
