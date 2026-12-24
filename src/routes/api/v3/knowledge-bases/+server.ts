import { createKnowledgeBaseEndpoint, listKnowledgeBasesEndpoint } from "#lib/api/v3/knowledge.ts";
import { pageByCreation } from "#lib/server/api/v3/arrayPage.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeBase,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { createStore, listStores } from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	listKnowledgeBasesEndpoint,
	({ locals, query }) =>
		knowledge(async (caller) => {
			const { data } = await listStores(caller);
			return pageByCreation("knowledge-bases", data.map(toKnowledgeBase), {
				...query,
				newestFirst: true,
			});
		}, locals),
	{ before: requireKnowledge }
);

export const POST = apiRoute(
	createKnowledgeBaseEndpoint,
	({ locals, body }) =>
		knowledge(async (caller) => {
			const made = await createStore(
				caller,
				{
					name: body.name,
					description: body.description,
					embedding_model: body.embeddingModelId,
					reader_model: body.documentReaderId,
				},
				tokenOf(locals)
			);
			return toKnowledgeBase(made);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
