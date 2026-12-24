/**
 * Adding, changing and signing in to connectors, for `/api/v2/mcp/connectors` (the admin screen)
 * and `/api/v3/connectors` (apps and the web). Who may do what is each caller's to decide before
 * calling; what a request may ask of a connector is decided here, and refused as
 * `ConnectorRefusal`.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { probe } from "#lib/server/mcp/discovery.ts";
import { seal } from "#lib/server/mcp/secretBox.ts";
import {
	beginAuthorization,
	bearerFor,
	oauthErrorFields,
	staticRegistration,
} from "#lib/server/mcp/oauth.ts";
import { challengesOnlyToolCalls, validateScopes } from "#lib/server/mcp/providerQuirks.ts";
import { checkConnectorTools } from "#lib/server/mcp/check.ts";
import { checkUserKey, storeUserKey } from "#lib/server/mcp/userKeys.ts";
import { clearPolicy, connectorKey } from "#lib/server/mcp/deploymentModes.ts";
import { findNameClash } from "#lib/server/mcp/connectorNames.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { isInternalMcpHttpUrl } from "#lib/server/urlSafety.ts";
import { connectorNameTaken } from "#lib/utils/connectorName.ts";
import { ringConnectors } from "#lib/server/bus/channels.ts";
import { listTools } from "#lib/server/mcp/health.ts";
import { signInAt } from "#lib/server/mcp/signInRow.ts";
import type { McpConnector } from "#lib/types/McpConnector.ts";

/**
 * How long an add or a save waits for the tool listing it triggers. The listing is made inside
 * the request, so a server that does not answer must not hold the save for the full default
 * (30 s); a failure is stored on the row and Check tries again with the longer wait.
 */
const AUTO_CHECK_MS = 10_000;

export class ConnectorRefusal extends Error {
	constructor(
		readonly status: 400 | 404 | 409 | 502 | 503,
		message: string,
		/** The request's field it is about, when it is about one. */
		readonly field?: "name" | "url" | "scopes"
	) {
		super(message);
		this.name = "ConnectorRefusal";
	}
}

const INSECURE_URL =
	"A connector must be served over HTTPS, or be on a host your administrator allows (MCP_INTERNAL_HOSTS).";

const NO_OAUTH = "this server does not advertise OAuth; re-check it or give it a token instead";
/** How often an edit that lost to another write is redone before it is refused. */
const EDIT_ATTEMPTS = 3;

const scopeList = (text: string): string[] => {
	const checked = validateScopes(text);
	if ("error" in checked) throw new ConnectorRefusal(400, checked.error, "scopes");
	return checked.scopes;
};

/** http is refused, except a deployment connector on a host the operator named. */
const secureFor = (url: string, scope: "user" | "deployment") =>
	url.startsWith("https://") || (scope === "deployment" && isInternalMcpHttpUrl(url));

export interface NewConnector {
	name: string;
	url: string;
	authMode: "auto" | "none" | "token" | "oauth" | "oauth_static" | "user_key";
	scope: "user" | "deployment";
	token?: string;
	tokenHeader?: string;
	tokenPrefix?: string;
	clientId?: string;
	clientSecret?: string;
	scopes?: string;
	description?: string;
	keyHelpText?: string;
	keyHelpUrl?: string;
}

/**
 * Stores a new connector and lists its tools. Every refusal comes before any outbound request.
 */
