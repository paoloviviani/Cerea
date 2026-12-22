/**
 * MCP connectors: what this person has, and adding one (ADR 0064).
 *
 * Adding one **probes the server** rather than asking somebody to declare how
 * it authenticates. A remote MCP server says so itself: a 401 names its
 * protected-resource metadata, that names an authorization server, and that
 * publishes its endpoints. So the form is a URL and a name, and the answer to
 * "does this need OAuth" is the protocol's rather than a guess.
 *
 * A static token is still offered, because the requirement names both, and it
 * goes to the same sealed server-side store — the point is where a credential
 * lives, not how it was obtained.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { probe } from "#lib/server/mcp/discovery.ts";
import { seal, sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import { staticRegistration } from "#lib/server/mcp/oauth.ts";
import { validateScopes } from "#lib/server/mcp/providerQuirks.ts";
import { view, viewsFor } from "#lib/server/mcp/connectors.ts";
import { checkConnectorTools } from "#lib/server/mcp/check.ts";
import { localConnectorViews } from "#lib/server/mcp/local.ts";
import { isInternalMcpHttpUrl } from "#lib/server/urlSafety.ts";
import { callerIdentity, requireAdmin } from "#lib/server/admin.ts";
import type { McpConnector } from "#lib/types/McpConnector.ts";
import { findNameClash } from "#lib/server/mcp/connectorNames.ts";
import { connectorNameTaken } from "#lib/utils/connectorName.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

/** How long an add waits for the tool listing it triggers; a failure is stored on the row. */
const AUTO_CHECK_MS = 10_000;

const create = z.object({
	name: z.string().trim().min(1).max(128),
	// http is refused: a bearer token on a plaintext connection is the thing
	// this ADR exists to stop, and localhost is not a case we serve. The one
	// exception, checked in the handler because it depends on `scope`, is a
	// deployment connector on a host named in MCP_INTERNAL_HOSTS.
	url: z.string().trim().url(),
	/**
	 * How it authenticates — chosen, rather than inferred from whether a token
	 * was typed.
	 *
	 * `auto` is the default and asks the server, which is the right answer
	 * nearly always. The explicit modes exist for the two cases a probe cannot
	 * settle: a server wanting a static token answers identically whether or
	 * not we hold one, and a server behind something that swallows its own 401
	 * has to be told.
	 */
	authMode: z.enum(["auto", "none", "token", "oauth", "oauth_static", "user_key"]).default("auto"),
	/**
	 * For `oauth_static` — credentials an operator already holds, used instead
	 * of dynamic registration. Metadata discovery still runs; only RFC 7591 is
	 * skipped, because a provider is free not to offer it.
	 */
	clientId: z.string().trim().min(1).max(512).optional(),
	clientSecret: z.string().trim().min(1).max(2048).optional(),
	/**
	 * The scopes to request at sign-in, space or newline separated. Empty: the
	 * ones the server advertises.
	 */
	scopes: z.string().max(4000).optional(),
	/** A static credential, for a server that takes one instead of OAuth. */
	token: z.string().trim().min(1).optional(),
	/** Which header carries it. `Authorization` unless said otherwise. */
	tokenHeader: z.string().trim().max(128).optional(),
	/**
	 * What precedes it in that header. An empty string is a real answer —
	 * `X-API-Key` takes the value bare — so this is not defaulted by `||`.
	 */
	tokenPrefix: z.string().max(32).optional(),
	/**
	 * `deployment` offers it to everybody and requires an administrator.
	 * Defaults to `user`: a connector somebody adds for themselves must never
	 * become the whole deployment's by omission.
	 */
	scope: z.enum(["user", "deployment"]).default("user"),
	/**
	 * For `user_key` (deployment only): what to tell a user about to paste their own key,
	 * and where to make one. Text, and an https link.
	 */
	keyHelpText: z.string().trim().max(500).optional(),
	keyHelpUrl: z
		.string()
		.trim()
		.url()
		.startsWith("https://", "the help link must be https")
		.max(1000)
		.optional(),
	/** One sentence the assistant reads in its list of connectors (ADR 0104). */
	description: z.string().trim().max(300).optional(),
});

function requireUser(locals: App.Locals) {
	if (!locals.user) error(401, "Login required");
	return locals.user;
}

