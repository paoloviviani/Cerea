import { formatHelpContext, searchHelpKb } from "#lib/server/help/search.ts";
import type { BuiltinTool } from "./types";

export const SEARCH_HELP_TOOL_NAME = "search_help";

export const NO_HELP_MATCH =
	"No matching passages were found in Cerea's embedded help knowledge base.";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 8;

/**
 * Allows any chat model to interrogate Cerea's embedded help knowledge base
 * (extracted from `docs/*.md` and the application source code).
 *
 * Read-only, no approval card, zero external DB dependency, and first-party
 * content (not untrusted external web output).
 */
export function createHelpSearchBuiltin(): BuiltinTool {
	return {
		name: SEARCH_HELP_TOOL_NAME,
		definition: {
			type: "function" as const,
			function: {
				name: SEARCH_HELP_TOOL_NAME,
				description:
					"Search Cerea's embedded Help Guide knowledge base (extracted from Cerea's docs and source code). " +
					"Use it when the user asks how to use Cerea, where to find a setting or page, what keyboard shortcuts " +
					"or slash commands exist, or how a Cerea feature works (projects, knowledge bases, connectors, agents, " +
					"files, schedules, models, Python sandbox). Returns short passages with navigation routes.",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "What to look up in Cerea's help documentation.",
						},
						category: {
							type: "string",
							description:
								"Optional category filter (e.g. Overview, Chat, Knowledge & projects, Files & documents, Connectors, Agents & galopin, Deploy kit & Pystino, Desktop app, Settings, Shortcuts).",
						},
						component: {
							type: "string",
							description:
								"Optional component filter (chat, galopin, pystino, kit, desktop, connectors, knowledge, office, browser, sandbox, admin, dev).",
						},
						limit: {
							type: "integer",
							minimum: 1,
							maximum: MAX_LIMIT,
							description: `How many passages to return (default ${DEFAULT_LIMIT}).`,
						},
					},
					required: ["query"],
				},
			},
		},

		async execute(args) {
			const query = typeof args.query === "string" ? args.query.trim() : "";
			if (!query) return { error: "Give a query: what to look up in Cerea's help guide." };

			const category =
				typeof args.category === "string" && args.category.trim()
					? args.category.trim()
					: undefined;
			const component =
				typeof args.component === "string" && args.component.trim()
					? args.component.trim()
					: undefined;
			const asked = Number(args.limit);
			const limit = Number.isFinite(asked)
				? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(asked)))
				: DEFAULT_LIMIT;

			const hits = searchHelpKb(query, { category, component, limit });
			if (hits.length === 0) return { resultText: NO_HELP_MATCH };

			return {
				resultText: `Cerea Help Guide passages for "${query}":\n\n${formatHelpContext(hits)}`,
			};
		},
	};
}
