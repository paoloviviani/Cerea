import { tokenNow } from "../utils/freshAuth";
import { logger } from "#lib/server/logger.ts";
import type { Caller } from "#lib/server/knowledge/service.ts";
import { searchKnowledge, type KnowledgeScope } from "#lib/server/projects.ts";
import { fenceRetrievedPassages } from "../untrusted";
import type { BuiltinTool } from "./types";
import {
	SEARCH_DEFAULT_LIMIT,
	SEARCH_KNOWLEDGE_DEFINITION,
	SEARCH_KNOWLEDGE_TOOL_NAME,
	SEARCH_MAX_LIMIT,
} from "./searchToolDefinitions";

export { SEARCH_KNOWLEDGE_TOOL_NAME };

export const NO_KNOWLEDGE_MATCH = "Nothing in this chat's files or knowledge bases matched.";

/**
 * Searching the knowledge a chat already uses, on the model's own words (ADR 0139, extension): the
 * project's files and the project-linked and chat-attached knowledge bases. The automatic
 * per-turn search keeps running with the user's message; this is the second try, with a better
 * query or one base. Same stores, reader and access rules as that search (`searchKnowledge`).
 * Offered when the chat has at least one such store, knowledge is on and a user is signed in
 * (`knowledgeScopeFor`). Read-only, no approval card; the result is fenced and classed external.
 */
export function createKnowledgeSearchBuiltins(params: {
	scope: KnowledgeScope;
	caller: Caller;
	token: string | undefined;
}): BuiltinTool[] {
	const { scope, caller, token } = params;
	return [
		{
			name: SEARCH_KNOWLEDGE_TOOL_NAME,
			definition: { type: "function" as const, function: SEARCH_KNOWLEDGE_DEFINITION },

			async execute(args, ctx) {
				const query = typeof args.query === "string" ? args.query.trim() : "";
				if (!query) return { error: "Give a query: what to look for." };
				if (!token || !ctx.userId) {
					return { error: "Searching knowledge needs a signed-in user. Continue without it." };
				}
				const asked = Number(args.limit);
				const limit = Number.isFinite(asked)
					? Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(asked)))
					: SEARCH_DEFAULT_LIMIT;
				try {
					const hits = await searchKnowledge({
						scope,
						caller,
						token: await tokenNow(token, ctx.freshToken),
						query,
						limit,
						...(typeof args.base === "string" && args.base.trim() ? { only: args.base } : {}),
					});
					if (hits.length === 0) return { resultText: NO_KNOWLEDGE_MATCH };
					const text = hits
						.map((hit) => `## ${hit.document} (${hit.base})\n${hit.text}`)
						.join("\n\n");
					return { resultText: fenceRetrievedPassages("this chat's knowledge", text) };
				} catch (err) {
					logger.warn({ err: String(err) }, "knowledge_search_failed");
					return { error: "The knowledge could not be searched right now. Continue without it." };
				}
			},
		},
	];
}
