import { reindexKnowledgeBaseEndpoint } from "#lib/api/v3/knowledge.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeBase,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { reachableStore, reindex, storeObject } from "#lib/server/knowledge/service.ts";

export const POST = apiRoute(
	reindexKnowledgeBaseEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			// The owner's: never the administrator's reindex of anybody's base.
			await reindex(params.id, caller, tokenOf(locals), {
				embeddingModel: body.embeddingModelId,
			});
			const base = await reachableStore(params.id, caller);
			return toKnowledgeBase(await storeObject(base, caller));
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
