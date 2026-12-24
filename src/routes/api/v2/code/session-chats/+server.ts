/**
 * Which of the caller's chats started (or last prompted) each coding-agent session
 * (`agentSessionChats`, ADR 0106), for the sidebar. A link whose chat is gone or archived is left
 * out: the session then stands on its own in the list.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { authCondition } from "#lib/server/auth.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export const GET: RequestHandler = async ({ locals }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	const rows = await collections.agentSessionChats
		.find({ userId: await ownerFilterValue(locals.user._id) })
		.project<{ deviceId: string; sessionId: string; conversationId: ObjectId }>({
			_id: 0,
			deviceId: 1,
			sessionId: 1,
			conversationId: 1,
		})
		.toArray();
	const chats = rows.length
		? await collections.conversations
				.find({
					_id: { $in: rows.map((r) => r.conversationId) },
					archivedAt: null,
					...authCondition(locals),
				})
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
		: [];
	const live = new Set(chats.map((c) => String(c._id)));
	return superjsonResponse(
		{
			links: rows.flatMap((r) =>
				live.has(String(r.conversationId))
					? [
							{
								deviceId: r.deviceId,
								sessionId: r.sessionId,
								conversationId: String(r.conversationId),
							},
						]
					: []
			),
		},
		{ headers: { "Cache-Control": "no-store" } }
	);
};
