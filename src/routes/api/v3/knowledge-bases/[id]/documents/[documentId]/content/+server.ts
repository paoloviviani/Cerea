import { getKnowledgeDocumentContentEndpoint } from "#lib/api/v3/knowledge.ts";
import { knowledge, requireKnowledge } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { attachmentDisposition } from "#lib/server/files/contentDisposition.ts";
import { PROTECTIVE_HEADERS } from "#lib/server/files/downloadFile.ts";
import { readDocumentDownload } from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	getKnowledgeDocumentContentEndpoint,
	({ locals, params }) =>
		knowledge(async (caller) => {
			const file = await readDocumentDownload(params.id, params.documentId, caller);
			// Somebody's original bytes: an attachment this origin never renders.
			return new Response(new Uint8Array(file.bytes), {
				headers: {
					...PROTECTIVE_HEADERS,
					"Content-Type": file.mime,
					"Content-Disposition": attachmentDisposition(file.filename),
					"Content-Length": String(file.size),
					"Cache-Control": "private, no-store",
				},
			});
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
