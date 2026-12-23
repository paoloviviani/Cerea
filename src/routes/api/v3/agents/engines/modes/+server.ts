import { listAgentEngineModesEndpoint } from "#lib/api/v3/agentSessions.ts";
import { engineModes, providerEngine } from "#lib/server/code/panel/providers.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentMode } from "#lib/server/api/v3/agentSessions.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentEngineModesEndpoint,
	async ({ device, deviceId, link, query: { engineId, workspaceId, cursor, limit } }) => {
		const engine = providerEngine(device, engineId);
		const modes = await engineModes(link, engine, workspaceId);
		return pageOfArray(
			`agent-modes:${deviceId}:${engine}:${workspaceId ?? ""}`,
			modes.map(toAgentMode),
			(mode) => mode.id,
			{ cursor, limit }
		);
	}
);

export const fallback = apiMethodNotAllowed;
