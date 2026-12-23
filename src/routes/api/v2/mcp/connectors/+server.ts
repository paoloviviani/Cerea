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
import { z } from "zod";
import { sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import { view, viewsFor } from "#lib/server/mcp/connectors.ts";
import { addConnector } from "#lib/server/mcp/manage.ts";
import { refusalAsError } from "#lib/server/mcp/refusalAsError.ts";
import { localConnectorViews } from "#lib/server/mcp/local.ts";
import { callerIdentity, requireAdmin } from "#lib/server/admin.ts";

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
	const { scope } = parsed.data;
	const stored = await refusalAsError(
		addConnector(user._id, parsed.data, () => requireAdmin(locals))
	);
	return json(
		await view(stored, user._id, scope === "deployment", undefined, scope === "deployment"),
		{
			status: 201,
		}
	);
};
