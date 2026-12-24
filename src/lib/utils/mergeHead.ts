import { reconcileById } from "./reconcileById.ts";

interface Listed {
	id: { toString(): string } | string;
	model?: string;
	updatedAt: Date;
	lastActivityAt?: Date;
}

/** How many rows to read again from the top to cover what is listed; the API gives at most 100. */
export const headLimit = (listed: number) => Math.min(100, Math.max(30, listed));

const at = (row: Listed) => (row.lastActivityAt ?? row.updatedAt).getTime();

interface Archived {
	id: { toString(): string } | string;
	archivedAt?: Date;
}

/** The Archived list's order: by archiving, then by id. */
export function archivedEarlier(row: Archived, last: Archived): boolean {
	const [a, b] = [row.archivedAt?.getTime() ?? 0, last.archivedAt?.getTime() ?? 0];
	return a < b || (a === b && String(row.id) < String(last.id));
}

/**
 * A fresh read of the top of a list, newest first, folded into the listed rows: unchanged rows
 * keep their objects, and rows below all that was read (paged in earlier) stay, with the
 * cursor that followed them. `below` is the list's order, by activity unless given.
 */
export function mergeHead<T extends Listed>(
	listed: T[],
	cursor: string | null | undefined,
	head: { chats: T[]; nextCursor: string | null },
	isBelow: (row: T, last: T) => boolean = (row, last) => at(row) < at(last)
): { rows: T[]; nextCursor: string | null } {
	const known = new Map(listed.map((row) => [String(row.id), row]));
	const fresh = head.chats.map((row) => {
		// A chat without a model of its own keeps the one it is shown with.
		const model = row.model ?? known.get(String(row.id))?.model;
		// Otherwise the answer is the row: it leaves out what is no longer so (project, unread).
		return { ...row, ...(model ? { model } : {}) } as T;
	});
	const read = new Set(fresh.map((row) => String(row.id)));
	const last = fresh.at(-1);
	const below =
		head.nextCursor !== null && last
			? listed.filter((row) => !read.has(String(row.id)) && isBelow(row, last))
			: [];
	const rows = reconcileById(
		listed as (T & { id: string })[],
		[...fresh, ...below] as (T & { id: string })[]
	) as T[];
	return {
		rows,
		nextCursor: below.length && cursor !== undefined ? cursor : head.nextCursor,
	};
}
