import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const CONNECTOR_KINDS = ["deployment", "personal", "computer"] as const;
export const CONNECTOR_STATUSES = ["ready", "needs_sign_in", "name_clash", "unavailable"] as const;
export const CONNECTOR_AUTH_TYPES = ["none", "key", "oauth", "own_key", "managed"] as const;
export const COMPUTER_TRANSPORTS = ["stdio", "http", "sse"] as const;
export const COMPUTER_STATES = ["ready", "disabled", "invalid", "needs-login", "offline"] as const;

const connector = z
	.object({
		id: z.string().describe("May contain slashes: it goes in a body or a query, never a path."),
		name: z.string(),
		kind: openEnum(CONNECTOR_KINDS).describe(
			"`deployment` is offered by the server, `personal` was added by the user, `computer` runs on one of the user's computers. A `computer` connector can be read, switched and signed in to: every other call on one answers `conflict`."
		),
		enabled: z.boolean().describe("Whether the user's chats may use it."),
		locked: z.boolean().describe("The administrator keeps it on: it has no switch."),
		status: openEnum(CONNECTOR_STATUSES).describe(
			"`needs_sign_in`: sign in with `POST /connectors/sign-in`, or add a key with `PUT /connectors/key`. `name_clash`: another connector with this name is used instead. `unavailable`: it cannot be reached now."
		),
		tools: z
			.array(z.object({ name: z.string(), description: z.string().nullable() }))
			.describe("As last listed. Empty when not known."),
	})
	.meta({ id: "Connector" });

export type ConnectorItem = z.input<typeof connector>;

// What a settings screen needs beside the list's own fields.
const settings = {
	description: z.string().nullable(),
	url: z
		.string()
		.describe(
			"The server's address. For a `deployment` connector, without anything that could hold a secret."
		),
	manageable: z
		.boolean()
		.describe("The user can change and remove it. Otherwise only the switch and their sign-in."),
	appsAllowed: z.boolean().describe("Whether the pages (MCP apps) it offers may be shown."),
	auth: z
		.object({
			type: openEnum(CONNECTOR_AUTH_TYPES).describe(
				"`key`: one stored key. `own_key`: each user brings their own. `oauth`: each user signs in. `managed`: set up by the server."
			),
			header: z
				.string()
				.nullable()
				.describe("The header a key is sent in, when not the usual one."),
			clientId: z.string().nullable(),
			ownClient: z.boolean().describe("The OAuth client was given by hand, not registered."),
			clientSecretStored: z.boolean(),
			issuer: z.string().nullable(),
			scopes: z
				.array(z.string())
				.describe("Those set on the connector. Empty: the advertised ones."),
			scopesSupported: z.array(z.string()),
		})
		.meta({ id: "ConnectorAuth" }),
	connected: z
		.boolean()
		.describe(
			"The user's chats have what they need to reach it: a key, a sign-in, or nothing to give. `status` says `name_clash` even then."
		),
	credentialStored: z
		.boolean()
		.describe("A key or sign-in is stored for the user's chats to use. It is never sent back."),
	canSignIn: z.boolean().describe("`POST /connectors/sign-in` can start a sign-in."),
	keyRefused: z.boolean().describe("The server refused the user's own key."),
	keyHelpText: z.string().nullable(),
	keyHelpUrl: z.string().nullable(),
	lastError: z
		.string()
		.nullable()
		.describe("For a `computer` connector: why its tools cannot be listed now."),
	checkedAt: z.string().nullable(),
	updatedAt: z.string().nullable().describe("When it was last changed, where that is kept."),
};

const connectorDetail = connector.extend(settings).meta({ id: "ConnectorDetail" });

export type ConnectorDetailItem = z.input<typeof connectorDetail>;

const connectorComputer = z
	.object({
		id: z.string().describe("The computer's id."),
		name: z.string().describe("The computer's name."),
		server: z.string().describe("The server's name in the computer's own configuration."),
		position: z.number().int().describe("Its place in that configuration."),
		transport: openEnum(COMPUTER_TRANSPORTS),
		description: z.string().nullable(),
		state: openEnum(COMPUTER_STATES).describe("`offline`: the computer is not connected."),
		reason: z.string().nullable().describe("Why it is not `ready`, when known."),
		allowedTools: z
			.array(z.string())
			.nullable()
			.describe("The only tools the computer lets be used, when it limits them."),
	})
	.meta({ id: "ConnectorComputer" });

