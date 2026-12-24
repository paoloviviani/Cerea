/**
 * The OAuth client for MCP connectors (ADR 0064).
 *
 * The protocol (registration by RFC 7591, PKCE S256, the RFC 8707 resource
 * indicator, the code exchange and refresh) is the MCP SDK's `auth()`, driven
 * through an `OAuthClientProvider` over our per-user stores (ADR 0163). What is
 * ours is the storage, the session binding, the SSRF-safe transport, and a
 * callback on our own origin — which is the part that makes this
 * straightforward rather than the ordeal ADR 0063 documents. The redirect URI
 * is a route we serve, so there is no localhost, no tunnel, and nothing to
 * negotiate with the provider about where it may send a browser.
 *
 * Three things hold the security of this together.
 *
 * **State is bound to the user and is single-use.** It is stored with the
 * user (and the session) that started the flow and deleted when consumed. An
 * authorization code arriving with a state we did not issue to *this user* is
 * discarded — otherwise a callback is a way to attach an attacker's
 * authorisation to somebody else's account, which is the classic CSRF against
 * this flow (an attacker sends a victim their own authorize URL; the victim
 * consents; the tokens would land on the attacker's user). It is the user and
 * not the session, because the desktop app hands the consent page to the
 * system browser, which comes back to the callback in a different session of
 * the same person; the session id is kept on the row for the log only. The user binding relies on
 * Cerea's own login being protected against login CSRF (`src/routes/login/callback/+server.ts`
 * checks its state against the session).
 *
 * **The verifier never leaves the server.** PKCE's point is that an
 * intercepted code cannot be exchanged; that only holds if the verifier is not
 * also in transit. It lives in the pending row.
 *
 * **Tokens are sealed before they are stored.** See `secretBox.ts` for why the
 * key has no default.
 *
 * And every outbound call goes through `ssrfSafeFetch` (handed to `auth()` as
 * its `fetchFn`), which is not optional here. The chain is attacker-influenced end to end: a URL somebody typed names
 * a metadata document, that document names an authorization server, and we then
 * post a client registration and later an authorization *code* to whatever it
 * said. Plain `fetch` would make a connector a way to reach anything the
 * container can — `https://` in the schema stops none of it, since a hostname
 * is free to resolve into the compose network. This was written with `fetch`
 * first and is the one thing in this file that was wrong rather than merely
 * incomplete.
 */

