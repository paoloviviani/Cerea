import { listAgentEngineModelsEndpoint } from "#lib/api/v3/agentSessions.ts";
import { engineModels, providerEngine } from "#lib/server/code/panel/providers.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentModel } from "#lib/server/api/v3/agentSessions.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentEngineModelsEndpoint,
	async ({ device, deviceId, link, query: { engineId, workspaceId, cursor, limit } }) => {
		const engine = providerEngine(device, engineId);
		const { models, hidden } = await engineModels(link, device, engine, workspaceId);
		const page = pageOfArray(
			`agent-models:${deviceId}:${engine}:${workspaceId ?? ""}`,
			models.map(toAgentModel),
			(model) => model.id,
			{ cursor, limit }
		);
		return { ...page, hidden };
	}
);

export const fallback = apiMethodNotAllowed;