export async function addConnector(
	userId: ObjectId,
	input: NewConnector,
	/** Called for a deployment connector, to refuse a caller who may not add one. */
	requireAdministrator?: () => Promise<unknown>
): Promise<McpConnector> {
	const { name, url, authMode, token, tokenHeader, tokenPrefix, clientId, clientSecret, scope } =
		input;
	const scopes = scopeList(input.scopes ?? "");
	if (!secureFor(url, scope)) throw new ConnectorRefusal(400, INSECURE_URL, "url");
	// Before the probe, so a non-administrator does not cause an outbound request to somebody
	// else's server on their way to a refusal.
	if (scope === "deployment") await requireAdministrator?.();
	// Before the probe, so a refused name costs no outbound request.
	if (await findNameClash({ name, scope, userId })) {
		throw new ConnectorRefusal(409, connectorNameTaken(name), "name");
	}
	if (authMode === "user_key" && scope !== "deployment") {
		// A personal connector's owner is its only user: that is just a token.
		throw new ConnectorRefusal(
			400,
			"Each user bringing their own key applies to a connector the deployment provides."
		);
	}
	if (authMode === "token" && !token) {
		throw new ConnectorRefusal(400, "That sign-in method needs an access key.");
	}
	if (authMode === "oauth_static" && !clientId) {
		throw new ConnectorRefusal(
			400,
			"Signing in with your own app details needs the client ID you registered with the provider."
		);
	}

	const now = new Date();
	const connector: McpConnector = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(userId),
		scope,
		name,
		url,
		auth: "none",
		createdAt: now,
		updatedAt: now,
		...(input.description ? { description: input.description } : {}),
		...(scopes.length ? { scopes } : {}),
	};

	if (authMode === "user_key") {
		// No credential on the connector: each user's key is their own sealed row.
		connector.auth = "user-key";
		if (tokenHeader) {
			connector.tokenHeader = tokenHeader;
			connector.tokenPrefix = /^authorization$/i.test(tokenHeader) ? "Bearer " : "";
		}
		if (input.keyHelpText) connector.keyHelpText = input.keyHelpText;
		if (input.keyHelpUrl) connector.keyHelpUrl = input.keyHelpUrl;
	} else if (token) {
		connector.auth = "token";
		connector.tokenSealed = seal(token);
		if (tokenHeader) connector.tokenHeader = tokenHeader;
		if (tokenPrefix !== undefined) connector.tokenPrefix = tokenPrefix;
	}

	// A token is taken at its word — the person supplying one is saying this server wants a
	// header, and a probe would only tell us it is unhappy without it. Everything else asks the
	// server, which is what makes "how does this authenticate" the protocol's answer.
	if (authMode === "auto" && !token) {
		const result = await probe(url);
		connector.probedAt = new Date();
		if (result.auth === "oauth") {
			connector.auth = "oauth";
			connector.oauth = result.oauth;
		} else if (result.auth === "unknown") {
			// Kept, not refused. "It asks for authentication and we cannot work out how" is worth
			// showing on the row so somebody can add a token instead.
			connector.lastError = result.reason;
		}
	} else if (authMode === "oauth" || authMode === "oauth_static") {
		// Asked for explicitly, so a discovery failure is an error worth showing rather than a
		// quiet fall back to "no auth".
		const result = await probe(url);
		connector.probedAt = new Date();
		connector.auth = "oauth";
		if (result.auth === "oauth") {
			connector.oauth = result.oauth;
		} else {
			connector.lastError = result.auth === "unknown" ? result.reason : NO_OAUTH;
		}
		if (authMode === "oauth_static" && clientId) {
			// Kept even when discovery failed: typing a secret twice is not an answer to a
			// server that was briefly unreachable.
			connector.registration = staticRegistration({ clientId, clientSecret });
		}
	}

	await collections.mcpConnectors.insertOne(connector);
	// List its tools now rather than leaving the row with none: with no tool names the assistant
	// cannot tell what the connector is for. Only where there is something to list with. A failure
	// is recorded on the row (`lastError`), never a reason to refuse the add.
	if (connector.auth === "token" || (connector.auth === "none" && !connector.lastError)) {
		await checkConnectorTools(connector, userId, AUTO_CHECK_MS);
	}
	ringConnectors(userId);
	return (await collections.mcpConnectors.findOne({ _id: connector._id })) ?? connector;
}

export interface ConnectorChanges {
	name?: string;
	url?: string;
	token?: string;
	tokenHeader?: string;
	tokenPrefix?: string;
	clearToken?: boolean;
	clientId?: string;
	clientSecret?: string;
	scopes?: string;
	description?: string;
	appsAllowed?: boolean;
	keyHelpText?: string;
	keyHelpUrl?: string;
	/** An `oauth` connector whose server no longer asks for a sign-in: stop asking users. */
	noSignIn?: boolean;
}

/**
 * Changes the fields given, in one write. Everything that can be refused is refused first, so a
 * refusal leaves the row and its sign-ins as they were.
 *
 * The write matches the row as it was read: after another write in between, the edit is worked out
 * again from the new row. Pass `changes` as a function when what is asked, or refused, depends on
 * that row.
 */
export async function editConnector(
	connector: McpConnector,
	userId: ObjectId,
	changes: ConnectorChanges | ((current: McpConnector) => ConnectorChanges)
): Promise<void> {
	let current = connector;
	for (let attempt = 1; ; attempt++) {
		const asked = typeof changes === "function" ? changes(current) : changes;
		if (await writeEdit(current, userId, asked)) return;
		if (attempt === EDIT_ATTEMPTS) {
			throw new ConnectorRefusal(409, "The connector was changed at the same time. Try again.");
		}
		const reread = await collections.mcpConnectors.findOne({ _id: connector._id });
		if (!reread) throw new ConnectorRefusal(404, "No such connector.");
		current = reread;
	}
}