import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import {
	auth,
	OAuthError,
	registerClient,
	resolveClientMetadata,
	type OAuthClientMetadata,
	type OAuthClientProvider,
	type OAuthDiscoveryState,
	type StoredOAuthClientInformation,
	type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { base } from "#lib/utils/base.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ssrfSafeFetch } from "#lib/server/urlSafety.ts";
import { open, seal } from "./secretBox";
import { signInAt, signInIsFor } from "./signInRow.ts";
import { APP_STATE_PREFIX, signedInPage } from "./signedInPage.ts";
import type { McpConnector, McpRegistration, McpToken } from "#lib/types/McpConnector.ts";
import {
	authorizationParams,
	offlineAccessNeedsConsentPrompt,
	requestedScopes,
	sendsResource,
} from "./providerQuirks";
import { appConfig } from "#lib/server/appConfig.ts";
import { ringConnectors } from "#lib/server/bus/channels.ts";
import {
	findOwnedRow,
	isDuplicateKey,
	withOwnerSet,
	writeOwnedRow,
} from "#lib/server/identity/ownedRow.ts";
import { hasOwnerKey, ownerFilterValue, ownerKeysFor } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** How long a person has to finish a consent screen before the state expires. */
const PENDING_TTL_MINUTES = 15;
/** Refresh this long before expiry, so a call does not race the clock. */
const REFRESH_SKEW_SECONDS = 60;
/** Per request, as before the SDK took over the protocol. */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * The one redirect URI, registered once per connector and used for every
 * flow.
 *
 * Built from `PUBLIC_ORIGIN` rather than the request, deliberately: a redirect
 * URI that varied with whatever `Host` header arrived would be registered
 * under one value and used under another, and an attacker-supplied `Host`
 * would be a way to move where a code is delivered.
 */
export function redirectUri(): string {
	const origin = appConfig.PUBLIC_ORIGIN;
	if (!origin) {
		throw new Error("PUBLIC_ORIGIN is not set, so the OAuth redirect URI cannot be built");
	}
	return `${origin.replace(/\/$/, "")}${base}/mcp/callback`;
}

/**
 * The transport handed to the SDK for every request it makes (registration,
 * code exchange, refresh). Nothing in the OAuth path may use plain `fetch`.
 */
export function oauthFetch(url: string | URL, init?: RequestInit): Promise<Response> {
	return ssrfSafeFetch(url, {
		...init,
		signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

/** Thrown by a non-interactive provider when the SDK would start a fresh sign-in. */
class SignInRequired extends Error {}

/** A code arrived for a state issued to a different user than the one signed in. */
export class OAuthUserMismatchError extends Error {
	constructor() {
		super("this sign-in was started by a different user");
		this.name = "OAuthUserMismatchError";
	}
}

/**
 * What is safe to log or show about an error from the SDK: its class, the
 * OAuth error code and the HTTP status. An SDK error message can carry the
 * token endpoint's raw response body, so the message of an `OAuthError` is
 * never used; any other error's message is truncated.
 */
export function oauthErrorFields(err: unknown): {
	errName: string;
	errCode?: string;
	errStatus?: number;
	errMessage?: string;
} {
	const e = err as { name?: unknown; code?: unknown; status?: unknown; message?: unknown };
	const isOAuth = err instanceof OAuthError;
	return {
		errName: typeof e?.name === "string" ? e.name : typeof err,
		...(typeof e?.code === "string" ? { errCode: e.code } : {}),
		...(typeof e?.status === "number" ? { errStatus: e.status } : {}),
		...(!isOAuth && typeof e?.message === "string" ? { errMessage: e.message.slice(0, 200) } : {}),
	};
}

/** A short, body-free description of an SDK error, for a message that may be shown. */
function describeError(err: unknown): string {
	const f = oauthErrorFields(err);
	if (err instanceof OAuthError) return `the server answered ${f.errCode ?? "with an error"}`;
	return f.errMessage ?? f.errName;
}

/** The issuer to stamp on stored credentials: the one discovery recorded. */
function issuerOf(connector: McpConnector): string {
	return connector.oauth?.issuer || new URL(connector.oauth?.authorizationEndpoint ?? "").origin;
}

/**
 * What discovery already found, in the SDK's shape, so `auth()` makes no
 * discovery requests of its own. `scopes_supported` is left out on purpose: our
 * scope choice is `requestedScopes`, and the SDK would otherwise add
 * `offline_access` to it.
 */
function discoveryStateOf(connector: McpConnector): OAuthDiscoveryState {
	const oauth = connector.oauth;
	if (!oauth) throw new Error("this connector has no discovered OAuth configuration");
	const issuer = issuerOf(connector);
	return {
		authorizationServerUrl: issuer,
		authorizationServerMetadata: {
			issuer,
			authorization_endpoint: oauth.authorizationEndpoint,
			token_endpoint: oauth.tokenEndpoint,
			...(oauth.registrationEndpoint ? { registration_endpoint: oauth.registrationEndpoint } : {}),
			response_types_supported: ["code"],
			...(oauth.supportsS256 ? { code_challenge_methods_supported: ["S256"] } : {}),
		},
		resourceMetadata: { resource: oauth.resource, authorization_servers: [issuer] },
	};
}

function clientMetadataOf(connector: McpConnector): OAuthClientMetadata {
	return {
		client_name: appConfig.PUBLIC_APP_NAME || "Cerea",
		redirect_uris: [redirectUri()],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		// `none` first: PKCE is what protects the exchange, and a public
		// client avoids storing a secret we do not need. A server that
		// insists on a secret will say so in its response, and we store
		// whatever it gives back.
		token_endpoint_auth_method: "none",
		scope: requestedScopes(connector)?.join(" "),
	};
}

type ProviderMode =
	| {
			/** Start a flow: the verifier is stored with the user (and session) that began it. */
			kind: "begin";
			sessionId: string;
			next: string;
	  }
	| {
			/** Finish a flow: the verifier comes from the consumed pending row. */
			kind: "complete";
			verifier: string;
	  }
	| {
			/** Refresh only. A fresh sign-in cannot happen here, so it throws. */
			kind: "refresh";
			/** The user's rows for the connector as they were when the refresh began. */
			read: ReadSignIn[];
	  };

/** The parts of a sign-in that a new one or another refresh changes. */
type ReadSignIn = Pick<McpToken, "_id" | "refreshTokenSealed" | "signedInAt">;

/** That row, only while it still holds what was read: a refresh never touches a later sign-in. */
const unchanged = (row: ReadSignIn, url: string) => ({
	_id: row._id,
	refreshTokenSealed: row.refreshTokenSealed ?? { $exists: false },
	signedInAt: row.signedInAt ?? { $exists: false },
	...signInAt(url),
});

/**
 * What a sign-in is made for. An edit of any of it drops the sign-ins, so an exchange that began
 * before the edit must not store one after it. Not `revision`: a new name or description counts too.
 */
const signInTerms = (c: McpConnector) =>
	JSON.stringify([c.url, c.auth, c.registration?.clientId, c.scopes ?? []]);

async function assertSameTerms(begun: McpConnector): Promise<void> {
	const now = await collections.mcpConnectors.findOne({ _id: begun._id });
	if (!now || signInTerms(now) !== signInTerms(begun)) {
		throw new Error("the connector changed; sign in again");
	}
}

/**
 * `OAuthClientProvider` over Cerea's per-user stores: `mcpConnectors`
 * (registration), `mcpOauthPending` (state and verifier) and `mcpTokens`
 * (sealed tokens). One instance serves one person's one connector.
 */
class ConnectorOAuthProvider implements OAuthClientProvider {
	authorizationUrl?: URL;
	private issuedState?: string;
	private verifierRead = false;
	/** The sign-in last read, which is the only one a refresh may write or delete. */
	private heldRow?: ReadSignIn;

	constructor(
		private readonly connector: McpConnector,
		private readonly userId: OwnerKey,
		private readonly mode: ProviderMode
	) {
		// Defined only where `resource` must be left out (Google, Entra ID). Otherwise the
		// hook is absent, and the SDK sends the stored resource string exactly
		// as it is (a pathless `https://host` is not rewritten to `https://host/`).
		const oauth = connector.oauth;
		if (oauth && !sendsResource(oauth)) this.validateResourceURL = () => Promise.resolve(undefined);
		this.skipOfflineAccessConsentPrompt = Boolean(oauth && !offlineAccessNeedsConsentPrompt(oauth));
	}

	get redirectUrl(): string {
		return redirectUri();
	}

	get clientMetadata(): OAuthClientMetadata {
		return clientMetadataOf(this.connector);
	}

	// Diagnostics go to our log, at a level that does not carry credentials.
	sdkLogger = {
		warn: (message: unknown) =>
			logger.warn(
				{ connector: this.connector.name, message: String(message).slice(0, 300) },
				"mcp_oauth_sdk"
			),
	};

	state(): string {
		const forApp = this.mode.kind === "begin" && this.mode.next === signedInPage();
		this.issuedState = (forApp ? APP_STATE_PREFIX : "") + randomBytes(32).toString("base64url");
		return this.issuedState;
	}

	clientInformation(): StoredOAuthClientInformation | undefined {
		const registration = this.connector.registration;
		if (!registration) return undefined;
		return {
			client_id: registration.clientId,
			...(registration.clientSecretSealed
				? { client_secret: open(registration.clientSecretSealed) }
				: {}),
			issuer: issuerOf(this.connector),
		};
	}

	// Registration happens in `register()`, before `auth()`, so a connector
	// that offers none fails with our message; an issuer stamp the SDK adds
	// to a registration we already hold is not worth a write.
	saveClientInformation(): void {}

	/** Client credentials in the form body, as this code has always sent them. */
	addClientAuthentication = (_headers: Headers, params: URLSearchParams): void => {
		const info = this.clientInformation();
		if (!info) return;
		params.set("client_id", info.client_id);
		if (info.client_secret) params.set("client_secret", info.client_secret);
	};

	/**
	 * RFC 8707, except where the provider does not implement it: returning
	 * `undefined` leaves `resource` out of every request (Google, Entra ID). Set in the
	 * constructor, for those providers only.
	 */
	validateResourceURL?: () => Promise<URL | undefined>;

	/** Set for Entra ID, where `prompt=consent` would lock ordinary users out. */
	readonly skipOfflineAccessConsentPrompt: boolean;

	discoveryState(): OAuthDiscoveryState {
		return discoveryStateOf(this.connector);
	}

	saveDiscoveryState(): void {}

	async tokens(): Promise<StoredOAuthTokens | undefined> {
		const row = await findOwnedRow(collections.mcpTokens, this.userId, {
			connectorId: this.connector._id,
		});
		if (!row || !signInIsFor(row, this.connector)) return undefined;
		this.heldRow = row;
		return {
			access_token: open(row.accessTokenSealed),
			token_type: "Bearer",
			...(row.refreshTokenSealed ? { refresh_token: open(row.refreshTokenSealed) } : {}),
			...(row.expiresAt
				? { expires_in: Math.max(0, Math.round((row.expiresAt.getTime() - Date.now()) / 1000)) }
				: {}),
			...(row.scope ? { scope: row.scope } : {}),
			issuer: issuerOf(this.connector),
		};
	}

	async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
		await storeTokens({
			connector: this.connector,
			userId: this.userId,
			body: tokens as unknown as Record<string, unknown>,
			signedIn: this.mode.kind === "complete",
			heldRow: this.heldRow,
		});
	}

	async saveCodeVerifier(verifier: string): Promise<void> {
		if (this.mode.kind !== "begin") return;
		if (!this.issuedState) throw new Error("no state was issued for this sign-in");
		await collections.mcpOauthPending.insertOne({
			_id: new ObjectId(),
			state: this.issuedState,
			connectorId: this.connector._id,
			url: this.connector.url,
			userId: await writeOwnerKey(this.userId),
			// The session that started it, kept for the log only. The callback binds to
			// `userId`: the desktop app finishes a flow in the system browser, which is
			// a different session of the same person.
			sessionId: this.mode.sessionId,
			verifier,
			next: this.mode.next,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + PENDING_TTL_MINUTES * 60_000),
		});
	}

	/**
	 * One-shot in the callback: an authorization code is spent by its first
	 * exchange, so if `auth()` retries after a refusal the second read fails
	 * here, before any request, instead of sending the same code again.
	 */
	codeVerifier(): string {
		if (this.mode.kind !== "complete") throw new Error("no code verifier is held for this flow");
		if (this.verifierRead) throw new Error("the authorization code was already used");
		this.verifierRead = true;
		return this.mode.verifier;
	}

	redirectToAuthorization(url: URL): void {
		if (this.mode.kind === "refresh") throw new SignInRequired();
		// Provider quirks, e.g. Google's `access_type=offline` for a refresh token.
		const oauth = this.connector.oauth;
		if (oauth) {
			for (const [key, value] of Object.entries(authorizationParams(oauth))) {
				url.searchParams.set(key, value);
			}
		}
		this.authorizationUrl = url;
	}

	/**
	 * The SDK calls this when the server refuses what we hold. A refused token
	 * is deleted: the honest outcome is "sign in again", and keeping a dead one
	 * would make every later call fail the same way with no prompt. A client
	 * registration is never discarded here (a static one is the person's). In the
	 * callback leg nothing is discarded at all.
	 */
	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
		// The callback exchanges a code; it must not delete what the person
		// already holds because that one exchange was refused.
		if (this.mode.kind === "complete") return;
		if (scope === "all" || scope === "tokens") {
			// Also the row the user may hold under their other key during the re-key (ADR 0161),
			// which would otherwise be used next. A row changed since it was read stays.
			const read = this.mode.kind === "refresh" ? this.mode.read : [];
			for (const row of [...(this.heldRow ? [this.heldRow] : []), ...read]) {
				await collections.mcpTokens.deleteOne(unchanged(row, this.connector.url));
			}
		}
	}
}

/**
 * Register this deployment with a connector's authorization server (RFC 7591).
 * Cerea registers first, and only when the connector has no registration.
 */
export async function register(connector: McpConnector): Promise<McpRegistration> {
	const endpoint = connector.oauth?.registrationEndpoint;
	if (!endpoint) {
		throw new Error(
			"this authorization server offers no dynamic registration, so a client id must be " +
				"configured by hand"
		);
	}

	const state = discoveryStateOf(connector);
	let info;
	try {
		info = await registerClient(state.authorizationServerUrl, {
			metadata: state.authorizationServerMetadata,
			clientMetadata: resolveClientMetadata({
				clientMetadata: clientMetadataOf(connector),
				redirectUrl: redirectUri(),
			}),
			scope: requestedScopes(connector)?.join(" "),
			fetchFn: oauthFetch,
		});
	} catch (err) {
		throw new Error(`registration failed: ${describeError(err)}`, { cause: err });
	}

	logger.info(
		{ connector: connector.name, issuer: connector.oauth?.issuer },
		"mcp_oauth_registered"
	);

	return {
		clientId: info.client_id,
		clientSecretSealed: info.client_secret ? seal(info.client_secret) : undefined,
		registeredAt: new Date(),
		source: "dcr",
	};
}

/**
 * A registration somebody already holds, rather than one we asked for.
 *
 * Open WebUI calls this shape `oauth_2.1_static` and it exists for the same
 * reason there: a provider is free not to offer RFC 7591 at all, and without
 * this such a server cannot be signed in to — `canAuthorize` is false and the
 * button is disabled, which is a dead end rather than an inconvenience.
 *
 * Everything else is unchanged. Metadata discovery still finds the endpoints,
 * PKCE still protects the exchange, and the token endpoint already sends
 * `client_secret` in the form when one is present — so a confidential client
 * needed no new code path, only a way to say what its credentials are.
 */
export function staticRegistration(options: {
	clientId: string;
	clientSecret?: string;
}): McpRegistration {
	return {
		clientId: options.clientId,
		clientSecretSealed: options.clientSecret ? seal(options.clientSecret) : undefined,
		registeredAt: new Date(),
		source: "static",
	};
}

/**
 * Begin a flow: returns the URL to send the browser to.
 *
 * Registers first if this connector has never been registered, so that adding
 * a connector and signing in to it is one action for the person doing it.
 */
export async function beginAuthorization(options: {
	connector: McpConnector;
	userId: ObjectId;
	sessionId: string;
	/** Where to land afterwards, within this app. */
	next?: string;
}): Promise<string> {
	const { userId, sessionId, next } = options;
	let connector = options.connector;
	if (!connector.oauth) throw new Error("this connector has no discovered OAuth configuration");

	if (!connector.registration) {
		const registration = await register(connector);
		// Two tabs may both get here; the first write wins and both use it, so
		// the client id sent to the provider is the one that is stored.
		const written = await collections.mcpConnectors.updateOne(
			{ _id: connector._id, url: connector.url, registration: { $exists: false } },
			{ $set: { registration, updatedAt: new Date() } }
		);
		if (written.modifiedCount === 1) {
			connector = { ...connector, registration };
		} else {
			const current = await collections.mcpConnectors.findOne({ _id: connector._id });
			// A client registered for one address is not used with what an edit has put there since.
			if (!current?.registration || current.url !== connector.url) {
				throw new Error("the connector was changed or removed; try again");
			}
			connector = { ...connector, registration: current.registration };
		}
	}

	const provider = new ConnectorOAuthProvider(connector, userId, {
		kind: "begin",
		sessionId,
		next: next ?? `${base}/`,
	});
	const result = await auth(provider, {
		serverUrl: connector.url,
		scope: requestedScopes(connector)?.join(" "),
		fetchFn: oauthFetch,
		// Starting a sign-in must not be answered by silently refreshing a
		// token the person already holds.
		forceReauthorization: true,
	});
	if (result !== "REDIRECT" || !provider.authorizationUrl) {
		throw new Error("the sign-in did not produce an authorization URL");
	}
	return provider.authorizationUrl.toString();
}

export interface Exchanged {
	next: string;
	/** For the log line, which should name a connector rather than an id. */
	connectorName: string;
	/**
	 * For the callback to put in the URL, so the browser can switch on the
	 * connector that was just authorised. Safe to expose: it addresses a row
	 * this person owns, and every use of it re-checks that ownership and looks
	 * the token up by `(userId, connectorId)`.
	 */
	connectorId: string;
}

/**
 * Finish a flow: exchange the code and store the tokens for that person.
 *
 * The signed-in user is checked against the user the state was issued to,
 * rather than trusting the state alone, which is the difference between a
 * CSRF-protected callback and a decorative one. The session is not compared: the
 * desktop app opens the consent page in the system browser, so the callback
 * arrives in another session of the same user. Tokens are stored under
 * `pending.userId`, so requiring the caller to be that user is what keeps an
 * attacker's authorize URL from attaching their authorisation to a victim's
 * consent (or the reverse).
 */
export async function completeAuthorization(options: {
	state: string;
	code: string;
	/** The signed-in user on the callback request. */
	userId: ObjectId;
	/** The callback's session, for the log only. */
	sessionId?: string;
}): Promise<Exchanged> {
	const { state, code, userId, sessionId } = options;

	// Consumed in one step, so a replayed code finds nothing — the atomicity
	// is the protection, not a tidiness.
	const pending = await collections.mcpOauthPending.findOneAndDelete({ state });
	if (!pending) throw new Error("this sign-in has expired or was already completed");
	if (!hasOwnerKey(await ownerKeysFor(userId), pending.userId)) {
		logger.warn(
			{ state: state.slice(0, 8), connectorId: pending.connectorId.toString() },
			"mcp_oauth_state_user_mismatch"
		);
		throw new OAuthUserMismatchError();
	}
	if (pending.sessionId !== sessionId) {
		// Expected from the desktop app (system browser); same user, so allowed.
		logger.info(
			{ state: state.slice(0, 8), connectorId: pending.connectorId.toString() },
			"mcp_oauth_cross_session_completion"
		);
	}
	if (pending.expiresAt.getTime() < Date.now()) {
		throw new Error("this sign-in expired before it was completed");
	}

	const connector = await collections.mcpConnectors.findOne({ _id: pending.connectorId });
	if (!connector?.oauth || !connector.registration) {
		throw new Error("that connector is gone, or is no longer configured for OAuth");
	}

	// Before any request: the code and the verifier go to no server but the one that was asked.
	if (!signInIsFor(pending, connector)) {
		throw new Error("the connector's address changed; sign in again");
	}
	const provider = new ConnectorOAuthProvider(connector, userId, {
		kind: "complete",
		verifier: pending.verifier,
	});
	try {
		await auth(provider, {
			serverUrl: connector.url,
			authorizationCode: code,
			scope: requestedScopes(connector)?.join(" "),
			fetchFn: oauthFetch,
		});
	} catch (err) {
		throw new Error(`the token exchange failed: ${describeError(err)}`, { cause: err });
	}

	logger.info({ connector: connector.name }, "mcp_oauth_connected");
	return {
		next: pending.next,
		connectorName: connector.name,
		connectorId: connector._id.toString(),
	};
}

async function storeTokens(options: {
	/** As read when the exchange or refresh began: its address goes on the row. */
	connector: McpConnector;
	userId: OwnerKey;
	body: Record<string, unknown>;
	/** From a code exchange, not a refresh. */
	signedIn: boolean;
	/** For a refresh: the row whose refresh token was used, as read. */
	heldRow?: ReadSignIn;
}): Promise<void> {
	const { connector, userId, body, signedIn } = options;
	const connectorId = connector._id;
	const expiresIn = typeof body.expires_in === "number" ? body.expires_in : undefined;
	const now = new Date();

	const update = {
		$set: {
			accessTokenSealed: seal(String(body.access_token)),
			url: connector.url,
			// Kept only when given: a server that issues none means the
			// person signs in again when it expires, which is correct
			// rather than something to paper over.
			...(typeof body.refresh_token === "string"
				? { refreshTokenSealed: seal(body.refresh_token) }
				: {}),
			...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}),
			...(typeof body.scope === "string" ? { scope: body.scope } : {}),
			...(signedIn ? { signedInAt: now } : {}),
			updatedAt: now,
		},
		$setOnInsert: { _id: new ObjectId(), connectorId, userId, createdAt: now },
	};
	if (!signedIn) {
		// No upsert: a sign-in removed while the refresh was under way stays removed.
		if (!options.heldRow) return;
		await collections.mcpTokens.updateOne(unchanged(options.heldRow, connector.url), {
			$set: update.$set,
		});
		ringConnectors(userId);
		return;
	}
	// Only a row at this address is written over. One at another, also one stored since the
	// delete, fails the upsert on the unique index and is deleted on the next round.
	const atThisAddress = { connectorId, ...signInAt(connector.url) };
	for (let attempt = 0; ; attempt++) {
		try {
			await writeOwnedRow(collections.mcpTokens, userId, atThisAddress, async (filter, set) => {
				// The server may have been slow to answer: not over a sign-in made since an edit.
				await assertSameTerms(connector);
				// A sign-in at another address would lend this one its refresh token, expiry and scope.
				await collections.mcpTokens.deleteMany({
					connectorId,
					userId: await ownerFilterValue(userId),
					url: { $exists: true, $ne: connector.url },
				});
				return collections.mcpTokens.updateOne(filter, withOwnerSet(update, set), {
					upsert: true,
				});
			});
			break;
		} catch (err) {
			if (attempt >= 2 || !isDuplicateKey(err)) throw err;
		}
	}
	try {
		// An edit between the check and the write has already dropped the sign-ins it found.
		await assertSameTerms(connector);
	} catch (err) {
		// The sealed value is never the same twice, so this is the row only as written here.
		await collections.mcpTokens.deleteOne({
			connectorId,
			accessTokenSealed: update.$set.accessTokenSealed,
		});
		throw err;
	} finally {
		ringConnectors(userId);
	}
}

