/**
 * One connector: re-probe it, start a sign-in, disconnect, delete (ADR 0064).
 *
 * `POST` with `{"action": "..."}` rather than four routes, because these are
 * all "do this to that connector" and each would otherwise be six lines of
 * identical ownership checking.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { probe } from "#lib/server/mcp/discovery.ts";
import {
	beginAuthorization,
	bearerFor,
	oauthErrorFields,
	staticRegistration,
} from "#lib/server/mcp/oauth.ts";
import { validateScopes } from "#lib/server/mcp/providerQuirks.ts";
import { ownedBy, usableBy, view } from "#lib/server/mcp/connectors.ts";
import { isInternalMcpHttpUrl } from "#lib/server/urlSafety.ts";
import { callerIdentity } from "#lib/server/admin.ts";
import { clearPolicy, connectorKey } from "#lib/server/mcp/deploymentModes.ts";
import { checkConnectorTools } from "#lib/server/mcp/check.ts";
import { checkUserKey, storeUserKey } from "#lib/server/mcp/userKeys.ts";
import { seal, sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import { logger } from "#lib/server/logger.ts";
import { findNameClash } from "#lib/server/mcp/connectorNames.ts";
import { connectorNameTaken } from "#lib/utils/connectorName.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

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

/**
 * How long an add or a save waits for the tool listing it triggers. The listing is made inside
 * the request, so a server that does not answer must not hold the administrator's save for the
 * full default (30 s); a failure is stored on the row and Check tries again with the longer wait.
 */
const AUTO_CHECK_MS = 10_000;

