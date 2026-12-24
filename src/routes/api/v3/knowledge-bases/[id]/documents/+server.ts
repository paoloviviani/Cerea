import {
	addKnowledgeDocumentEndpoint,
	listKnowledgeDocumentsEndpoint,
} from "#lib/api/v3/knowledge.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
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
			return pageOfArray(
				"knowledge-documents",
				data.map(toKnowledgeDocument),
				(document) => document.id,
				query
			);
		}, locals),
	{ before: requireKnowledge }
);

export const POST = apiRoute(
	addKnowledgeDocumentEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			const added = await addUploadedDocument(params.id, caller, tokenOf(locals), body);
			return toKnowledgeDocument(added);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
