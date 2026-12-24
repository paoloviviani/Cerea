import {
	deleteKnowledgeBaseEndpoint,
	getKnowledgeBaseEndpoint,
	updateKnowledgeBaseEndpoint,
} from "#lib/api/v3/knowledge.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeBase,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import {
	deleteStore,
	reachableStore,
	storeObject,
	updateStoreReader,
} from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	getKnowledgeBaseEndpoint,
	({ locals, params }) =>
		knowledge(async (caller) => {
			const base = await reachableStore(params.id, caller);
			return toKnowledgeBase(await storeObject(base, caller));
		}, locals),
	{ before: requireKnowledge }
);

export const PATCH = apiRoute(
	updateKnowledgeBaseEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			if (body.documentReaderId === undefined) {
				const base = await reachableStore(params.id, caller, "owner");
				return toKnowledgeBase(await storeObject(base, caller));
			}
			return toKnowledgeBase(
				await updateStoreReader(params.id, caller, tokenOf(locals), body.documentReaderId)
			);
		}, locals),
	{ before: requireKnowledge }
);

export const DELETE = apiRoute(
	deleteKnowledgeBaseEndpoint,
	({ locals, params }) =>
		knowledge(async (caller) => {
			await deleteStore(params.id, caller);
			return undefined;
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
