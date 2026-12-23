import { backgroundSubAgentEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { requestHandoff } from "#lib/server/backgroundTasks/liveSubAgents.ts";

export const POST = apiRoute(backgroundSubAgentEndpoint, async ({ locals, params }) => {
	const user = signedIn(locals);
	const id = await ownedConversationId(locals, params.id);
	const answer = await requestHandoff(params.uuid, {
		userId: user._id.toString(),
		conversationId: id.toString(),
		...(locals.appSignIn ? { appSession: locals.sessionId } : {}),
	});
	if (!answer.ok) {
		if (answer.reason === "limit") {
			throw new ApiProblem("conflict", answer.message ?? "Too many tasks are running.");
		}
		throw new ApiProblem("not_found", "That sub-agent is not working any more.");
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
