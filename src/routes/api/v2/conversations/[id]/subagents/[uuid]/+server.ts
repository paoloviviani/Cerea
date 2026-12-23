import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { collections } from "#lib/server/database.ts";
import { deleteSubAgent, setSubAgentArchived } from "#lib/server/subAgentTranscripts/marks.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { transcriptUnchanged } from "#lib/server/subAgentTranscripts/unchanged.ts";

/**
 * What one `delegate` or `research` call of the caller's own chat did. Anything else, and anyone
 * else, is a 404. Never served through a shared link.
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
	const id = params.id ?? "";
	if ((!locals.user && !locals.sessionId) || !ObjectId.isValid(id)) {
		error(404, "Transcript not found");
	}
	const conversationId = new ObjectId(id);
	const owned = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!owned) error(404, "Transcript not found");
	const row = { conversationId, uuid: params.uuid ?? "" };
	const since = Number(url.searchParams.get("since") ?? Number.NaN);
	if (Number.isFinite(since) && (await transcriptUnchanged(row, since))) {
		return superjsonResponse({ unchanged: true });
	}
	const transcript = await collections.subAgentTranscripts.findOne(row, {
		projection: { _id: 0, conversationId: 0 },
	});
	if (!transcript) error(404, "Transcript not found");
	return superjsonResponse({ transcript });
};

/** Archive a finished sub-agent (`{ archived: true }`: it leaves the list) or bring it back. */
export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const body = await request.json().catch(() => null);
	await setSubAgentArchived(locals, params.id ?? "", params.uuid ?? "", body?.archived);
	return superjsonResponse({ success: true });
};

/** Delete a finished sub-agent's transcript and take it off the list. Its card stays in the chat. */
export const DELETE: RequestHandler = async ({ locals, params }) => {
	await deleteSubAgent(locals, params.id ?? "", params.uuid ?? "");
	return superjsonResponse({ success: true });
};
