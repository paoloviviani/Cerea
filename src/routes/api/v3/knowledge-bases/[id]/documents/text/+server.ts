import { addKnowledgeTextEndpoint } from "#lib/api/v3/knowledge.ts";
import {
	knowledge,
	requireKnowledge,
	toKnowledgeDocument,
	tokenOf,
} from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { addText } from "#lib/server/knowledge/service.ts";

export const POST = apiRoute(
	addKnowledgeTextEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			const added = await addText(
				params.id,
				caller,
				tokenOf(locals),
				{ text: body.text, title: body.title, source_ref: body.sourceRef },
				{ background: true }
			);
			return toKnowledgeDocument(locals, added);
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
