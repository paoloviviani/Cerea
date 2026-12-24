import { searchKnowledgeBaseEndpoint } from "#lib/api/v3/knowledge.ts";
import { knowledge, requireKnowledge, tokenOf } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { search } from "#lib/server/knowledge/service.ts";

export const POST = apiRoute(
	searchKnowledgeBaseEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			const { data } = await search(params.id, caller, tokenOf(locals), {
				query: body.query,
				max_num_results: body.limit,
				min_score: body.minScore,
			});
			return {
				items: data.map((hit) => ({
					documentId: hit.document_id,
					chunkId: hit.chunk_id,
					ordinal: hit.ordinal,
					score: hit.score,
					text: hit.text,
					title: hit.title,
					sourceRef: hit.source_ref,
					match: hit.match,
				})),
			};
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
