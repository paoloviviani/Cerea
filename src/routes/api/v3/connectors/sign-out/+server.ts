import { signOutConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import { apiUser, connectorDetail, signInConnector } from "#lib/server/api/v3/connectors.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { signOutOfConnector } from "#lib/server/mcp/manage.ts";

export const POST = apiRoute(signOutConnectorEndpoint, async ({ locals, body }) => {
	const connector = await signInConnector(locals, body.id);
	await signOutOfConnector(connector, apiUser(locals)._id);
	return connectorDetail(locals, body.id);
});

export const fallback = apiMethodNotAllowed;
