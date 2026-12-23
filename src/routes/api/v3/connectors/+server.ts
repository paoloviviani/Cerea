import { listConnectorsEndpoint, updateConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiConnectors } from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute, requireRecentSignIn } from "#lib/server/api/v3/route.ts";
import { isLocalKey } from "#lib/server/mcp/deploymentModes.ts";
import { switchConnector } from "#lib/server/mcp/switchConnector.ts";

export const GET = apiRoute(listConnectorsEndpoint, async ({ locals, query }) =>
	pageOfArray("connectors", await apiConnectors(locals), (connector) => connector.id, query)
);

export const PATCH = apiRoute(updateConnectorEndpoint, async ({ locals, body }) => {
	if (!locals.user) throw new ApiProblem("forbidden", "Sign in to choose connectors.");
	// Lets chats use shared folders or the browser of a computer (ADR 0169, section 6). An app's
	// token only: the web interface never asked its own session to sign in again for this.
	if (locals.appSignIn && body.enabled && isLocalKey(body.id)) requireRecentSignIn(locals);
	await switchConnector(locals.user._id, body.id, body.enabled);
	const connector = (await apiConnectors(locals)).find((c) => c.id === body.id);
	if (!connector) throw new ApiProblem("not_found", "No such connector.");
	return connector;
});

export const fallback = apiMethodNotAllowed;