const listedConnector = connector
	.extend({
		detail: z
			.object(settings)
			.meta({ id: "ConnectorSettings" })
			.optional()
			.describe(
				"With `include=detail`: what `GET /connectors/detail` adds, of a connector not on a computer."
			),
		computer: connectorComputer
			.optional()
			.describe("With `include=detail`, for a `computer` connector."),
	})
	.meta({ id: "ListedConnector" });

export type ListedConnectorItem = z.input<typeof listedConnector>;

// Visible ASCII only: anything else cannot go in a header, and the failure would name the value.
const headerText = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.regex(/^[\x20-\x7e]*$/);
// A connector's key: more than the usual limit of a server's request headers.
const key = headerText(16_384).min(1);
// A user's own key.
const ownKey = headerText(4096).min(1);
const header = z
	.string()
	.trim()
	.max(128)
	.regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
	.optional()
	.describe("`Authorization` when absent.");
const prefix = z
	.string()
	.max(32)
	.regex(/^[\x20-\x7e]*$/)
	.optional()
	.describe("What comes before the key. Absent: `Bearer ` for `Authorization`, else nothing.");

const authNone = z.object({ type: z.literal("none") }).meta({ id: "ConnectorAuthNone" });
const authClient = z
	.object({
		type: z.literal("oauth_client"),
		clientId: headerText(512).min(1),
		clientSecret: headerText(2048).min(1).optional(),
	})
	.meta({ id: "ConnectorAuthOAuthClient" });

const createAuth = z.discriminatedUnion("type", [
	z.object({ type: z.literal("auto") }).meta({ id: "ConnectorAuthAuto" }),
	authNone,
	z.object({ type: z.literal("key"), key, header, prefix }).meta({ id: "ConnectorAuthKey" }),
	z.object({ type: z.literal("oauth") }).meta({ id: "ConnectorAuthOAuth" }),
	authClient,
]);

// Not `header` and `prefix` as above: on a change, an absent field keeps what is stored.
const authKeyChange = z
	.object({
		type: z.literal("key"),
		key: key.optional().describe("Absent: the stored key stays."),
		header: header.describe("The header the key is sent in. Absent: unchanged."),
		prefix: prefix.describe(
			"What comes before the key. Absent: unchanged, except with a `header` other than the stored one, where it is `Bearer ` for `Authorization` and nothing otherwise."
		),
	})
	.meta({ id: "ConnectorAuthKeyChange" });

const changeAuth = z.discriminatedUnion("type", [authNone, authKeyChange, authClient]);

const fields = {
	name: z.string().trim().min(1).max(128),
	url: z.string().trim().max(8192).url().describe("Over HTTPS."),
	description: z.string().trim().max(300).describe("What it is for. Empty means none."),
	scopes: z
		.array(z.string().trim().min(1).max(512).regex(/^\S+$/))
		.max(100)
		.describe("Scopes to ask for at sign-in, for `oauth`. Empty: the advertised ones."),
};

const id = z.string().min(1).max(512);
const ref = z.object({ id });

const common = { area: "connectors", access: "user", recentSignIn: false } as const;
const onOne = ["forbidden", "not_found", "conflict"] as const;

export const listConnectorsEndpoint = defineEndpoint({
	...common,
	name: "listConnectors",
	method: "GET",
	path: "/api/v3/connectors",
	summary: "The connectors (tool servers) the user can use in a chat, by name.",
	query: z.object({
		...pageQuery(100, 200),
		include: z
			.enum(["detail"])
			.optional()
			.describe("`detail`: each item also has what a settings screen needs."),
	}),
	errors: ["invalid_cursor"],
	response: pageOf(listedConnector),
});

export const getConnectorEndpoint = defineEndpoint({
	...common,
	name: "getConnector",
	method: "GET",
	path: "/api/v3/connectors/detail",
	summary: "One connector, with what a settings screen needs.",
	query: ref,
	errors: onOne,
	response: connectorDetail,
});

