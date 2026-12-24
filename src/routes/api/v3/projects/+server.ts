import { ObjectId } from "mongodb";
import { z } from "zod";
import { createProjectEndpoint } from "#lib/api/v3/projectContent.ts";
import { listProjectsEndpoint } from "#lib/api/v3/projects.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { projectCall, projectItem } from "#lib/server/api/v3/projects.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { createProject } from "#lib/server/projectManage.ts";
import { listProjects, viewerPrincipals } from "#lib/server/projects.ts";

const position = z.object({ at: z.number().int(), id: z.string() });

export const GET = apiRoute(listProjectsEndpoint, async ({ locals, query }) => {
	const user = signedIn(locals);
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
		items: await Promise.all(
			page.map((project) =>
				projectItem({ project, owned: isKeyOfUser(project.userId, user) }, user._id)
			)
		),
		nextCursor:
			last && projects.length > query.limit
				? encodeCursor("projects", position, {
						at: last.updatedAt.getTime(),
						id: last._id.toString(),
					})
				: null,
	};
});

export const POST = apiRoute(createProjectEndpoint, async ({ locals, body }) => {
	const user = signedIn(locals);
	const { pastChatsEmbeddingModelId, ...fields } = body;
	const project = await projectCall(() =>
		createProject(locals, user._id, {
			...fields,
			pastChatsEmbeddingModel: pastChatsEmbeddingModelId,
		})
	);
	return projectItem({ project, owned: true }, user._id);
});

export const fallback = apiMethodNotAllowed;
