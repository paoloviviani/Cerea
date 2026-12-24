import { deleteKnowledgeDocumentEndpoint } from "#lib/api/v3/knowledge.ts";
import { documentOf, knowledge, requireKnowledge } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { deleteDocument, reachableStore } from "#lib/server/knowledge/service.ts";

export const DELETE = apiRoute(
	deleteKnowledgeDocumentEndpoint,
	({ locals, params }) =>
		knowledge(async (caller) => {
			// The right to remove first, so that a reader is not told which documents exist.
			await reachableStore(params.id, caller, "owner");
			await documentOf(params.id, params.documentId, caller);
			await deleteDocument(params.id, params.documentId, caller);
			return undefined;
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