export const GET: RequestHandler = async ({ locals, url }) => {
	const user = requireUser(locals);
	// Asked once per listing, and it decides only whether the *manage*
	// buttons render — never what is listed. Everybody sees the deployment's
	// connectors, because they are offered to them.
	const identity = await callerIdentity(locals);
	// `?admin=1` is the admin page asking for the connectors that are switched off too.
	const includeOff = url.searchParams.get("admin") === "1";
	if (includeOff) await requireAdmin(locals);
	// This person's own machines' servers ride the same list (ADR 0102), after the configured
	// connectors; empty unless LOCAL_CONNECTORS_ENABLED.
	const [configured, local] = await Promise.all([
		viewsFor(user._id, identity?.isAdmin ?? false, includeOff),
		localConnectorViews(user._id),
	]);
	return json({ data: [...configured, ...local] });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	const user = requireUser(locals);
	if (!sealingAvailable()) {
		// Said up front rather than at the moment a token would be written,
		// because the alternative is a connector that looks added and cannot
		// hold a credential.
		error(
			503,
			"This deployment has no CHAT_SECRET_KEY, so connector credentials cannot be stored."
		);
	}

	const parsed = create.safeParse(await request.json());
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That connector is not valid.");
	}
	const {
		name,
		url,
		authMode,
		token,
		tokenHeader,
		tokenPrefix,
		clientId,
		clientSecret,
		scope,
		description,
		keyHelpText,
		keyHelpUrl,
	} = parsed.data;
	const scopeCheck = validateScopes(parsed.data.scopes ?? "");
	if ("error" in scopeCheck) error(400, scopeCheck.error);

	if (!url.startsWith("https://") && !(scope === "deployment" && isInternalMcpHttpUrl(url))) {
		error(
			400,
			"A connector must be served over HTTPS, or be on a host your administrator allows (MCP_INTERNAL_HOSTS)."
		);
	}

	if (scope === "deployment") {
		// Checked before the probe, so a non-administrator does not cause an
		// outbound request to somebody else's server on their way to a 403.
		await requireAdmin(locals);
	}

	// Before the probe, so a refused name costs no outbound request.
	if (await findNameClash({ name, scope, userId: user._id })) {
		error(409, connectorNameTaken(name));
	}

	if (authMode === "user_key" && scope !== "deployment") {
		// A personal connector's owner is its only user: that is just a token.
		error(400, "Each user bringing their own key applies to a connector the deployment provides.");
	}
	if (authMode === "token" && !token) {
		error(400, "That sign-in method needs an access key.");
	}
	if (authMode === "oauth_static" && !clientId) {
		error(
			400,
			"Signing in with your own app details needs the client ID you registered with the provider."
		);
	}

	const now = new Date();
	const connector: McpConnector = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(user._id),
		scope,
		name,
		url,
		auth: "none",
		createdAt: now,
		updatedAt: now,
		...(description ? { description } : {}),
		...(scopeCheck.scopes.length ? { scopes: scopeCheck.scopes } : {}),
	};

	if (authMode === "user_key") {
		// No credential on the connector: each user's key is their own sealed row.
		connector.auth = "user-key";
		if (tokenHeader) {
			connector.tokenHeader = tokenHeader;
			connector.tokenPrefix = /^authorization$/i.test(tokenHeader) ? "Bearer " : "";
		}
		if (keyHelpText) connector.keyHelpText = keyHelpText;
		if (keyHelpUrl) connector.keyHelpUrl = keyHelpUrl;
	} else if (token) {
		connector.auth = "token";
		connector.tokenSealed = seal(token);
		if (tokenHeader) connector.tokenHeader = tokenHeader;
		if (tokenPrefix !== undefined) connector.tokenPrefix = tokenPrefix;
	}

	// A token is taken at its word — the person supplying one is saying this
	// server wants a header, and a probe would only tell us it is unhappy
	// without it. Everything else asks the server, which is what makes "how
	// does this authenticate" the protocol's answer rather than a guess.
	if (authMode === "auto" && !token) {
		const result = await probe(url);
		connector.probedAt = new Date();
		if (result.auth === "oauth") {
			connector.auth = "oauth";
			connector.oauth = result.oauth;
		} else if (result.auth === "unknown") {
			// Kept, not refused. "It asks for authentication and we cannot work
			// out how" is worth showing on the row so somebody can add a token
			// instead, and discarding it would lose the URL they just typed.
			connector.lastError = result.reason;
		}
	} else if (authMode === "oauth" || authMode === "oauth_static") {
		// Asked for explicitly, so a discovery failure is an error worth
		// showing rather than a quiet fall back to "no auth" — which would
		// produce a connector that looks fine and 401s on first use.
		const result = await probe(url);
		connector.probedAt = new Date();
		connector.auth = "oauth";
		if (result.auth === "oauth") {
			connector.oauth = result.oauth;
		} else {
			connector.lastError =
				result.auth === "unknown"
					? result.reason
					: "this server does not advertise OAuth; re-check it or give it a token instead";
		}
		if (authMode === "oauth_static" && clientId) {
			// Kept even when discovery failed. The credentials are what the
			// person came here to supply, and discarding them because the
			// server was briefly unreachable would mean typing a secret twice.
			connector.registration = staticRegistration({ clientId, clientSecret });
		}
	}

	await collections.mcpConnectors.insertOne(connector);
	// List its tools now rather than leaving the row with none: with no tool
	// names the assistant cannot tell what the connector is for, and nobody
	// reading the card can see that. Only where there is something to list
	// with: a server that asked for a sign-in we could not work out, or an
	// OAuth one nobody has signed in to yet, keeps what it already says. A
	// failure is recorded on the row (`lastError`), never swallowed and never
	// a reason to refuse the add.
	if (connector.auth === "token" || (connector.auth === "none" && !connector.lastError)) {
		await checkConnectorTools(connector, user._id, AUTO_CHECK_MS);
	}
	const stored = (await collections.mcpConnectors.findOne({ _id: connector._id })) ?? connector;
	return json(
		await view(stored, user._id, scope === "deployment", undefined, scope === "deployment"),
		{
			status: 201,
		}
	);
};
