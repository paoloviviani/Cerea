/** The page a sign-in started by an app ends on (`routes/mcp/signed-in`), and the way back to it. */
import { createHash } from "node:crypto";
import type { Cookies } from "@sveltejs/kit";
import { secure } from "#lib/server/auth.ts";
import { base } from "#lib/utils/base.ts";

export const signedInPage = () => `${base}/mcp/signed-in`;

/**
 * Starts the `state` of a sign-in an app started. It only chooses the page the flow ends on, which
 * must still be known once the state is spent or expired; anybody may write it, and gains no more
 * than that page. A dot cannot occur in the random part.
 */
export const APP_STATE_PREFIX = "app.";

/**
 * The address a callback sends the browser to for `next`, which has a path of this app's: dot
 * segments can resolve to `//host`, which a browser reads as another server.
 */
export function returnUrl(next: string): URL {
	const asked = new URL(next, "http://placeholder");
	return asked.pathname.startsWith("//") ? new URL(`${base}/`, asked) : asked;
}

/*
 * A callback that needs a sign-in first is kept in a cookie, so that its `code` and `state` stay
 * out of the addresses of the pages in between. Each flow has its own cookie, named after its
 * state: two flows open at once each come back to their own.
 */
const RETURN_ID = /^(app\.)?(local\.)?[A-Za-z0-9_-]{16}$/;
/** Marks a kept callback of a computer's connector, which comes back to its own route. */
const LOCAL_PREFIX = "local.";
const RETURN_SECONDS = 10 * 60;
/** A browser drops a cookie of more than about 4 kB. */
const RETURN_MAX_LENGTH = 3800;

const cookieName = (id: string) => `mcp-return-${id}`;
const callbackPath = (id: string) =>
	id.includes(LOCAL_PREFIX)
		? `${base}/api/v2/local-connectors/oauth/callback`
		: `${base}/mcp/callback`;
const cookieOptions = (id: string) =>
	({ path: callbackPath(id), httpOnly: true, sameSite: "lax", secure }) as const;

/** The address that finishes a kept callback, or nothing when `id` is not one of ours. */
export function resumePath(id: string | null | undefined): string | undefined {
	return id && RETURN_ID.test(id)
		? `${callbackPath(id)}?${new URLSearchParams({ resume: id })}`
		: undefined;
}

/** Keeps a callback's query; the id to come back with, or nothing when it cannot be kept. */
export function keepReturn(
	cookies: Cookies,
	state: string,
	query: string,
	/** For a computer's connector, whose `state` the computer made: whether an app started it. */
	local?: { app: boolean }
): string | undefined {
	if (encodeURIComponent(query).length > RETURN_MAX_LENGTH) return undefined;
	const forApp = local ? local.app : state.startsWith(APP_STATE_PREFIX);
	const prefix = (forApp ? APP_STATE_PREFIX : "") + (local ? LOCAL_PREFIX : "");
	const id = prefix + createHash("sha256").update(state).digest("base64url").slice(0, 16);
	cookies.set(cookieName(id), query, { ...cookieOptions(id), maxAge: RETURN_SECONDS });
	return id;
}

/** The kept query, once: the cookie is cleared. */
export function takeReturn(cookies: Cookies, id: string): string | undefined {
	if (!RETURN_ID.test(id)) return undefined;
	const query = cookies.get(cookieName(id));
	if (query) cookies.delete(cookieName(id), cookieOptions(id));
	return query;
}