/**
 * The bearer token to use for one person on one connector, or null.
 *
 * Refreshes shortly *before* expiry rather than after a 401, so a tool call
 * does not fail on a clock boundary. A refresh that fails deletes the row it
 * used, unless that row has changed since: the honest outcome is "sign in again", and keeping a dead token would make every
 * later call fail the same way with no prompt.
 */
export async function bearerFor(options: {
	connector: McpConnector;
	userId: ObjectId;
}): Promise<string | null> {
	const { connector, userId } = options;

	if (connector.auth === "none") return null;
	if (connector.auth === "token") {
		return connector.tokenSealed ? open(connector.tokenSealed) : null;
	}

	const row = await findOwnedRow(collections.mcpTokens, userId, { connectorId: connector._id });
	if (!row || !signInIsFor(row, connector)) return null;
	// A user's own key does not expire here; one the server refused is not sent again.
	if (connector.auth === "user-key") return row.refusedAt ? null : open(row.accessTokenSealed);

	const stillGood =
		!row.expiresAt || row.expiresAt.getTime() - REFRESH_SKEW_SECONDS * 1000 > Date.now();
	if (stillGood) return open(row.accessTokenSealed);

	if (!row.refreshTokenSealed || !connector.oauth || !connector.registration) {
		await collections.mcpTokens.deleteOne(unchanged(row, connector.url));
		return null;
	}

	// One refresh at a time: a server that rotates refuses the second use of a token, and that
	// refusal can arrive before the first answer is stored.
	const flight = `${row._id}:${row.refreshTokenSealed}:${connector.url}`;
	let refreshing = refreshes.get(flight);
	if (!refreshing) {
		refreshing = refresh(connector, userId, row).finally(() => refreshes.delete(flight));
		refreshes.set(flight, refreshing);
	}
	return refreshing;
}

