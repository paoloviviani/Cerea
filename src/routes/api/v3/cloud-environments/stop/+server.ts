import { stopCloudEnvironmentEndpoint } from "#lib/api/v3/cloudEnvironments.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { stopCloudEnvironment } from "#lib/server/api/v3/cloudEnvironments.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(
	stopCloudEnvironmentEndpoint,
	({ locals, body }) => stopCloudEnvironment(locals, body.environmentId),
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
