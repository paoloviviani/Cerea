import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const CONNECTOR_KINDS = ["deployment", "personal", "computer"] as const;
export const CONNECTOR_STATUSES = ["ready", "needs_sign_in", "name_clash", "unavailable"] as const;

const connector = z
	.object({
		id: z.string().describe("May contain slashes: it goes in a body, never a path."),
		name: z.string(),
		kind: openEnum(CONNECTOR_KINDS).describe(
			"`deployment` is offered by the server, `personal` was added by the user, `computer` runs on one of the user's computers."
		),
		enabled: z.boolean().describe("Whether the user's chats may use it."),
		locked: z.boolean().describe("The administrator keeps it on: it has no switch."),
		status: openEnum(CONNECTOR_STATUSES).describe(
			"`needs_sign_in`: the user signs in, or adds a key, on the web. `name_clash`: another connector with this name is used instead. `unavailable`: it cannot be reached now."
		),
		tools: z
			.array(z.object({ name: z.string(), description: z.string().nullable() }))
			.describe("As last listed. Empty when not known."),
	})
	.meta({ id: "Connector" });

export type ConnectorItem = z.input<typeof connector>;

const common = { area: "connectors", access: "user", recentSignIn: false } as const;

export const listConnectorsEndpoint = defineEndpoint({
	...common,
	name: "listConnectors",
	method: "GET",
	path: "/api/v3/connectors",
	summary: "The connectors (tool servers) the user can use in a chat, by name.",
	query: z.object(pageQuery(100, 200)),
	errors: ["invalid_cursor"],
	response: pageOf(connector),
});

export const updateConnectorEndpoint = defineEndpoint({
	...common,
	name: "updateConnector",
	method: "PATCH",
	path: "/api/v3/connectors",
	summary:
		"Switch one connector on or off for all of the user's chats. With an app's token, turning on a `computer` connector needs a sign-in from the last 7 days.",
	body: z.object({ id: z.string().min(1).max(512), enabled: z.boolean() }),
	maxBodyBytes: 4096,
	errors: ["forbidden", "not_found", "conflict", "reauth_required"],
	response: connector,
});
