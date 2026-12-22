import { z } from "zod";
import { listProjectsEndpoint } from "#lib/api/v3/projects.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { listProjects, viewerPrincipals } from "#lib/server/projects.ts";

const position = z.object({ at: z.number().int(), id: z.string() });

export const GET = apiRoute(listProjectsEndpoint, async ({ locals, query }) => {
	const user = locals.user;
	if (!user) throw new ApiProblem("unauthenticated", "Sign in to see projects.");
	const after = query.cursor && decodeCursor("projects", position, query.cursor);
	const projects = await listProjects(user._id, await viewerPrincipals(user, locals.token));
	// By place in the order, not by index: a project changed between two pages moves to the top.
	const rows = projects
		.map((project) => ({ project, at: project.updatedAt.getTime(), id: project._id.toString() }))
		.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
		.filter((row) => !after || row.at < after.at || (row.at === after.at && row.id < after.id));
	const page = rows.slice(0, query.limit);
	const last = page.at(-1);
	return {
		items: page.map(({ project, id }) => {
			const owned = isKeyOfUser(project.userId, user);
			return {
				id,
				name: project.name,
				shared: !owned || project.shares.length > 0,
				role: owned ? ("owner" as const) : ("member" as const),
			};
		}),
		nextCursor:
			last && rows.length > query.limit
				? encodeCursor("projects", position, { at: last.at, id: last.id })
				: null,
	};
});

export const fallback = apiMethodNotAllowed;
