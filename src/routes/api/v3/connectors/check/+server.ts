import { checkConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import {
	apiUser,
	connectorDetail,
	orProblem,
	ownConnector,
} from "#lib/server/api/v3/connectors.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { collections } from "#lib/server/database.ts";
import { checkConnectorTools } from "#lib/server/mcp/check.ts";
import { checkOrRefuse, reprobeConnector } from "#lib/server/mcp/manage.ts";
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
		await orProblem(reprobeConnector(connector, userId));
		// With a key, asking again was the listing. Otherwise list what can be listed now.
		if (connector.auth !== "token" && connector.auth !== "user-key") {
			const probed = await collections.mcpConnectors.findOne({ _id: connector._id });
			if (probed && !probed.lastError) await checkConnectorTools(probed, userId);
		}
	}
	return connectorDetail(locals, body.id);
});

export const fallback = apiMethodNotAllowed;
