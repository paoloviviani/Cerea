import { retryKnowledgeDocumentEndpoint } from "#lib/api/v3/knowledge.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeDocument,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { retryDocument } from "#lib/server/knowledge/service.ts";

export const POST = apiRoute(
	retryKnowledgeDocumentEndpoint,
	({ locals, params }) =>
		knowledge(async (caller) => {
			const document = await retryDocument(params.id, params.documentId, caller, tokenOf(locals));
			return toKnowledgeDocument(locals, document);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
