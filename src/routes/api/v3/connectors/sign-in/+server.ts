import { signInConnectorEndpoint } from "#lib/api/v3/connectors.ts";
import {
	apiUser,
	computerConnector,
	orProblem,
	signInConnector,
} from "#lib/server/api/v3/connectors.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { view } from "#lib/server/mcp/connectors.ts";
import { isLocalKey } from "#lib/server/mcp/deploymentModes.ts";
import { LocalOauthError, startLocalSignIn } from "#lib/server/mcp/localOauth.ts";
import { ConnectorRefusal, startSignIn } from "#lib/server/mcp/manage.ts";
import { signedInPage } from "#lib/server/mcp/signedInPage.ts";

/** The computer does the OAuth; Cerea carries the browser there and back (`mcp/localOauth.ts`). */
async function computerSignIn(locals: App.Locals, id: string, next: string) {
	const found = await computerConnector(locals, id);
	if (found.local?.state === "offline") {
		throw new ApiProblem(
			"computer_offline",
			`${found.local.machineName} is offline. Start galopin there first.`
		);
	}
	if (!found.canAuthorize) throw new ApiProblem("conflict", "This connector has no sign-in.");
	try {
		return await startLocalSignIn({
			userId: apiUser(locals)._id,
			sessionId: locals.sessionId,
			connectorId: id,
			next,
		});
	} catch (err) {
		if (!(err instanceof LocalOauthError)) throw err;
		if (err.status === 404) throw new ApiProblem("not_found", err.message);
		if (err.status === 409) throw new ApiProblem("computer_offline", err.message);
		throw new ApiProblem(err.status === 400 ? "conflict" : "upstream_error", err.message);
	}
}

export const POST = apiRoute(signInConnectorEndpoint, async ({ locals, body }) => {
	const { _id: userId } = apiUser(locals);
	// The web's own page is where its sign-in began; an app's ends on a page of its own.
	const next = (locals.appSignIn ? undefined : body.next) ?? signedInPage();
	if (isLocalKey(body.id)) return computerSignIn(locals, body.id, next);
	const connector = await signInConnector(locals, body.id);
	if (connector.auth !== "oauth" || !(await view(connector, userId)).canAuthorize) {
		throw new ApiProblem(
			"conflict",
			connector.auth === "oauth"
				? "This server does not register apps by itself: give the connector a client ID first."
				: "This connector has no sign-in."
		);
	}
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
