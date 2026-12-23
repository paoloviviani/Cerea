import { putConnectorKeyEndpoint } from "#lib/api/v3/connectors.ts";
import {
	apiUser,
	connectorDetail,
	orProblem,
	signInConnector,
} from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { setOrCheckOwnKey } from "#lib/server/mcp/manage.ts";
import { sealingAvailable } from "#lib/server/mcp/secretBox.ts";

export const PUT = apiRoute(putConnectorKeyEndpoint, async ({ locals, body }) => {
	const connector = await signInConnector(locals, body.id);
	if (body.key !== undefined && !sealingAvailable()) {
		throw new ApiProblem(
			"unavailable",
			locals.appSignIn
				? "This server cannot store keys."
				: "Your administrator has not set up key storage (CHAT_SECRET_KEY), so keys cannot be saved."
		);
	}
	await orProblem(setOrCheckOwnKey(connector, apiUser(locals)._id, body.key));
	return connectorDetail(locals, body.id);
});

export const fallback = apiMethodNotAllowed;
