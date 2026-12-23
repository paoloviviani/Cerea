import { ObjectId } from "mongodb";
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
	const after = query.cursor ? decodeCursor("projects", position, query.cursor) : undefined;
	if (after && !ObjectId.isValid(after.id)) {
		throw new ApiProblem("invalid_cursor", "This cursor is not from this list.");
	}
	// By place in the order, not by index: a project changed between two pages moves to the top.
	// One more than asked for says whether there is a next page.
	const projects = await listProjects(user._id, await viewerPrincipals(user, locals.token), {
		limit: query.limit + 1,
		...(after ? { after: { updatedAt: new Date(after.at), id: new ObjectId(after.id) } } : {}),
	});
	const page = projects.slice(0, query.limit);
	const last = page.at(-1);
	return {
		items: page.map((project) => {
			const owned = isKeyOfUser(project.userId, user);
			return {
				id: project._id.toString(),
				name: project.name,
				shared: !owned || project.shares.length > 0,
				role: owned ? ("owner" as const) : ("member" as const),
			};
		}),
		nextCursor:
			last && projects.length > query.limit
				? encodeCursor("projects", position, {
						at: last.updatedAt.getTime(),
						id: last._id.toString(),
					})
				: null,
	};
});

export const fallback = apiMethodNotAllowed;
