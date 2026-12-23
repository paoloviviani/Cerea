import { signInConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import { apiUser, orProblem, signInConnector } from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { view } from "#lib/server/mcp/connectors.ts";
import { startSignIn } from "#lib/server/mcp/manage.ts";
import { signedInPage } from "#lib/server/mcp/signedInPage.ts";

export const POST = apiRoute(signInConnectorEndpoint, async ({ locals, body }) => {
	const { _id: userId } = apiUser(locals);
	const connector = await signInConnector(locals, body.id);
	if (connector.auth !== "oauth" || !(await view(connector, userId)).canAuthorize) {
		throw new ApiProblem(
			"conflict",
			connector.auth === "oauth"
				? "This server does not register apps by itself: give the connector a client ID first."
				: "This connector has no sign-in."
		);
	}
	const authorizeUrl = await orProblem(
		startSignIn({
			connector,
			userId,
			sessionId: locals.sessionId,
			next: signedInPage(),
		})
	);
	return { authorizeUrl };
});

export const fallback = apiMethodNotAllowed;