/** False when the row is no longer the one read, and nothing was written. */
async function writeEdit(
	connector: McpConnector,
	userId: ObjectId,
	changes: ConnectorChanges
): Promise<boolean> {
	const scope = (connector.scope ?? "user") === "deployment" ? "deployment" : "user";
	if (changes.name) {
		const clash = await findNameClash({
			name: changes.name,
			scope,
			userId: connector.userId,
			excludeId: connector._id,
		});
		if (clash) throw new ConnectorRefusal(409, connectorNameTaken(changes.name), "name");
	}
	if (changes.url && !secureFor(changes.url, scope)) {
		throw new ConnectorRefusal(400, INSECURE_URL, "url");
	}
	const scopes = changes.scopes === undefined ? undefined : scopeList(changes.scopes);
	if (connector.auth === "user-key" && (changes.token || changes.clearToken)) {
		throw new ConnectorRefusal(
			400,
			"This connector takes each user's own key; it has none of its own."
		);
	}

	const set: Record<string, unknown> = { updatedAt: new Date() };
	// `""` is the value `$unset` wants; the driver's types insist on it.
	const unset: Record<string, ""> = {};
	/** The address or the credential changed: the tools are listed again. */
	let relist = false;
	/** The sign-ins held are for something this change replaces. */
	let dropTokens = false;

	if (changes.name) set.name = changes.name;
	if (changes.appsAllowed !== undefined && scope === "user") {
		// Stored only when it differs from the default (allowed).
		if (changes.appsAllowed) unset.appsAllowed = "";
		else set.appsAllowed = false;
	}
	if (changes.description !== undefined) {
		if (changes.description) set.description = changes.description;
		else unset.description = "";
	}
	if (changes.url && changes.url !== connector.url) {
		set.url = changes.url;
		relist = true;
		// The old discovery described a different server, and a stale authorization endpoint
		// is worse than none.
		unset.oauth = "";
		unset.registration = "";
		unset.probedAt = "";
		unset.tools = "";
		unset.checkedAt = "";
		set.auth = connector.auth === "oauth" ? "none" : connector.auth;
		// Nobody's sign-in is carried to a new address: those tokens were issued by the old
		// server's authorization server.
		dropTokens = true;
		if (connector.auth === "oauth" || changes.clientId) {
			// Ask the new server how it signs people in, so the row is not left saying "no
			// sign-in needed" while every call is refused.
			const result = await probe(changes.url);
			set.probedAt = new Date();
			delete unset.probedAt;
			if (result.auth === "oauth") {
				set.auth = "oauth";
				set.oauth = result.oauth;
				delete unset.oauth;
			} else if (result.auth === "unknown") {
				set.lastError = result.reason;
			} else if (changes.clientId) {
				set.lastError = NO_OAUTH;
			}
		}
	}

	if (scopes !== undefined && scopes.join(" ") !== (connector.scopes ?? []).join(" ")) {
		if (scopes.length) set.scopes = scopes;
		else unset.scopes = "";
		// A token holds the scopes it was granted, so everybody signs in again. A registration
		// made by RFC 7591 named the old scopes too; a pasted one is not ours to drop.
		dropTokens = true;
		if (connector.registration?.source === "dcr") unset.registration = "";
	}

	if (connector.auth === "user-key") {
		// The connector holds no key; what it does hold is how a key is sent, and the help.
		if (changes.tokenHeader) {
			set.tokenHeader = changes.tokenHeader;
			set.tokenPrefix = /^authorization$/i.test(changes.tokenHeader) ? "Bearer " : "";
		}
		if (changes.keyHelpText !== undefined) {
			if (changes.keyHelpText) set.keyHelpText = changes.keyHelpText;
			else unset.keyHelpText = "";
		}
		if (changes.keyHelpUrl !== undefined) {
			if (changes.keyHelpUrl) set.keyHelpUrl = changes.keyHelpUrl;
			else unset.keyHelpUrl = "";
		}
	} else if (changes.clearToken) {
		unset.tokenSealed = "";
		unset.tokenHeader = "";
		unset.tokenPrefix = "";
		relist = true;
		if (connector.auth === "token") set.auth = "none";
	} else if (changes.token) {
		set.tokenSealed = seal(changes.token);
		set.auth = "token";
		relist = true;
		// The recorded failure is almost always the anonymous probe's "it asks for
		// authentication", which a token is the answer to. A failure found just now stays.
		if (!set.lastError) unset.lastError = "";
		if (changes.tokenHeader) set.tokenHeader = changes.tokenHeader;
		if (changes.tokenPrefix !== undefined) set.tokenPrefix = changes.tokenPrefix;
	} else if (connector.auth === "token") {
		// Editing the header of a connector whose secret is staying put.
		if (changes.tokenHeader) {
			set.tokenHeader = changes.tokenHeader;
			relist = true;
		}
		if (changes.tokenPrefix !== undefined) set.tokenPrefix = changes.tokenPrefix;
	}

	if (changes.clientId) {
		// A URL change above asks to drop the registration; supplying one in the same call asks
		// to set it, which is the later intent.
		delete unset.registration;
		set.registration = staticRegistration({
			clientId: changes.clientId,
			clientSecret: changes.clientSecret,
		});
		set.auth = "oauth";
		if (connector.auth !== "user-key") {
			// A stored key is not this client's, and was for the address as it was.
			for (const field of ["tokenSealed", "tokenHeader", "tokenPrefix"]) {
				delete set[field];
				unset[field] = "";
			}
		}
		// Any sign-in held under the old client id is void.
		dropTokens = true;
		// The recorded failure was "no way to register a client", which this answers.
		if (!set.lastError) unset.lastError = "";
	}

	// With a new address the server is asked instead, above.
	if (changes.noSignIn && connector.auth === "oauth" && !set.url) {
		set.auth = "none";
		unset.oauth = "";
		unset.lastError = "";
		if (connector.registration?.source === "dcr") unset.registration = "";
		relist = true;
		dropTokens = true;
	}

	// Mongo refuses one field in both `$set` and `$unset`.
	if ("lastError" in unset) delete set.lastError;
	// A sign-in without an address is taken for the connector's own: say which that was before it
	// changes, so none is sent to the new one.
	if (set.url) {
		await collections.mcpTokens.updateMany(
			{ connectorId: connector._id, url: { $exists: false } },
			{ $set: { url: connector.url } }
		);
	}
	const written = await collections.mcpConnectors.updateOne(
		// `updatedAt` catches the other writers. Two edits are told apart by the count, since two
		// writes in one millisecond carry the same time.
		{
			_id: connector._id,
			updatedAt: connector.updatedAt,
			revision: connector.revision ?? { $exists: false },
		},
		{
			$set: set,
			$inc: { revision: 1 },
			...(Object.keys(unset).length ? { $unset: unset } : {}),
		}
	);
	if (!written.matchedCount) return false;
	if (dropTokens) {
		await collections.mcpTokens.deleteMany({ connectorId: connector._id });
		await collections.mcpOauthPending.deleteMany({ connectorId: connector._id });
	}
	// A new address or credential means the stored tools describe something else.
	if (relist) {
		const changed = await collections.mcpConnectors.findOne({ _id: connector._id });
		if (changed) await checkConnectorTools(changed, userId, AUTO_CHECK_MS);
	}
	ringConnectors(userId);
	return true;
}

