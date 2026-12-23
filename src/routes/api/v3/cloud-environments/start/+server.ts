import { startCloudEnvironmentEndpoint } from "#lib/api/v3/cloudEnvironments.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { startCloudEnvironment } from "#lib/server/api/v3/cloudEnvironments.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const POST = apiRoute(
	startCloudEnvironmentEndpoint,
	({ locals, body }) => startCloudEnvironment(locals, body.environmentId),
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
