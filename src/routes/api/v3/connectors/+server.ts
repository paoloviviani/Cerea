import {
	createConnectorEndpoint,
	deleteConnectorEndpoint,
	listConnectorsEndpoint,
	updateConnectorEndpoint,
} from "#lib/api/v3/connectors.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import {
	changesAnything,
	connectorChanges,
	newConnector,
} from "#lib/server/api/v3/connectorInput.ts";
import {
	apiConnectors,
	apiUser,
	connectorDetail,
	orProblem,
	ownConnector,
} from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute, requireRecentSignIn } from "#lib/server/api/v3/route.ts";
import { connectorKey, isLocalKey } from "#lib/server/mcp/deploymentModes.ts";
import { addConnector, editConnector, removeConnector } from "#lib/server/mcp/manage.ts";
import { prepareSwitch } from "#lib/server/mcp/switchConnector.ts";
import type { McpConnector } from "#lib/types/McpConnector.ts";

export const GET = apiRoute(listConnectorsEndpoint, async ({ locals, query }) =>
	pageOfArray(
		"connectors",
		await apiConnectors(locals, { detailed: query.include === "detail" }),
		(connector) => connector.id,
		query
	)
);

export const POST = apiRoute(createConnectorEndpoint, async ({ locals, body }) => {
	const user = apiUser(locals);
	const added = await orProblem(addConnector(user._id, newConnector(body, locals)));
	return connectorDetail(locals, connectorKey(added._id.toString()));
});

export const PATCH = apiRoute(updateConnectorEndpoint, async ({ locals, body }) => {
	const user = apiUser(locals);
	// Lets chats use shared folders or the browser of a computer (ADR 0169, section 6). An app's
	// token only: the web interface never asked its own session to sign in again for this.
	if (locals.appSignIn && body.enabled && isLocalKey(body.id)) requireRecentSignIn(locals);
	const edited = changesAnything(body) ? await ownConnector(locals, body.id) : undefined;
	const changes = edited && ((current: McpConnector) => connectorChanges(body, current, locals));
	changes?.(edited as McpConnector);
	// Refused before anything is written: the switch and the changes happen together or not at all.
	const write =
		body.enabled === undefined ? undefined : await prepareSwitch(user._id, body.id, body.enabled);
	if (edited && changes) await orProblem(editConnector(edited, user._id, changes));
	await write?.();
	const connector = (await apiConnectors(locals)).find((c) => c.id === body.id);
	if (!connector) throw new ApiProblem("not_found", "No such connector.");
	return connector;
});

export const DELETE = apiRoute(deleteConnectorEndpoint, async ({ locals, query }) => {
	const connector = await ownConnector(locals, query.id);
	await removeConnector(connector, apiUser(locals)._id);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
