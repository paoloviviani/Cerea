import { pastChatsModelsEndpoint } from "#lib/api/v3/projectContent.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { pastChatsIndex } from "#lib/server/knowledge/pastChats.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(pastChatsModelsEndpoint, async ({ locals }) => {
	signedIn(locals);
	const { models, defaultModel } = await pastChatsIndex(undefined, locals.token);
	return { models, defaultModel };
});

export const fallback = apiMethodNotAllowed;
