import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";

export const listBillingAccountsEndpoint = defineEndpoint({
	name: "listBillingAccounts",
	method: "GET",
	path: "/api/v3/billing-accounts",
	area: "settings",
	access: "user",
	recentSignIn: false,
	summary: "The accounts this user may bill. Empty where there is nothing to choose.",
	query: z.object(pageQuery(100, 200)),
	errors: ["invalid_cursor", "not_found", "upstream_error"],
	response: pageOf(
		z.object({
			id: z.string().describe("What `billingAccountId` in the settings takes."),
			name: z.string(),
			isDefault: z.boolean().describe("The account billed when none is chosen, if there is one."),
			current: z.boolean().describe("The account the settings page shows as chosen."),
		})
	),
});

export const listDocumentReadersEndpoint = defineEndpoint({
	name: "listDocumentReaders",
	method: "GET",
	path: "/api/v3/document-readers",
	area: "settings",
	access: "user",
	recentSignIn: false,
	summary: "The models that can read an uploaded document, for `documentReaderId`.",
	query: z.object(pageQuery(100, 200)),
	errors: ["invalid_cursor"],
	response: pageOf(
		z.object({
			id: z.string(),
			isDefault: z.boolean().describe("The server's default."),
		})
	),
});
