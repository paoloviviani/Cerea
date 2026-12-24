import {
	addKnowledgeDocumentEndpoint,
	listKnowledgeDocumentsEndpoint,
} from "#lib/api/v3/knowledge.ts";
import { pageByCreation } from "#lib/server/api/v3/arrayPage.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeDocument,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { addUploadedDocument } from "#lib/server/knowledge/addUpload.ts";
import { listDocuments } from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	listKnowledgeDocumentsEndpoint,
	({ locals, params, query }) =>
		knowledge(async (caller) => {
			const { data } = await listDocuments(params.id, caller);
			return pageByCreation(
				`knowledge-documents:${params.id}`,
				data.map((document) => toKnowledgeDocument(locals, document)),
				{
					...query,
					newestFirst: true,
				}
			);
		}, locals),
	{ before: requireKnowledge }
);

export const POST = apiRoute(
	addKnowledgeDocumentEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			const added = await addUploadedDocument(params.id, caller, tokenOf(locals), body);
			return toKnowledgeDocument(locals, added);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
