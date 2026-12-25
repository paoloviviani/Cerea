/** The user's public links, usage and data export. No server imports. */
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const common = { area: "account", access: "user", recentSignIn: false } as const;

export const SHARE_AUDIENCES = ["signed_in", "anyone"] as const;

const AUDIENCE =
	"`signed_in`: anyone who has the address and signs in on this server. `anyone`: anyone who has the address, without signing in.";

const share = z
	.object({
		id: z.string(),
		title: z.string(),
		type: z.string().describe("A text artifact's kind (`markdown`, `html`...) or a media type."),
		kind: openEnum(["text", "file"]),
		artifactId: z.string().describe("A text artifact's identifier, or a file's name."),
		version: z.number().int().optional().describe("The version the link shows."),
		conversationId: z.string().optional().describe("Absent on the link of a file an agent showed."),
		conversationTitle: z.string().describe("The chat's title, or the computer's name."),
		source: openEnum(["conversation", "agent"]),
		audience: openEnum(SHARE_AUDIENCES, AUDIENCE),
		expiresAt: z.string().optional().describe("Absent: no expiry."),
		status: openEnum(["active", "expired", "revoked"]),
		views: z.number().int().describe("About one per viewer per day."),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.meta({ id: "PublicLink" });

export type PublicLinkItem = z.input<typeof share>;

const shareSettings = {
	enabled: z
		.boolean()
		.describe(
			"Sharing is on. Off: links cannot be made or changed, and no existing link opens (they are kept)."
		),
	onAppOrigin: z
		.boolean()
		.describe("Links for `anyone` are on the server's own address, not a separate one."),
};

export const listSharesEndpoint = defineEndpoint({
	...common,
	name: "listShares",
	method: "GET",
	path: "/api/v3/shares",
	summary:
		"The user's public links, newest first (the latest 500). A link's address is never listed: only a hash of it is stored.",
	query: z.object(pageQuery(50, 500)),
	errors: ["invalid_cursor"],
	response: pageOf(share).extend(shareSettings),
});

const made = z
	.object({
		share,
		url: z
			.string()
			.optional()
			.describe(
				"The link's address, shown only this once. It may be a path, relative to the server's address."
			),
		onAppOrigin: shareSettings.onAppOrigin,
	})
	.meta({ id: "PublicLinkResult" });

const linkOptions = {
	audience: z.enum(SHARE_AUDIENCES).optional().describe(`Absent: \`signed_in\`. ${AUDIENCE}`),
	expiryDays: z
		.number()
		.int()
		.nullable()
		.optional()
		.describe("7, 30 or 90 days from now; null or absent: no expiry."),
};
const listed = "As `GET /artifacts` gives it.";

const create = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("artifact"),
			conversationId: z.string(),
			identifier: z.string().min(1).max(500).describe(listed),
			version: z.number().int().min(1).optional().describe("Absent: the latest."),
			messageId: z.string().max(128).optional().describe("The message that made the version."),
			...linkOptions,
		})
		.meta({ id: "ShareTextArtifact" }),
	z
		.object({
			kind: z.literal("file"),
			conversationId: z.string(),
			fileId: z
				.string()
				.describe("As `GET /conversations/{id}/files` or `GET /artifacts` gives it."),
			versionId: z
				.string()
				.describe("A version a run or a tool made: an attached file cannot be shared."),
			...linkOptions,
		})
		.meta({ id: "ShareFile" }),
	z
		.object({
			kind: z.literal("agent"),
			artifactId: z.string().describe("A file a coding agent showed: `agent.artifactId`."),
			versionId: z.string().describe("As `GET /artifacts` and `GET /agents/artifacts` give it."),
			type: z
				.string()
				.min(1)
				.max(20)
				.optional()
				.describe(
					"How to show it, as the artifact panel does: a text artifact's kind or `file`. Absent: what its path opens as."
				),
			...linkOptions,
		})
		.meta({ id: "ShareAgentFile" }),
]);

