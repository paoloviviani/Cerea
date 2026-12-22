import { discoveryEndpoint } from "#lib/api/v3/discovery.ts";
import { API_PATH, API_REVISION, API_STATUS } from "#lib/api/v3/version.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { issuerFor, signInInfo } from "#lib/server/api/v3/signIn.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { base } from "#lib/utils/base.ts";

export const GET = apiRoute(discoveryEndpoint, ({ event }) => ({
	name: appConfig.PUBLIC_APP_NAME || "Cerea",
	versions: [{ version: "v3", status: API_STATUS, revision: API_REVISION }],
	apiBasePath: `${base}${API_PATH}`,
	issuer: issuerFor(event.url.origin),
	signIn: signInInfo(),
}));

export const fallback = apiMethodNotAllowed;
