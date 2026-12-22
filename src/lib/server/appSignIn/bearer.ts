/**
 * A request under `/api/v3/` carrying an app's token (ADR 0169, section 6). Cookies are not read and
 * none is set; the request is that app sign-in's and nothing else's.
 */
import type { RequestEvent } from "@sveltejs/kit";

import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { gatewaySessionCheck } from "#lib/server/gatewaySession.ts";
import { userIdOfOwner, withUsableFormerIds } from "#lib/server/identity/personKey.ts";
import {
	accessTokenFor,
	GrantMissingError,
	GrantRefusedError,
} from "#lib/server/schedules/grants.ts";
import { updateRequestContext } from "#lib/server/requestContext.ts";
import { appSessionId } from "./sessionId.ts";
import { endAppSignIn, touchAppSignIn, useAccessToken } from "./store.ts";

/** The problem shape of the public API (ADR 0169, section 10). */
export function problem(
	status: number,
	code: string,
	detail: string,
	requestId: string,
	headers: Record<string, string> = {}
): Response {
	const title = status === 401 ? "Unauthorized" : "Service unavailable";
	return new Response(
		JSON.stringify({ type: "about:blank", title, status, detail, code, requestId }),
		{
			status,
			headers: {
				"content-type": "application/problem+json",
				"cache-control": "no-store",
				...headers,
			},
		}
	);
}

/** RFC 6750: the answer to a token that is not good, or not usable here. */
export const invalidToken = (requestId: string) =>
	problem(401, "invalid_token", "This token is not valid here.", requestId, {
		"WWW-Authenticate": 'Bearer error="invalid_token"',
	});

/** RFC 9470: the user has to sign in again. */
const reauthRequired = (requestId: string) =>
	problem(401, "reauth_required", "Sign in again to go on.", requestId, {
		"WWW-Authenticate": 'Bearer error="insufficient_user_authentication", max_age="0"',
	});

const unavailable = (requestId: string) =>
	problem(503, "unavailable", "Your account cannot be checked right now.", requestId, {
		"Retry-After": "30",
	});

/** Sets `event.locals` from the token, or returns the refusal. */
export async function authenticateApp(
	event: Pick<RequestEvent, "locals" | "request">,
	requestId: string
): Promise<Response | null> {
	const header = event.request.headers.get("authorization") ?? "";
	const token = /^Bearer +(\S+) *$/i.exec(header)?.[1];
	const signIn = token ? await useAccessToken(token) : null;
	if (!signIn) return invalidToken(requestId);

	const userId = await userIdOfOwner(signIn.userId);
	const stored = userId ? await collections.users.findOne({ _id: userId }) : null;
	if (!userId || !stored || stored.mergedInto) {
		await endAppSignIn(signIn._id, "account_gone");
		return invalidToken(requestId);
	}
	const user = await withUsableFormerIds(stored);

	// The server calls the gateway with the user's background grant. A bounded sign-in was made
	// without one, and only where no user token is needed.
	let gatewayToken: string | undefined;
	if (!signIn.boundUntil) {
		try {
			gatewayToken = (await accessTokenFor(userId)).value;
		} catch (err) {
			if (err instanceof GrantMissingError || err instanceof GrantRefusedError) {
				return reauthRequired(requestId);
			}
			logger.warn({ err }, "app_sign_in_grant_unavailable");
			return unavailable(requestId);
		}
	}

	const sessionId = appSessionId(signIn._id);
	if (gatewayToken) {
		const gateway = await gatewaySessionCheck(sessionId, gatewayToken);
		if (gateway?.kind === "ended") {
			await endAppSignIn(signIn._id, "account_refused");
			return invalidToken(requestId);
		}
		if (gateway?.kind === "unavailable") return unavailable(requestId);
	}

	await touchAppSignIn(signIn);

	event.locals.sessionId = sessionId;
	// Never an administrator, whatever the account is.
	event.locals.user = { ...user, isAdmin: false };
	event.locals.isAdmin = false;
	event.locals.authTime = signIn.authTime;
	event.locals.token = gatewayToken;
	event.locals.appSignIn = {
		id: signIn._id.toString(),
		appName: signIn.appName,
		deviceName: signIn.deviceName,
	};
	if (user.username) updateRequestContext({ user: user.username });
	return null;
}
