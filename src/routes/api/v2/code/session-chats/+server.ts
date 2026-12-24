/**
 * Which of the caller's chats started (or last prompted) each coding-agent session, all at once.
 * The web interface asks `/api/v3/agents/conversations`; this stays for pages open during an
 * upgrade.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { sessionChatLinks } from "#lib/server/code/panel/sessionChats.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";

export const GET: RequestHandler = async ({ locals }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	return superjsonResponse(
		{ links: await sessionChatLinks(locals, locals.user._id) },
		{ headers: { "Cache-Control": "no-store" } }
	);
};
