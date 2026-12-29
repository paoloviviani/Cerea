import { sendQueuedAgentMessageEndpoint } from "#lib/api/v3/agentSessions.ts";
import { sendQueuedPromptNow } from "#lib/server/code/panel/sessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(sendQueuedAgentMessageEndpoint, async ({ link, body }) => {
	await sendQueuedPromptNow(link, body.agentId, body.messageId);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
