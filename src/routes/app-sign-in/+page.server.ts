/**
 * The consent page of app sign-in (ADR 0169, section 5): GET shows it, POST decides. It is shown
 * every time, and no address is redirected to before every part of the request has been checked.
 */
import { error, fail, redirect, type RequestEvent } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

import { loginEnabled } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { base } from "#lib/utils/base.ts";
import { grantGenerationOf } from "#lib/server/schedules/grants.ts";
import { issuerFor } from "#lib/server/api/v3/signIn.ts";
import {
	authRecentEnough,
	parseAuthorizeRequest,
	type AuthorizeProblem,
} from "#lib/server/appSignIn/authorizeRequest.ts";
import {
	createCode,
	createConsent,
	findOwnAppSignIn,
	takeConsent,
} from "#lib/server/appSignIn/store.ts";
import { addressAllowed, clientAddress, userAllowed } from "#lib/server/appSignIn/limits.ts";

// No script on the page: it is one form, and nothing else should be able to press it.
export const csr = false;

export type ConsentProblem =
	AuthorizeProblem | "renew" | "reauth" | "access" | "expired" | "limited" | "unavailable";

/** Set on the way back from a forced sign-in, so that a second round is never started. */
const ASKED = "_asked";

const problemView = (problem: ConsentProblem) => ({ view: "problem" as const, problem });

function loginUrl(url: URL, extra: Record<string, string>, back: URLSearchParams): string {
	const next = `${base}/app-sign-in?${back}`;
	return `${base}/login?${new URLSearchParams({ ...extra, next })}`;
}

/**
 * How long the sign-in may last. The server calls the gateway with the user's background grant;
 * without one it lasts as long as the provider's token, and where each user's own token is needed
 * for those calls it cannot be made at all.
 */
async function lifetime(
	userId: NonNullable<App.Locals["user"]>["_id"],
	session: { oauth?: { token?: { expiresAt: Date } } }
): Promise<{ boundUntil?: Date; grantGeneration?: string } | null> {
	const grant = await grantGenerationOf(userId);
	if (grant) return grant.generation ? { grantGeneration: grant.generation } : {};
	const expiresAt = session.oauth?.token?.expiresAt;
	if (appConfig.USE_USER_TOKEN || !expiresAt || expiresAt <= new Date()) return null;
	return { boundUntil: expiresAt };
}

const webSession = (locals: App.Locals) =>
	collections.sessions.findOne({ sessionId: locals.sessionId });

function withinLimits(event: RequestEvent, userKey: string): boolean {
	return addressAllowed("consent", clientAddress(event)) && userAllowed("consent", userKey);
}

export const load = async (event) => {
	const { url, locals, isDataRequest } = event;
	// The headers that forbid framing travel with a document. A client-side navigation would draw
	// the page inside whatever document is open, so it is made to load the address itself.
	if (isDataRequest) return { view: "reload" as const };
	if (!loginEnabled) return problemView("unavailable");
	const user = locals.user;
	// The login wall has sent signed-out users to sign in; fail closed all the same.
	if (!user || locals.appSignIn) error(401, "Sign in first.");
	if (!withinLimits(event, user._id.toString())) return problemView("limited");

	const parsed = parseAuthorizeRequest(url.searchParams);
	if (!parsed.ok) return problemView(parsed.problem);
	const request = parsed.value;

	const session = await webSession(locals);
	if (!session) error(401, "Sign in first.");

	// Same words for an unknown id and another user's: it must not tell them apart.
	if (request.renewId && !(await findOwnAppSignIn(user._id, request.renewId, request.appName))) {
		return { ...problemView("renew"), back: backToApp(url, "renew", request) };
	}

	if (request.maxAge !== undefined && !authRecentEnough(session.authTime, request.maxAge)) {
		if (url.searchParams.has(ASKED)) {
			return { ...problemView("reauth"), back: backToApp(url, "reauth", request) };
		}
		const back = new URLSearchParams(url.searchParams);
		back.set(ASKED, "1");
		redirect(302, loginUrl(url, { reauth: "1" }, back));
	}

	const bound = await lifetime(user._id, session);
	if (!bound) {
		return {
			...problemView("access"),
			back: backToApp(url, "access", request),
			signInAgain: loginUrl(url, { reauth: "1", offline: "1" }, url.searchParams),
		};
	}

	const nonce = await createConsent(user._id, locals.sessionId, {
		appName: request.appName,
		deviceName: request.deviceName,
		redirectUri: request.redirectUri,
		state: request.state,
		codeChallenge: request.codeChallenge,
		...(request.maxAge !== undefined ? { maxAge: request.maxAge } : {}),
		...(request.renewId ? { renewId: new ObjectId(request.renewId) } : {}),
	});
	return {
		view: "consent" as const,
		nonce,
		appName: request.appName,
		deviceName: request.deviceName,
		redirectUri: request.redirectUri,
		account: user.email ?? user.username ?? user.name,
		renew: Boolean(request.renewId),
	};
};

