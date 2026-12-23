import { getAgentChangesEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toFileChanges } from "#lib/server/code/panel/mappers.ts";
import { sessionChanges } from "#lib/server/code/panel/sessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentChanges } from "#lib/server/api/v3/agentSessions.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(getAgentChangesEndpoint, async ({ device, link, query }) => {
	const { agentId: sessionId, scope, messageId } = query;
	if ((scope === "turn") !== (messageId !== undefined)) {
		throw new ApiProblem("invalid_request", "Give messageId with scope turn, and only then.", {
			fields: ["query.messageId"],
		});
	}
	if (scope !== "uncommitted") {
		return toAgentChanges(await sessionChanges(link, device, sessionId, messageId));
	}
	const { files } = await callOp(() => link.sessionDiff({ sessionId }));
	return toAgentChanges({
		source: "uncommitted",
		scope: "workspace",
		running: false,
		files: toFileChanges(files),
	});
});

export const fallback = apiMethodNotAllowed;
