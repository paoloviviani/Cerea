/** Every row of a paged `/api/v3` list: the panel shows them all. */
import { codeV3, type CodeV3Options } from "#lib/code/v3.ts";

export async function allPages<T, P extends object = object>(
	path: string,
	query: URLSearchParams,
	options: CodeV3Options = {},
	/** Called with each page's other fields. */
	onPage?: (page: P) => void
): Promise<T[]> {
	const items: T[] = [];
	const params = new URLSearchParams(query);
	for (;;) {
		const page = await codeV3<{ items: T[]; nextCursor: string | null } & P>(
			`${path}?${params}`,
			options
		);
		items.push(...page.items);
		onPage?.(page);
		if (!page.nextCursor) return items;
		params.set("cursor", page.nextCursor);
	}
}
