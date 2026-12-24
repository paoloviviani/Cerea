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

/**
 * A fresh read of the top of a list, newest first, folded into the listed rows: unchanged rows
 * keep their objects, and rows older than all that was read (paged in earlier) stay, with the
 * cursor that followed them.
 */
export function mergeHead<T extends Listed>(
	listed: T[],
	cursor: string | null | undefined,
	head: { chats: T[]; nextCursor: string | null }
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
			? listed.filter((row) => !read.has(String(row.id)) && at(row) < at(last))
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