/** The app's address with the answer on it, and who answers (RFC 9207). */
function answer(url: URL, redirectUri: string, values: Record<string, string>): string {
	const target = new URL(redirectUri);
	for (const [name, value] of Object.entries({ ...values, iss: issuerFor(url.origin) })) {
		target.searchParams.set(name, value);
	}
	return target.toString();
}

/**
 * For a request that was good but cannot go on: the address that tells the app so, or it waits for
 * ever. The user presses it. An unknown sign-in id and another user's get the same answer.
 */
function backToApp(
	url: URL,
	problem: "renew" | "reauth" | "access",
	{ redirectUri, state }: { redirectUri: string; state: string }
): string {
	const values: Record<string, string> =
		problem === "renew"
			? { error: "invalid_request", error_description: "unknown_sign_in_id" }
			: { error: "access_denied" };
	return answer(url, redirectUri, { ...values, state });
}

/** The hook has compared hosts; a consent also needs the header to be there. */
function sameOrigin({ request, url }: RequestEvent): boolean {
	const origin = request.headers.get("origin");
	if (!origin || !URL.canParse(origin)) return false;
	const hosts = [url.host];
	if (appConfig.PUBLIC_ORIGIN) hosts.push(new URL(appConfig.PUBLIC_ORIGIN).host);
	return hosts.includes(new URL(origin).host);
}

export const actions = {
	default: async (event) => {
		const { locals, request } = event;
		const user = locals.user;
		if (!loginEnabled || !user || locals.appSignIn || !sameOrigin(event)) {
			error(403, "Not allowed.");
		}
		if (!withinLimits(event, user._id.toString())) return fail(429, { problem: "limited" });

		const form = await request.formData();
		const nonce = form.get("request");
		const decision = form.get("decision");
		const consent =
			typeof nonce === "string" ? await takeConsent(nonce, user._id, locals.sessionId) : null;
		if (!consent) return fail(400, { problem: "expired" });
		const { redirectUri, state } = consent;

		if (decision === "cancel") {
			redirect(303, answer(event.url, redirectUri, { error: "access_denied", state }), {
				external: true,
			});
		}
		if (decision !== "allow") return fail(400, { problem: "expired" });

		const stuck = (problem: "renew" | "reauth" | "access") =>
			fail(400, { problem, back: backToApp(event.url, problem, consent) });

		// Everything the page relied on is checked again at the moment of the click.
		const session = await webSession(locals);
		if (!session) error(401, "Sign in first.");
		if (
			consent.maxAge !== undefined &&
			!authRecentEnough(session.authTime, consent.maxAge, consent.createdAt)
		) {
			return stuck("reauth");
		}
		if (
			consent.renewId &&
			!(await findOwnAppSignIn(user._id, consent.renewId.toString(), consent.appName))
		) {
			return stuck("renew");
		}
		const bound = await lifetime(user._id, session);
		if (!bound) return stuck("access");

		const code = await createCode(user._id, {
			appName: consent.appName,
			deviceName: consent.deviceName,
			redirectUri,
			state,
			codeChallenge: consent.codeChallenge,
			...(consent.renewId ? { renewId: consent.renewId } : {}),
			...(session.authTime ? { authTime: session.authTime } : {}),
			signedInAt: session.createdAt,
			...bound,
		});
		redirect(303, answer(event.url, redirectUri, { code, state }), { external: true });
	},
};
