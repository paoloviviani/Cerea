import { listAgentEngineModesEndpoint } from "#lib/api/v3/agentSessions.ts";
import { engineModes, providerEngine } from "#lib/server/code/panel/providers.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentMode } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentEngineModesEndpoint,
	async ({ device, link, query: { engineId, workspaceId } }) => {
		const engine = providerEngine(device, engineId);
		const modes = await engineModes(link, engine, workspaceId);
		return { items: modes.map(toAgentMode) };
	}
);

export const fallback = apiMethodNotAllowed;
