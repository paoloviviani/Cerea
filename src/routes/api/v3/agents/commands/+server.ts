import { listAgentCommandsEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentCommand } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(listAgentCommandsEndpoint, async ({ link, query: { agentId } }) => {
	const { commands } = await callOp(() => link.backendCommands({ sessionId: agentId }));
	// A run takes the first of a name, so only that one is listed.
	const names = new Set<string>();
	const first = commands.filter(({ name }) => !names.has(name) && names.add(name));
	return { items: first.map(toAgentCommand) };
});

export const fallback = apiMethodNotAllowed;
