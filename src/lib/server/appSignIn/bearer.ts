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
	SESSION_LOCK_WAIT_MS,
} from "#lib/server/schedules/grants.ts";
import { updateRequestContext } from "#lib/server/requestContext.ts";
import { ApiProblem, problemResponse } from "#lib/server/api/v3/problem.ts";
import { appSessionId } from "./sessionId.ts";
import { endAppSignIn, touchAppSignIn, useAccessToken } from "./store.ts";

/** RFC 6750: the answer to a token that is not good, or not usable here. */
export const invalidToken = () =>
	problemResponse(
		new ApiProblem("invalid_token", "This token is not valid here.", {
			headers: { "www-authenticate": 'Bearer error="invalid_token"' },
		})
	);

/** RFC 9470: the user has to sign in again. */
const reauthRequired = () =>
	problemResponse(
		new ApiProblem("reauth_required", "Sign in again to go on.", {
			headers: {
				"www-authenticate": 'Bearer error="insufficient_user_authentication", max_age="0"',
			},
		})
	);

const unavailable = () =>
	problemResponse(
		new ApiProblem("unavailable", "Your account cannot be checked right now.", {
			headers: { "retry-after": "30" },
		})
	);

/** Sets `event.locals` from the token, or returns the refusal. */
export async function authenticateApp(
	event: Pick<RequestEvent, "locals" | "request">
): Promise<Response | null> {
	const header = event.request.headers.get("authorization") ?? "";
	const token = /^Bearer +(\S+) *$/i.exec(header)?.[1];
	const signIn = token ? await useAccessToken(token) : null;
	if (!signIn) return invalidToken();

	const userId = await userIdOfOwner(signIn.userId);
	const stored = userId ? await collections.users.findOne({ _id: userId }) : null;
	if (!userId || !stored || stored.mergedInto) {
		await endAppSignIn(signIn._id, "account_gone", { familyHash: signIn.familyHash });
		return invalidToken();
	}
	const user = await withUsableFormerIds(stored);

	// The server calls the gateway with the user's background grant. A bounded sign-in was made
	// without one, and only where no user token is needed.
	let gatewayToken: string | undefined;
	if (!signIn.boundUntil) {
		try {
			// An app asks many times at once: no queue for a token that is still good.
			const access = await accessTokenFor(userId, {
				unlockedRead: true,
				lockWaitMs: SESSION_LOCK_WAIT_MS,
				generation: { id: signIn.grantGeneration },
			});
			gatewayToken = access.value;
		} catch (err) {
			if (err instanceof GrantMissingError || err instanceof GrantRefusedError) {
				return reauthRequired();
			}
			logger.warn({ err }, "app_sign_in_grant_unavailable");
			return unavailable();
		}
	}

	const sessionId = appSessionId(signIn._id);
	if (gatewayToken) {
		const gateway = await gatewaySessionCheck(sessionId, gatewayToken);
		if (gateway?.kind === "ended") {
			await endAppSignIn(signIn._id, "account_refused", { familyHash: signIn.familyHash });
			return invalidToken();
		}
		if (gateway?.kind === "unavailable") return unavailable();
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
