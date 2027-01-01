import { getAgentProfilesEndpoint, setAgentProfilesEndpoint } from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toProfiles } from "#lib/server/api/v3/agentSettings.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { listProfiles, saveProfiles } from "#lib/server/code/panel/profiles.ts";

export const GET = agentRoute(getAgentProfilesEndpoint, async ({ link }) =>
	toProfiles(await listProfiles(link))
);

export const PUT = agentRoute(
	setAgentProfilesEndpoint,
	async ({ event, deviceId, device, link, body }) =>
		toProfiles(
			await saveProfiles(
				{ event, deviceId, device, link },
				{
					default: body.defaultProfile,
					profiles: body.profiles.map((p) => ({
						name: p.name,
						model: p.modelId,
						...(p.engine ? { engine: p.engine } : {}),
					})),
				}
			)
		)
);

export const fallback = apiMethodNotAllowed;
