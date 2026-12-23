import { type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { deleteChatMessage } from "#lib/server/conversation/manage.ts";

export const DELETE: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const conversation = await resolveConversation(params.id ?? "", locals);
	await deleteChatMessage(conversation, params.messageId ?? "");

	return superjsonResponse({ success: true });
};