export const createConnectorEndpoint = defineEndpoint({
	...common,
	name: "createConnector",
	method: "POST",
	path: "/api/v3/connectors",
	summary:
		"Add a personal connector. The server asks it how it signs users in and lists its tools; a server that does not answer is still added, with `lastError`.",
	body: z.object({
		name: fields.name,
		url: fields.url,
		description: fields.description.optional(),
		auth: createAuth.optional().describe("Absent: `auto`, ask the server."),
		scopes: fields.scopes.optional(),
	}),
	maxBodyBytes: 32_768,
	status: 201,
	errors: ["forbidden", "conflict", "unavailable"],
	response: connectorDetail,
});

export const updateConnectorEndpoint = defineEndpoint({
	...common,
	name: "updateConnector",
	method: "PATCH",
	path: "/api/v3/connectors",
	summary:
		"Switch one connector on or off for all of the user's chats, and change a personal one. Only the fields sent change. A new address or new scopes drop the sign-ins. With an app's token, turning on a `computer` connector needs a sign-in from the last 7 days.",
	body: z.object({
		id,
		enabled: z.boolean().optional(),
		name: fields.name.optional(),
		url: fields.url.optional(),
		description: fields.description.optional(),
		scopes: fields.scopes.optional(),
		auth: changeAuth
			.optional()
			.describe(
				"`none` drops a stored key, and for `oauth` stops asking users to sign in (for a server that no longer does); `key` without `key` changes only how it is sent. For a connector with a stored key, a `url` on another origin needs `auth`: a new key or client, or `none`; the stored key is never sent there. For one with a client given by hand, any new `url` needs `auth`."
			),
		appsAllowed: z.boolean().optional(),
	}),
	maxBodyBytes: 32_768,
	errors: ["forbidden", "not_found", "conflict", "reauth_required", "unavailable"],
	response: connector,
});

export const deleteConnectorEndpoint = defineEndpoint({
	...common,
	name: "deleteConnector",
	method: "DELETE",
	path: "/api/v3/connectors",
	summary: "Remove a personal connector and its sign-ins.",
	query: ref,
	status: 204,
	errors: onOne,
	response: z.undefined(),
});

export const checkConnectorEndpoint = defineEndpoint({
	...common,
	name: "checkConnector",
	method: "POST",
	path: "/api/v3/connectors/check",
	summary:
		"Check a personal connector: list its tools again, and for one without a stored key ask the server again how it signs users in. A failure is in `lastError`.",
	body: ref,
	maxBodyBytes: 4096,
	errors: onOne,
	response: connectorDetail,
});

export const signInConnectorEndpoint = defineEndpoint({
	...common,
	name: "signInConnector",
	method: "POST",
	path: "/api/v3/connectors/sign-in",
	summary:
		"Start signing in: open `authorizeUrl` in the system browser, where the user must be signed in to Cerea as themselves. The browser ends on a Cerea page saying how it went; the app learns a successful one from the `connector` event (for a connector on a computer, the `computer` event) and the connector's `status`. A declined or failed sign-in sends nothing: give up waiting after a while.",
	body: z.object({
		id,
		next: z
			.string()
			.max(2000)
			.optional()
			.describe(
				"For the web interface only: the path to come back to. Ignored with an app's token."
			),
	}),
	maxBodyBytes: 4096,
	errors: [...onOne, "computer_offline", "upstream_error"],
	response: z.object({ authorizeUrl: z.string() }),
});

export const signOutConnectorEndpoint = defineEndpoint({
	...common,
	name: "signOutConnector",
	method: "POST",
	path: "/api/v3/connectors/sign-out",
	summary: "Drop the user's own sign-in or own key. The connector stays.",
	body: ref,
	maxBodyBytes: 4096,
	errors: onOne,
	response: connectorDetail,
});

export const putConnectorKeyEndpoint = defineEndpoint({
	...common,
	name: "putConnectorKey",
	method: "PUT",
	path: "/api/v3/connectors/key",
	summary:
		"The user's own key for a connector where each user brings one (`auth.type` `own_key`): stored, then tried. A refused key shows as `keyRefused`. Without `key`, the stored one is tried again.",
	body: z.object({ id, key: ownKey.optional() }),
	maxBodyBytes: 8192,
	errors: [...onOne, "unavailable"],
	response: connectorDetail,
});
