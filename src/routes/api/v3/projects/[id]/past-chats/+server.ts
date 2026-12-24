import { getPastChatsEndpoint, reindexPastChatsEndpoint } from "#lib/api/v3/projectContent.ts";
import { pastChatsItem, projectCall } from "#lib/server/api/v3/projects.ts";
import { pastChatsIndex, reindexPastChats } from "#lib/server/knowledge/pastChats.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const GET = apiRoute(getPastChatsEndpoint, async ({ locals, params }) => {
	const { project, owned } = await requireProjectAccess(locals, params.id);
	return pastChatsItem(locals, await pastChatsIndex(project.memoryBaseId, locals.token), owned);
});

export const POST = apiRoute(reindexPastChatsEndpoint, async ({ locals, params, body }) => {
	const access = await requireProjectAccess(locals, params.id);
	const index = await projectCall(
		() => reindexPastChats(access, locals, async () => body.embeddingModelId),
		locals
	);
	return pastChatsItem(locals, index, true);
});

export const fallback = apiMethodNotAllowed;
