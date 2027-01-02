import { listAgentEngineModelsEndpoint } from "#lib/api/v3/agentSessions.ts";
import { engineModels, providerEngine } from "#lib/server/code/panel/providers.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgentModel } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentEngineModelsEndpoint,
	async ({ device, link, query: { engineId, workspaceId, refresh } }) => {
		const engine = providerEngine(device, engineId);
		const { models, hidden } = await engineModels(
			link,
			device,
			engine,
			workspaceId,
			refresh === "true"
		);
		return { items: models.map(toAgentModel), hidden };
	}
);

export const fallback = apiMethodNotAllowed;
