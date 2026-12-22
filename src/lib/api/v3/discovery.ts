import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

export const discoveryEndpoint = defineEndpoint({
	name: "getDiscovery",
	method: "GET",
	path: "/api/v3/discovery",
	area: "server",
	access: "public",
	recentSignIn: false,
	summary: "What this server offers, for an app that only has its address.",
	errors: [],
	response: z.object({
		name: z.string().describe("The name of the instance."),
		versions: z.array(
			z.object({
				version: z.string(),
				status: openEnum(["preview", "stable"]),
				revision: z.number().int().describe("Grows when the contract changes."),
			})
		),
		apiBasePath: z.string(),
		issuer: z
			.string()
			.describe(
				"The server's public address, without a trailing slash. An app first normalises the address it was given: a URL, https without a scheme, host in lower case and punycode, no default port, query, fragment or trailing slash, base path kept. It asks that address and refuses the server unless this equals it (RFC 8414); a redirect from http to https does not make them equal. It refuses a sign-in whose `iss` is not this (RFC 9207)."
			),
		signIn: z.object({
			available: z
				.boolean()
				.describe("False where apps cannot sign in; the addresses are then left out."),
			authorize: z.string().optional().describe("The page to open in the system browser."),
			token: z.string().optional(),
			revoke: z.string().optional(),
		}),
	}),
});
