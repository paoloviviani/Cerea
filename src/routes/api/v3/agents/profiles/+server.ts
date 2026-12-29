import { getAgentProfilesEndpoint, setAgentProfilesEndpoint } from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toProfiles } from "#lib/server/api/v3/agentSettings.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { listProfiles, saveProfiles } from "#lib/server/code/panel/profiles.ts";

export const GET = agentRoute(getAgentProfilesEndpoint, async ({ link }) =>
	toProfiles(await listProfiles(link))
);

export const PUT = agentRoute(setAgentProfilesEndpoint, async ({ event, deviceId, link, body }) =>
	toProfiles(
		await saveProfiles(
			{ event, deviceId, link },
			{
				default: body.defaultProfile,
				profiles: body.profiles.map((p) => ({
					name: p.name,
					model: p.modelId,
					...(p.plugins && p.plugins.length > 0 ? { plugins: p.plugins } : {}),
				})),
			}
		)
	)
);

export const fallback = apiMethodNotAllowed;
