import { getKnowledgeDocumentTextEndpoint } from "#lib/api/v3/knowledge.ts";
import { knowledge, requireKnowledge } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { readDocumentText } from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	getKnowledgeDocumentTextEndpoint,
	({ locals, params }) =>
		knowledge((caller) => readDocumentText(params.id, params.documentId, caller), locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
