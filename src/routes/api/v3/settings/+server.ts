import { getSettingsEndpoint, updateSettingsEndpoint } from "#lib/api/v3/settings.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { apiSettings, patchApiSettings } from "#lib/server/api/v3/settings.ts";

export const GET = apiRoute(getSettingsEndpoint, ({ locals }) => apiSettings(locals));

export const PATCH = apiRoute(updateSettingsEndpoint, async ({ event, locals, body, minimal }) => {
	await patchApiSettings(locals, body, () => event.getClientAddress());
	// The answer asks the gateway about models, which a caller that drops it need not wait for.
	return minimal ? undefined : apiSettings(locals);
});

export const fallback = apiMethodNotAllowed;
