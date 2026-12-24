import { rereadKnowledgeDocumentEndpoint } from "#lib/api/v3/knowledge.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeDocument,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { rereadDocument } from "#lib/server/knowledge/service.ts";

export const POST = apiRoute(
	rereadKnowledgeDocumentEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			const document = await rereadDocument(
				params.id,
				params.documentId,
				caller,
				tokenOf(locals),
				body.documentReaderId
			);
			return toKnowledgeDocument(locals, document);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
