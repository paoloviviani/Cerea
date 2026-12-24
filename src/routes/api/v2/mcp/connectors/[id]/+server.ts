/**
 * One connector: re-probe it, start a sign-in, disconnect, delete (ADR 0064).
 *
 * `POST` with `{"action": "..."}` rather than four routes, because these are
 * all "do this to that connector" and each would otherwise be six lines of
 * identical ownership checking.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { ownedBy, usableBy, view } from "#lib/server/mcp/connectors.ts";
import { callerIdentity } from "#lib/server/admin.ts";
import { sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import {
	checkOrRefuse,
	editConnector,
	removeConnector,
	reprobeAndList,
	reprobeConnector,
	requireOwnKey,
	setOrCheckOwnKey,
	signOutOfConnector,
	startSignIn,
} from "#lib/server/mcp/manage.ts";
import { refusalAsError } from "#lib/server/mcp/refusalAsError.ts";

const body = z.object({
	action: z.enum(["authorize", "reprobe", "disconnect", "check", "update", "setKey", "checkKey"]),
	/** Where to land after a sign-in, within this app. */
	next: z.string().max(512).optional(),

	// `update` only. Each is optional because editing a name should not
	// require resending a credential — and an absent `token` therefore means
	// "leave it alone", never "clear it".
	name: z.string().trim().min(1).max(128).optional(),
	// https only, except a deployment connector on a host named in MCP_INTERNAL_HOSTS
	// (checked in the handler, where the connector's scope is known).
	url: z.string().trim().url().optional(),
	token: z.string().trim().min(1).optional(),
	tokenHeader: z.string().trim().max(128).optional(),
	tokenPrefix: z.string().max(32).optional(),
	/** Explicitly drop the stored token, which `token: undefined` does not. */
	clearToken: z.boolean().optional(),
	/**
	 * Static OAuth credentials, settable after the fact.
	 *
	 * This is the recovery path and the reason `update` carries them: a
	 * connector whose provider offers no `registration_endpoint` is created
	 * with `canAuthorize: false` and a disabled button, and pasting a client id
	 * here is what turns it into something that can be signed in to — without
	 * re-typing the URL or losing the row.
	 */
	clientId: z.string().trim().min(1).max(512).optional(),
	clientSecret: z.string().trim().min(1).max(2048).optional(),
	/** The scopes to request at sign-in, space or newline separated. Empty clears them. */
	scopes: z.string().max(4000).optional(),
	/** One sentence the assistant reads in its list of connectors. Empty clears it. */
	description: z.string().trim().max(300).optional(),
	/** `update`, a person's own connector: whether its apps (`ui://` pages) may be shown (#44). */
	appsAllowed: z.boolean().optional(),
	/** `setKey`: this person's own key for a connector where each user brings one. */
	key: z.string().trim().min(1).max(4096).optional(),
	/** `check` by an administrator: a key to list the tools with, used once and never stored. */
	testKey: z.string().trim().min(1).max(4096).optional(),
	/** `update` of a user-key connector: the help shown beside the key field. Empty clears. */
	keyHelpText: z.string().trim().max(500).optional(),
	keyHelpUrl: z
		.union([
			z.literal(""),
			z.string().trim().url().startsWith("https://", "the help link must be https").max(1000),
		])
		.optional(),
});

function requireUser(locals: App.Locals) {
	if (!locals.user) error(401, "Login required");
	return locals.user;
}

export const GET: RequestHandler = async ({ locals, params, url }) => {
	const user = requireUser(locals);
	// Usable, not owned: a deployment connector is readable by everybody it
	// is offered to, which is what a row needs in order to render.
	const connector = await usableBy(params.id as string, user._id);
	if (!connector) error(404, "No such connector.");
	const identity = await callerIdentity(locals);
	const isAdmin = identity?.isAdmin ?? false;
	return json(
		await view(connector, user._id, isAdmin, undefined, isAdmin && asksAsDeployment(url))
	);
};

/**
 * Whether the request says it is the administrator's own screen (Admin,
 * Connectors). A connector the deployment provides is configured only there:
 * Resources shows it read-only to everybody, so this route refuses to change
 * one unless the request says so, the way `DELETE` already does.
 */
function asksAsDeployment(url: URL): boolean {
	return url.searchParams.get("scope") === "deployment";
}

