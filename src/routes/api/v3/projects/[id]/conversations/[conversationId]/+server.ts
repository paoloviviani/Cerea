import { removeProjectConversationEndpoint } from "#lib/api/v3/projectContent.ts";
import { removeFromProject } from "#lib/server/conversationProject.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const DELETE = apiRoute(removeProjectConversationEndpoint, async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	await removeFromProject(access, params.conversationId);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
