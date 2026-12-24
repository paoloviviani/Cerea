import type { RequestHandler } from "./$types";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { pageReportSchema, reportPageErrors } from "#lib/server/mcp/apps/cardRoutes.ts";
import { requireSameOriginJson } from "#lib/server/mcp/apps/sameOrigin.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

/**
 * That an MCP App card's page failed, sent once per card, so an administrator tailing the logs can tell
 * why a card is blank where the user has no console (an installed web app). Metadata only: the connector,
 * the page's `ui://` address, a kind from a fixed list, a count and at most the failing source as scheme,
 * host and path. Never the message text, a query string, page content or anything the user did. The
 * connector and address must be those of a page this conversation really holds. Rate limited per
 * conversation and per user; an excess is dropped without an error.
 */
export const POST: RequestHandler = async ({ params, locals, request, url }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	requireSameOriginJson(request, url);
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");
	const parsed = pageReportSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid report");
	const who = locals.user?._id?.toString() ?? locals.sessionId ?? "";
	if (!(await reportPageErrors(conversationId, who, parsed.data))) {
		error(403, "No such page in this conversation");
	}
	return new Response(null, { status: 204 });
};
