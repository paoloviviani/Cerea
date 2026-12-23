import { getSettingsEndpoint, updateSettingsEndpoint } from "#lib/api/v3/settings.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { apiSettings, patchApiSettings } from "#lib/server/api/v3/settings.ts";

export const GET = apiRoute(getSettingsEndpoint, ({ locals }) => apiSettings(locals));

export const PATCH = apiRoute(updateSettingsEndpoint, ({ event, locals, body }) =>
	patchApiSettings(locals, body, () => event.getClientAddress())
);

export const fallback = apiMethodNotAllowed;
