import {
	deleteProjectEndpoint,
	getProjectEndpoint,
	updateProjectEndpoint,
} from "#lib/api/v3/projectContent.ts";
import { projectCall, projectItem, requireOwner } from "#lib/server/api/v3/projects.ts";
import { deleteProject, updateProject } from "#lib/server/projectManage.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const GET = apiRoute(getProjectEndpoint, async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	return projectItem(access, access.user._id);
});

export const PATCH = apiRoute(updateProjectEndpoint, async ({ locals, params, body }) => {
	const access = await requireProjectAccess(locals, params.id);
	requireOwner(access, "change");
	const project = await projectCall(() => updateProject(locals, access.project, body));
	return projectItem({ project, owned: true }, access.user._id);
});

export const DELETE = apiRoute(deleteProjectEndpoint, async ({ locals, params, query }) => {
	const access = await requireProjectAccess(locals, params.id);
	requireOwner(access, "delete");
	await deleteProject(locals, access.project, query.keepConversations === "true");
	return undefined;
});

export const fallback = apiMethodNotAllowed;
