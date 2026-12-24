import { checkConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import {
	apiUser,
	connectorDetail,
	orProblem,
	ownConnector,
} from "#lib/server/api/v3/connectors.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { checkOrRefuse, reprobeAndList } from "#lib/server/mcp/manage.ts";
import { bearerFor } from "#lib/server/mcp/oauth.ts";

export const POST = apiRoute(checkConnectorEndpoint, async ({ locals, body }) => {
	const { _id: userId } = apiUser(locals);
	const connector = await ownConnector(locals, body.id);
	const signedIn =
		connector.auth === "oauth" && Boolean(await bearerFor({ connector, userId }).catch(() => null));
	if (signedIn) {
		// Asking again how it signs in could only answer what a working sign-in already shows.
		await orProblem(checkOrRefuse(connector, userId));
	} else {
		await orProblem(reprobeAndList(connector, userId));
	}
	return connectorDetail(locals, body.id);
});

export const fallback = apiMethodNotAllowed;