/** The Check button: list the tools with the connector's own credential, or say why it cannot. */
async function checkOrRefuse(
	connector: Parameters<typeof checkConnectorTools>[0],
	userId: Parameters<typeof checkConnectorTools>[1],
	testKey?: string
): Promise<void> {
	if ((await checkConnectorTools(connector, userId, undefined, testKey)) === "no credential") {
		error(
			400,
			connector.auth === "user-key"
				? "Enter a test key to check with: nobody has added a key you can use."
				: "Sign in to this connector first, or give it a token."
		);
	}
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
		if (connector.auth !== "user-key") error(400, "That connector does not take your own key.");
		if (action === "setKey") {
			if (!parsed.data.key) error(400, "Enter your key.");
			if (!sealingAvailable()) {
				error(
					503,
					"Your administrator has not set up key storage (CHAT_SECRET_KEY), so keys cannot be saved."
				);
			}
			await storeUserKey(connector, user._id, parsed.data.key);
		}
		const secret = await bearerFor({ connector, userId: user._id }).catch(() => null);
		if (secret) {
			await checkUserKey(connector, user._id, secret);
		} else if (action === "checkKey") {
			error(400, "Add your key first.");
		}
		return respond();
	}

	if (action === "reprobe" && (connector.auth === "token" || connector.auth === "user-key")) {
		// The probe is anonymous by design, so for a server that takes a token
		// it can only ever say "it wants a credential" — which is the one thing
		// already known, and which used to land on the row as an error. Asking
		// again how it authenticates means, for a token connector, trying the
		// token: list its tools with it and report what the server says.
		await checkOrRefuse(connector, user._id, parsed.data.testKey);
		return respond();
	}

	if (action === "reprobe") {
		const result = await probe(connector.url);
		const update: Record<string, unknown> = { probedAt: new Date(), updatedAt: new Date() };
		if (result.auth === "oauth") {
			update.auth = "oauth";
			update.oauth = result.oauth;
			update.lastError = undefined;
		} else if (result.auth === "none") {
			// Only downgrade a connector that has no credential of its own: a
			// token-authenticated server answers 400 rather than 401 to our
			// probe, and calling that "no auth" would throw the token away.
			if (connector.auth !== "token") update.auth = "none";
			update.lastError = undefined;
		} else {
			update.lastError = result.reason;
		}
		await collections.mcpConnectors.updateOne({ _id: connector._id }, { $set: update });
		return respond();
	}

	if (action === "check") {
		// The health check the old server list had, moved server-side — which
		// is what makes it work at all here: the credential is sealed in the
		// database, so a browser-side check could never have used it.
		await checkOrRefuse(connector, user._id, parsed.data.testKey);
		return respond();
	}

	if (action === "update") {
		const set: Record<string, unknown> = { updatedAt: new Date() };
		// `""` is the value `$unset` wants; the driver's types insist on it
		// rather than `unknown`, and they are right to.
		const unset: Record<string, ""> = {};
		/** The address or the credential changed: the tools are listed again. */
		let relist = false;

		if (parsed.data.name) {
			const clash = await findNameClash({
				name: parsed.data.name,
				scope: (connector.scope ?? "user") === "deployment" ? "deployment" : "user",
				userId: connector.userId,
				excludeId: connector._id,
			});
			if (clash) error(409, connectorNameTaken(parsed.data.name));
			set.name = parsed.data.name;
		}
		if (parsed.data.appsAllowed !== undefined && (connector.scope ?? "user") === "user") {
			// Stored only when it differs from the default (allowed).
			if (parsed.data.appsAllowed) unset.appsAllowed = "";
			else set.appsAllowed = false;
		}
		if (parsed.data.description !== undefined) {
			if (parsed.data.description) set.description = parsed.data.description;
			else unset.description = "";
		}
		if (
			parsed.data.url &&
			!parsed.data.url.startsWith("https://") &&
			!((connector.scope ?? "user") === "deployment" && isInternalMcpHttpUrl(parsed.data.url))
		) {
			error(
				400,
				"A connector must be served over HTTPS, or be on a host your administrator allows (MCP_INTERNAL_HOSTS)."
			);
		}
		if (parsed.data.url && parsed.data.url !== connector.url) {
			set.url = parsed.data.url;
			relist = true;
			// The old discovery described a different server, and a stale
			// authorization endpoint is worse than none: it would send somebody
			// to consent for a resource they are no longer adding.
			unset.oauth = "";
			unset.registration = "";
			unset.probedAt = "";
			unset.tools = "";
			unset.checkedAt = "";
			set.auth = connector.auth === "oauth" ? "none" : connector.auth;
			// Nobody's sign-in is carried to a new address: those tokens were issued by
			// the old server's authorization server, and sending them to a new host
			// would hand them to somebody else.
			await collections.mcpTokens.deleteMany({ connectorId: connector._id });
			if (connector.auth === "oauth") {
				// Ask the new server how it signs people in, so the row is not left saying
				// "no sign-in needed" while every call is refused.
				const result = await probe(parsed.data.url);
				set.probedAt = new Date();
				delete unset.probedAt;
				if (result.auth === "oauth") {
					set.auth = "oauth";
					set.oauth = result.oauth;
					delete unset.oauth;
				} else if (result.auth === "unknown") {
					set.lastError = result.reason;
				}
			}
		}

		if (parsed.data.scopes !== undefined) {
			const checked = validateScopes(parsed.data.scopes);
			if ("error" in checked) error(400, checked.error);
			const before = (connector.scopes ?? []).join(" ");
			if (checked.scopes.join(" ") !== before) {
				if (checked.scopes.length) set.scopes = checked.scopes;
				else unset.scopes = "";
				// A token holds the scopes it was granted, so everybody signs in again
				// under the new ones rather than finding calls refused later. A
				// registration made by RFC 7591 named the old scopes too, so it is
				// made again at the next sign-in; a pasted one is not ours to drop.
				await collections.mcpTokens.deleteMany({ connectorId: connector._id });
				if (connector.registration?.source === "dcr") unset.registration = "";
			}
		}

		if (connector.auth === "user-key") {
			// The connector holds no key; what it does hold is how a key is sent, and the help.
			if (parsed.data.token || parsed.data.clearToken) {
				error(400, "This connector takes each user's own key; it has none of its own.");
			}
			if (parsed.data.tokenHeader) {
				set.tokenHeader = parsed.data.tokenHeader;
				set.tokenPrefix = /^authorization$/i.test(parsed.data.tokenHeader) ? "Bearer " : "";
			}
			if (parsed.data.keyHelpText !== undefined) {
				if (parsed.data.keyHelpText) set.keyHelpText = parsed.data.keyHelpText;
				else unset.keyHelpText = "";
			}
			if (parsed.data.keyHelpUrl !== undefined) {
				if (parsed.data.keyHelpUrl) set.keyHelpUrl = parsed.data.keyHelpUrl;
				else unset.keyHelpUrl = "";
			}
		} else if (parsed.data.clearToken) {
			unset.tokenSealed = "";
			unset.tokenHeader = "";
			unset.tokenPrefix = "";
			relist = true;
			if (connector.auth === "token") set.auth = "none";
		} else if (parsed.data.token) {
			set.tokenSealed = seal(parsed.data.token);
			set.auth = "token";
			relist = true;
			// The recorded failure is almost always the anonymous probe's "it
			// asks for authentication", which a token is the answer to. Kept, it
			// reads as though the token had not worked; Re-check says if it did.
			unset.lastError = "";
			if (parsed.data.tokenHeader) set.tokenHeader = parsed.data.tokenHeader;
			if (parsed.data.tokenPrefix !== undefined) set.tokenPrefix = parsed.data.tokenPrefix;
		} else if (connector.auth === "token") {
			// Editing the header of a connector whose secret is staying put.
			if (parsed.data.tokenHeader) {
				set.tokenHeader = parsed.data.tokenHeader;
				relist = true;
			}
			if (parsed.data.tokenPrefix !== undefined) set.tokenPrefix = parsed.data.tokenPrefix;
		}

		if (parsed.data.clientId) {
			// A URL change above asks to drop the registration; supplying one
			// in the same call asks to set it. Mongo refuses a field in both
			// `$set` and `$unset`, and the explicit value is the later intent.
			delete unset.registration;
			set.registration = staticRegistration({
				clientId: parsed.data.clientId,
				clientSecret: parsed.data.clientSecret,
			});
			set.auth = "oauth";
			// Any sign-in held under the old client id is void: the tokens were
			// issued to a different client, and keeping them would show a
			// connector as connected while every call 401s.
			await collections.mcpTokens.deleteMany({ connectorId: connector._id });
			// The recorded failure was "no way to register a client", and that
			// is precisely what has just been answered.
			unset.lastError = "";
		}

		await collections.mcpConnectors.updateOne(
			{ _id: connector._id },
			{ $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
		);
		// A new address or credential means the stored tools describe something
		// else, so they are listed again now, and a failure lands on the row.
		if (relist) {
			const changed = await usableBy(params.id as string, user._id);
			if (changed) await checkConnectorTools(changed, user._id, AUTO_CHECK_MS);
		}
		return respond();
	}

	if (action === "disconnect") {
		// The authorisation goes; the connector stays, so signing in again is
		// one click rather than re-adding a URL.
		await collections.mcpTokens.deleteMany({
			connectorId: connector._id,
			userId: await ownerFilterValue(user._id),
		});
		return respond();
	}

	// authorize
	if (connector.auth !== "oauth" || !connector.oauth) {
		error(400, "That connector does not use OAuth.");
	}
	if (!locals.sessionId) {
		error(401, "Sign in to Cerea first, then try again.");
	}
	try {
		const url = await beginAuthorization({
			connector,
			userId: user._id,
			sessionId: locals.sessionId,
			next,
		});
		// The URL rather than a redirect: the caller is `fetch` from a dialog,
		// and a 302 there would be followed by the fetch instead of the
		// browser, which is not where a consent screen belongs.
		return json({ authorizeUrl: url });
	} catch (err) {
		logger.warn({ ...oauthErrorFields(err), connector: connector.name }, "mcp_oauth_begin_failed");
		error(502, err instanceof Error ? err.message : "Could not start the sign-in.");
	}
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
	await collections.mcpTokens.deleteMany({ connectorId: connector._id });
	await collections.mcpConnectors.deleteOne({ _id: connector._id });
	await clearPolicy(connectorKey(connector._id.toString()));
	return new Response(null, { status: 204 });
};
