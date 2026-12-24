import {
	createCloudEnvironmentEndpoint,
	deleteCloudEnvironmentEndpoint,
	listCloudEnvironmentsEndpoint,
	renameCloudEnvironmentEndpoint,
} from "#lib/api/v3/cloudEnvironments.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import {
	createCloudEnvironment,
	deleteCloudEnvironment,
	listCloudEnvironments,
	renameCloudEnvironment,
} from "#lib/server/api/v3/cloudEnvironments.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

const gate = { before: requireAgents };

export const GET = apiRoute(
	listCloudEnvironmentsEndpoint,
	({ locals }) => listCloudEnvironments(locals),
	gate
);

export const POST = apiRoute(
	createCloudEnvironmentEndpoint,
	({ locals, body }) => createCloudEnvironment(locals, body.name),
	gate
);

export const PATCH = apiRoute(
	renameCloudEnvironmentEndpoint,
	({ locals, body }) => renameCloudEnvironment(locals, body.environmentId, body.name),
	gate
);

export const DELETE = apiRoute(
	deleteCloudEnvironmentEndpoint,
	async ({ locals, query }) => {
		await deleteCloudEnvironment(locals, query.environmentId);
		return undefined;
	},
	gate
);

export const fallback = apiMethodNotAllowed;