export const POST: RequestHandler = async ({ locals, params, request, url }) => {
	const user = requireUser(locals);

	const parsed = body.safeParse(await request.json());
	if (!parsed.success) error(400, "Say which action.");
	const { action, next } = parsed.data;

	// Two different permissions, and conflating them was the thing to get right
	// here. **Using** a connector — signing in to it, disconnecting your own
	// token — is open to everybody it is offered to. **Changing** one — its URL,
	// its credentials, its tool check, its existence — belongs to whoever owns it,
	// and a deployment connector's owner is an administrator acting on the Admin
	// screen, because the change lands on everybody else's requests too.
	//
	// Check is a change: it replaces the stored tool list for everyone, and for
	// an OAuth connector it lists with the caller's own sign-in, so one person's
	// view of the tools would become the shared one.
	const identity = await callerIdentity(locals);
	const isAdmin = identity?.isAdmin ?? false;
	const adminScreen = isAdmin && asksAsDeployment(url);
	// `setKey` and `checkKey` are a user's own key on their own row: open to everybody the
	// connector is offered to, and they never change the connector itself.
	const changes = action === "update" || action === "reprobe" || action === "check";
	const connector = await usableBy(params.id as string, user._id);
	if (!connector) {
		// 404 rather than 403 for a connector that exists but is not this
		// person's to change: telling those apart confirms it exists.
		error(404, "No such connector.");
	}
	if (changes && (connector.scope ?? "user") === "deployment") {
		if (!isAdmin) error(404, "No such connector.");
		if (!adminScreen) {
			error(403, "A connector the deployment provides is changed in Admin, Connectors.");
		}
	}
	const respond = async () => {
		const refreshed = await usableBy(params.id as string, user._id);
		return json(await view(refreshed ?? connector, user._id, isAdmin, undefined, adminScreen));
	};

	if (action === "setKey" || action === "checkKey") {
		await refusalAsError(async () => {
			requireOwnKey(connector);
			if (action === "setKey") {
				if (!parsed.data.key) error(400, "Enter your key.");
				if (!sealingAvailable()) {
					error(
						503,
						"Your administrator has not set up key storage (CHAT_SECRET_KEY), so keys cannot be saved."
					);
				}
			}
			await setOrCheckOwnKey(
				connector,
				user._id,
				action === "setKey" ? parsed.data.key : undefined
			);
		});
		return respond();
	}

	if (action === "reprobe") {
		await refusalAsError(reprobeConnector(connector, user._id, parsed.data.testKey));
		return respond();
	}

	if (action === "check") {
		// The health check the old server list had, moved server-side — which
		// is what makes it work at all here: the credential is sealed in the
		// database, so a browser-side check could never have used it.
		await refusalAsError(
			connector.auth === "none" || (connector.auth === "oauth" && !connector.oauth)
				? reprobeAndList(connector, user._id)
				: checkOrRefuse(connector, user._id, parsed.data.testKey)
		);
		return respond();
	}

	if (action === "update") {
		await refusalAsError(editConnector(connector, user._id, parsed.data));
		return respond();
	}

	if (action === "disconnect") {
		// The authorisation goes; the connector stays, so signing in again is
		// one click rather than re-adding a URL.
		await signOutOfConnector(connector, user._id);
		return respond();
	}

	// authorize
	if (connector.auth !== "oauth" || !connector.oauth) {
		error(400, "That connector does not use OAuth.");
	}
	if (!locals.sessionId) {
		error(401, "Sign in to Cerea first, then try again.");
	}
	const authorizeUrl = await refusalAsError(
		startSignIn({ connector, userId: user._id, sessionId: locals.sessionId, next })
	);
	// The URL rather than a redirect: the caller is `fetch` from a dialog,
	// and a 302 there would be followed by the fetch instead of the
	// browser, which is not where a consent screen belongs.
	return json({ authorizeUrl });
};

export const DELETE: RequestHandler = async ({ locals, params, url }) => {
	const user = requireUser(locals);
	const identity = await callerIdentity(locals);
	// Removing a deployment connector is an administrative act performed *as*
	// an administrator — "remove it for everyone", which the admin screen's
	// own confirmation says. The request has to say so (`?scope=deployment`)
	// as well, because this route is also the overlay's remove button, and an
	// administrator browsing the MCP dialog is still a person looking at a
	// list they did not build: `ownedBy` alone would hand them a working
	// delete on a connector everybody shares, silently, from a screen whose
	// confirm dialog talks about "its sign-in" — the wrong warning for losing
	// something other people are using.
	const asDeployment = url.searchParams.get("scope") === "deployment";
	const connector = await ownedBy(
		params.id as string,
		user._id,
		(identity?.isAdmin ?? false) && asDeployment
	);
	if (!connector) error(404, "No such connector.");
	// The tokens go with it. There is no polymorphic-address problem here as
	// there is in the gateway's sharing (ADR 0062), so this is one delete each.
	await removeConnector(connector, user._id);
	return new Response(null, { status: 204 });
};