const refreshes = new Map<string, Promise<string | null>>();

async function refresh(
	connector: McpConnector,
	userId: ObjectId,
	row: McpToken
): Promise<string | null> {
	const others = await collections.mcpTokens
		.find(
			{
				_id: { $ne: row._id },
				connectorId: connector._id,
				userId: await ownerFilterValue(userId),
				...signInAt(connector.url),
			},
			{ projection: { refreshTokenSealed: 1, signedInAt: 1 } }
		)
		.toArray();
	const provider = new ConnectorOAuthProvider(connector, userId, {
		kind: "refresh",
		read: [row, ...others],
	});
	try {
		const result = await auth(provider, {
			serverUrl: connector.url,
			fetchFn: oauthFetch,
		});
		if (result !== "AUTHORIZED") throw new SignInRequired();
		const fresh = await findOwnedRow(collections.mcpTokens, userId, {
			connectorId: connector._id,
		});
		if (!fresh || !signInIsFor(fresh, connector)) throw new SignInRequired();
		return open(fresh.accessTokenSealed);
	} catch (err) {
		logger.info(
			{ ...oauthErrorFields(err), connector: connector.name },
			"mcp_oauth_refresh_failed"
		);
		await collections.mcpTokens.deleteOne(unchanged(row, connector.url));
		// What is stored now may be newer: another process's refresh, or a new sign-in.
		const now = await findOwnedRow(collections.mcpTokens, userId, {
			connectorId: connector._id,
		});
		const usable =
			now &&
			signInIsFor(now, connector) &&
			now.accessTokenSealed !== row.accessTokenSealed &&
			(!now.expiresAt || now.expiresAt.getTime() > Date.now());
		return usable ? open(now.accessTokenSealed) : null;
	}
}
