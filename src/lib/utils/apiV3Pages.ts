/** A whole list of `/api/v3`, page after page, for the screens that show all of it. */
import { apiV3 } from "#lib/utils/apiV3.ts";

export async function apiV3All<T>(path: string, limit: number): Promise<T[]> {
	const items: T[] = [];
	let cursor: string | null = null;
	do {
		const query: string = `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
		const page: { items: T[]; nextCursor: string | null } = await apiV3(`${path}${query}`);
		items.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor);
	return items;
}
