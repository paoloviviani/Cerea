import { getKnowledgeStatusEndpoint } from "#lib/api/v3/knowledge.ts";
import { MAX_UPLOAD_BYTES, statusObject } from "#lib/server/knowledge/service.ts";
import { knowledge, requireKnowledge, tokenOf } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(
	getKnowledgeStatusEndpoint,
	({ locals }) =>
		knowledge(async (caller) => {
			const status = await statusObject(caller, tokenOf(locals));
			return {
				ready: status.ready,
				detail: status.detail,
				embeddingModelId: status.embedding_model || null,
				embeddingModelIds: status.embedding_models,
				maxDocumentBytes: MAX_UPLOAD_BYTES,
				defaultDocumentReaderId: status.reader_default,
			};
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
