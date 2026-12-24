import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";

const computer = z
	.object({
		id: z.string(),
		name: z.string(),
		headless: z
			.boolean()
			.describe(
				"Its browser has no window: a page cannot be opened for the user. True only for a computer whose galopin is not yet updated."
			),
		default: z.boolean().describe("The user's default for browsing."),
		current: z.boolean().describe("The one the conversation asked about already uses."),
	})
	.meta({ id: "BrowserComputer" });

export type BrowserComputerItem = z.input<typeof computer>;

const computerId = z.string().min(1).max(64);
const conversationId = z.string().min(1).max(64);

const common = { area: "computers", access: "user", recentSignIn: false } as const;

export const listBrowserComputersEndpoint = defineEndpoint({
	...common,
	name: "listBrowserComputers",
	method: "GET",
	path: "/api/v3/browser/computers",
	summary:
		"The user's computers whose browser is ready, the default first. Not found when browser use is off (`me.features.browser`).",
	query: z.object({ ...pageQuery(50, 100), conversationId: conversationId.optional() }),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(computer),
});

export const setDefaultBrowserEndpoint = defineEndpoint({
	...common,
	name: "setDefaultBrowserComputer",
	method: "PUT",
	path: "/api/v3/browser/default",
	summary: "Set the user's default computer for browsing, or clear it with null.",
	body: z.object({ computerId: computerId.nullable() }),
	maxBodyBytes: 4096,
	errors: ["not_found"],
	response: z.object({ computerId: z.string().nullable() }),
});

export const openBrowserEndpoint = defineEndpoint({
	...common,
	name: "openBrowserPage",
	method: "POST",
	path: "/api/v3/browser/open",
	summary:
		"Open a page in the browser of one of the user's computers, in a new tab. With a conversation, its next browsing continues on that page.",
	body: z.object({
		computerId,
		url: z.string().max(4096).optional().describe("http or https. Absent: a blank page."),
		conversationId: conversationId.optional(),
	}),
	maxBodyBytes: 8192,
	errors: [
		"not_found",
		"computer_offline",
		"computer_busy",
		"site_blocked",
		// Only from a computer whose galopin is not yet updated.
		"browser_headless",
		"upstream_error",
	],
	response: z.object({
		computer: z.string().describe("Its name."),
		title: z.string(),
		url: z.string(),
		tied: z.boolean().describe("The conversation will continue on this page."),
	}),
});
