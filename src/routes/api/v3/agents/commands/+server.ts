import { listAgentCommandsEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentCommand } from "#lib/server/api/v3/agentSessions.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentCommandsEndpoint,
	async ({ deviceId, link, query: { agentId, cursor, limit } }) => {
		const { commands } = await callOp(() => link.backendCommands({ sessionId: agentId }));
		return pageOfArray(
			`agent-commands:${deviceId}:${agentId}`,
			commands.map(toAgentCommand),
			(command) => command.name,
			{ cursor, limit }
		);
	}
);

export const fallback = apiMethodNotAllowed;
