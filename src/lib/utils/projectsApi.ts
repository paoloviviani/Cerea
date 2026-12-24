/** The project screens' calls to `/api/v3/projects` that more than one of them makes. */
import type { z } from "zod";
import type { getProjectEndpoint } from "#lib/api/v3/projectContent.ts";
import type { projectSchema } from "#lib/api/v3/projects.ts";
import { apiV3, type ApiV3Options } from "#lib/utils/apiV3.ts";

export type Project = z.output<typeof projectSchema>;
export type ProjectDetail = z.output<typeof getProjectEndpoint.response>;

export const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;

/** Every page of a list. The totals beside the items are the last page's. */
export async function allPages<P extends { items: unknown[]; nextCursor: string | null }>(
	path: string,
	limit: number,
	options?: ApiV3Options
): Promise<P> {
	const items: unknown[] = [];
	let cursor: string | null = null;
	for (;;) {
		const after: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
		const page: P = await apiV3<P>(`${path}?limit=${limit}${after}`, options);
		items.push(...page.items);
		cursor = page.nextCursor;
		if (!cursor) return { ...page, items };
	}
}

/** All the projects the user owns or was given, latest changed first. */
export async function listProjects(options?: ApiV3Options): Promise<Project[]> {
	return (
		await allPages<{ items: Project[]; nextCursor: string | null }>("/projects", 100, options)
	).items;
}

export const deleteProject = (id: string, keepConversations: boolean) =>
	apiV3(`${projectPath(id)}${keepConversations ? "?keepConversations=true" : ""}`, {
		method: "DELETE",
	});