/** The connector and its sign-ins go. */
export async function removeConnector(connector: McpConnector, userId: ObjectId): Promise<void> {
	await collections.mcpTokens.deleteMany({ connectorId: connector._id });
	await collections.mcpConnectors.deleteOne({ _id: connector._id });
	await clearPolicy(connectorKey(connector._id.toString()));
	ringConnectors(userId);
}

/** The Check button: list the tools with the connector's own credential, or say why it cannot. */
export async function checkOrRefuse(
	connector: McpConnector,
	userId: ObjectId,
	testKey?: string
): Promise<void> {
	if ((await checkConnectorTools(connector, userId, undefined, testKey)) === "no credential") {
		throw new ConnectorRefusal(
			400,
			connector.auth === "user-key"
				? "Enter a test key to check with: nobody has added a key you can use."
				: "Sign in to this connector first, or give it a token."
		);
	}
}

/**
 * Asks the server again how it authenticates. For a connector that holds a key the anonymous
 * probe can only say "it wants a credential", so the key is tried instead.
 */
export async function reprobeConnector(
	connector: McpConnector,
	userId: ObjectId,
	testKey?: string
): Promise<void> {
	if (connector.auth === "token" || connector.auth === "user-key") {
		await checkOrRefuse(connector, userId, testKey);
		return;
	}
	const result = await probe(connector.url);
	const update: Record<string, unknown> = { probedAt: new Date(), updatedAt: new Date() };
	const unset: Record<string, ""> = {};
	if (result.auth === "oauth") {
		update.auth = "oauth";
		update.oauth = result.oauth;
		update.lastError = undefined;
	} else if (result.auth === "none" && connector.auth === "oauth") {
		// One answer without a challenge does not unmake a sign-in. A list of tools given without
		// one does, while nobody is signed in: then nothing is lost by taking the sign-in away.
		const tools = await toolsWithoutSignIn(connector);
		if (tools) {
			update.auth = "none";
			update.tools = tools;
			update.checkedAt = new Date();
			unset.oauth = "";
			unset.lastError = "";
			if (connector.registration?.source === "dcr") unset.registration = "";
		} else {
			update.lastError = connector.oauth ? undefined : NO_OAUTH;
		}
	} else if (result.auth === "none") {
		update.auth = "none";
		update.lastError = undefined;
	} else {
		update.lastError = result.reason;
	}
	await collections.mcpConnectors.updateOne(
		// Not after an edit: this was decided from the row as it was, and would undo what the
		// user saved while the server was answering.
		{ _id: connector._id, url: connector.url, revision: connector.revision ?? { $exists: false } },
		{ $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
	);
	ringConnectors(userId);
}

/**
 * Asks how the server signs users in, then lists what can be listed now. The check for a
 * connector with no sign-in: a list alone would hide that the server wants one, since some
 * list their tools to anybody.
 */
export async function reprobeAndList(connector: McpConnector, userId: ObjectId): Promise<void> {
	await reprobeConnector(connector, userId);
	// With a key, asking again was the listing.
	if (connector.auth === "token" || connector.auth === "user-key") return;
	const probed = await collections.mcpConnectors.findOne({ _id: connector._id });
	if (!probed) return;
	if (!probed.lastError) {
		await checkConnectorTools(probed, userId);
		return;
	}
	// A server may refuse the bare probe and still serve a real client. Not where a list proves
	// nothing about the sign-in: there it would hide that the sign-in is unknown.
	if (probed.auth !== "none" || challengesOnlyToolCalls(probed.url)) return;
	const tools = await toolsWithoutSignIn(probed);
	if (!tools) return;
	await collections.mcpConnectors.updateOne(
		{ _id: probed._id, url: probed.url, auth: "none" },
		{ $set: { tools, checkedAt: new Date() }, $unset: { lastError: "" } }
	);
	ringConnectors(userId);
}

/** What the server lists with no credential while nobody holds a sign-in, or nothing. */
async function toolsWithoutSignIn(connector: McpConnector) {
	const held = await collections.mcpTokens.countDocuments(
		{ connectorId: connector._id, ...signInAt(connector.url) },
		{ limit: 1 }
	);
	if (held) return undefined;
	const listed = await listTools(connector.url, {}, AUTO_CHECK_MS, null).catch(() => null);
	return listed?.ok
		? listed.tools.map(({ name, description }) => ({ name, description }))
		: undefined;
}

/** The user's own sign-in or key goes; the connector stays. */
export async function signOutOfConnector(connector: McpConnector, userId: ObjectId): Promise<void> {
	await collections.mcpTokens.deleteMany({
		connectorId: connector._id,
		userId: await ownerFilterValue(userId),
	});
	ringConnectors(userId);
}

export function requireOwnKey(connector: McpConnector): void {
	if (connector.auth !== "user-key") {
		throw new ConnectorRefusal(400, "That connector does not take your own key.");
	}
}

/**
 * Stores the user's own key, when one is given, and asks the server what it thinks of the key
 * held. The answer is recorded on the user's row.
 */
export async function setOrCheckOwnKey(
	connector: McpConnector,
	userId: ObjectId,
	key: string | undefined
): Promise<void> {
	requireOwnKey(connector);
	if (key !== undefined) await storeUserKey(connector, userId, key);
	const secret = await bearerFor({ connector, userId }).catch(() => null);
	if (secret) await checkUserKey(connector, userId, secret);
	else if (key === undefined) throw new ConnectorRefusal(400, "Add your key first.");
	ringConnectors(userId);
}

/** The address to open in a browser to sign in. */
export async function startSignIn(options: {
	connector: McpConnector;
	userId: ObjectId;
	sessionId: string;
	next?: string;
}): Promise<string> {
	const { connector } = options;
	if (connector.auth !== "oauth" || !connector.oauth) {
		throw new ConnectorRefusal(400, "That connector does not use OAuth.");
	}
	try {
		return await beginAuthorization(options);
	} catch (err) {
		logger.warn({ ...oauthErrorFields(err), connector: connector.name }, "mcp_oauth_begin_failed");
		throw new ConnectorRefusal(
			502,
			err instanceof Error ? err.message : "Could not start the sign-in."
		);
	}
}
