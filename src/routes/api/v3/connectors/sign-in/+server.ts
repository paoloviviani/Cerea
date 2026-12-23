import { signInConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import { apiUser, orProblem, signInConnector } from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { view } from "#lib/server/mcp/connectors.ts";
import { ConnectorRefusal, startSignIn } from "#lib/server/mcp/manage.ts";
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
	// The web's own page is where its sign-in began; an app's ends on a page of its own.
	const next = (locals.appSignIn ? undefined : body.next) ?? signedInPage();
	const started = startSignIn({ connector, userId, sessionId: locals.sessionId, next });
	const authorizeUrl = await orProblem(
		// The web shows what went wrong with that server, as it did before.
		locals.appSignIn
			? started
			: started.catch((err: unknown) => {
					if (err instanceof ConnectorRefusal && err.status === 502) {
						throw new ApiProblem("upstream_error", err.message);
					}
					throw err;
				})
	);
	return { authorizeUrl };
});

export const fallback = apiMethodNotAllowed;
