import { wakeReplyEndpoint } from "#lib/api/v3/send.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedReply } from "#lib/server/api/v3/send.ts";
import { wakeTurn } from "#lib/server/generation/parkedSweeper.ts";

export const POST = apiRoute(wakeReplyEndpoint, async ({ locals, params }) => {
	const { conversationId, message } = await ownedReply(locals, params.id, params.messageId);
	if (!(await wakeTurn(conversationId, message.id))) {
		throw new ApiProblem("no_longer_waiting", "That reply is not waiting on a timer.");
	}
	return {};
});

export const fallback = apiMethodNotAllowed;