export const createShareEndpoint = defineEndpoint({
	...common,
	name: "createShare",
	method: "POST",
	path: "/api/v3/shares",
	summary:
		"Makes a public link to one artifact of the user's: **everyone in the chosen audience who has the address can see a frozen copy of that version**, its title, and the user's name. Nothing else of the chat is shown, and later versions are not until the link is moved to them. An artifact has one live link: a repeat answers `conflict` (the first answer's address cannot be read again, so replace it with `rotate`). Up to 200 live links. For an agent's file (`kind` `agent`), an app needs a sign-in from the last 7 days (`reauth_required`).",
	body: create,
	maxBodyBytes: 8192,
	status: 201,
	errors: ["forbidden", "not_found", "conflict", "limit_reached", "file_too_large"],
	response: made,
});

const shareParams = z.object({ id: z.string() });

export const updateShareEndpoint = defineEndpoint({
	...common,
	name: "updateShare",
	method: "PATCH",
	path: "/api/v3/shares/{id}",
	summary:
		"Changes a link; only the fields sent. A new `audience`, or `rotate`, makes a new address (in `url`) and ends the old one. `toLatest` **shows the artifact's latest version to everyone who has the link**. An expired link can be given a new expiry; a revoked one cannot be brought back. Changing a link to an agent's file needs an app to have signed in within the last 7 days (`reauth_required`).",
	params: shareParams,
	body: z.object({
		audience: linkOptions.audience.describe(AUDIENCE),
		expiryDays: linkOptions.expiryDays.describe(
			"7, 30 or 90 days from now; null: no expiry. Absent: unchanged."
		),
		toLatest: z.boolean().optional(),
		messageId: z
			.string()
			.max(128)
			.optional()
			.describe("With `toLatest`: the message that made the latest version of the branch shown."),
		rotate: z.boolean().optional(),
	}),
	maxBodyBytes: 4096,
	errors: ["forbidden", "not_found", "file_too_large"],
	response: made,
});

export const revokeShareEndpoint = defineEndpoint({
	...common,
	name: "revokeShare",
	method: "DELETE",
	path: "/api/v3/shares/{id}",
	summary: "Revokes a link: its address stops working. It stays listed as `revoked`.",
	params: shareParams,
	status: 204,
	errors: ["not_found"],
	response: z.undefined(),
});

const usageEntry = z
	.object({
		label: z.string(),
		used: z
			.number()
			.optional()
			.describe("In `unit`. Absent for a shared budget, and when it could not be read."),
		limit: z.number().optional().describe("In `unit`. Absent: a plain figure, not a quota."),
		unit: z
			.string()
			.describe(
				"An ISO 4217 code for money (the amounts are in that currency, not its cents), else what is counted, such as `requests` or `tokens`."
			),
		period: z.string().optional().describe('Words, such as "per month".'),
		scope: openEnum(["user", "group", "global"]).optional(),
		noFigures: z
			.boolean()
			.optional()
			.describe("A budget shared by a group or everyone: it applies, but has no figures."),
		unknown: z.boolean().optional().describe("The counter could not be read: not zero."),
	})
	.meta({ id: "UsageEntry" });

const usage = z.object({
	sections: z.array(
		z
			.object({
				title: z.string(),
				entries: z.array(usageEntry),
				link: z
					.object({ label: z.string(), href: z.string() })
					.meta({ id: "UsageLink" })
					.optional()
					.describe("A page to open in a browser; a path is relative to the server."),
				error: z
					.string()
					.optional()
					.describe("Why this section has no entries, for the user to read."),
			})
			.meta({ id: "UsageSection" })
	),
});

export const getUsageEndpoint = defineEndpoint({
	...common,
	name: "getUsage",
	method: "GET",
	path: "/api/v3/usage",
	summary:
		"The user's quotas (those they set for themselves included) and spending. No sections when the server reports no usage (`features.usage`). The group that pays is in `GET /billing-accounts`.",
	errors: [],
	response: usage,
});

export const accountEndpoints: readonly Endpoint[] = [
	listSharesEndpoint,
	createShareEndpoint,
	updateShareEndpoint,
	revokeShareEndpoint,
	getUsageEndpoint,
];
