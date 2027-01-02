/** A chat's messages (ADR 0169, section 7). */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { partSchema, turnStatsSchema, updateSchema, webOnly } from "./replyEvents.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const messageFile = z
	.object({
		fileId: z.string().optional().describe("Absent when the file is no longer kept."),
		versionId: z.string().optional(),
		name: z.string(),
		mime: z.string(),
		size: z.number().optional(),
		available: z.boolean(),
		withheld: z
			.object({ rule: z.string(), pipeline: z.string().optional() })
			.optional()
			.describe("A privacy rule withheld the file: it is listed, and no tool may read it."),
		pages: z.number().optional().describe("Pages read from a document."),
		durationSeconds: z.number().optional(),
		extractionError: openEnum([
			"no-reader",
			"no-credential",
			"refused",
			"unreachable",
			"no-text",
			"empty",
			"unsupported",
		])
			.optional()
			.describe("Why a document's text could not be read."),
		extractionReason: z.string().optional().describe("The same, in the reader's own words."),
		readerModel: z.string().optional().describe("The model that read the document."),
		readerFallback: z
			.boolean()
			.optional()
			.describe("The chosen reader was unavailable, so the default one read it."),
		language: z.string().optional().describe("The language heard in a recording."),
		web: webOnly,
	})
	.meta({ id: "MessageFile" });

export const messageSchema = z
	.object({
		id: z.string(),
		parentId: z.string().optional().describe("Absent on the first message."),
		children: z.array(z.string()).describe("More than one where the chat branches."),
		role: openEnum(["user", "assistant", "system"]),
		createdAt: z.string().optional(),
		updatedAt: z.string().optional(),
		parts: z.array(partSchema),
		updates: z.array(updateSchema),
		files: z.array(messageFile),
		status: openEnum(["running", "waiting", "awaiting_input", "done", "stopped", "failed"])
			.optional()
			.describe("For a reply."),
		eventNumber: z
			.number()
			.int()
			.optional()
			.describe("On an unfinished reply: follow its events with `after` set to this."),
		origin: openEnum(["typed", "schedule", "wake", "chat"]).optional(),
		dictated: z.boolean().optional(),
		unseenLinks: z
			.array(z.string())
			.optional()
			.describe(
				"On a reply: web links in it that did not appear in anything the chat read or was given. Compare a link with these as `https://host/path?query`: host without `www.`, no fragment, trailing slash or tracking parameters; a YouTube video is `https://youtube.com/watch?v=ID`, an arXiv paper `https://arxiv.org/abs/ID`. A link left out is not verified."
			),
		score: z.number().int().optional(),
		route: z
			.object({ route: z.string(), model: z.string(), provider: z.string().optional() })
			.optional(),
		stats: turnStatsSchema.optional(),
		oneVersionPerTurn: z
			.boolean()
			.optional()
			.describe("All the writes of this reply to one artifact make one version."),
		artifactEdits: z
			.array(
				z.object({
					id: z.string(),
					identifier: z.string(),
					content: z.string(),
					beforeAssistant: z.boolean().optional(),
					branchId: z
						.string()
						.optional()
						.describe("It counts only on a branch that contains this message."),
					at: z.string(),
				})
			)
			.optional()
			.describe("Versions the user made by hand after this reply."),
		web: webOnly,
	})
	.meta({ id: "Message" });

export type ApiMessage = z.output<typeof messageSchema>;

/** A read that may leave the chat unread, for an app that refreshes out of sight. */
export const markReadFlag = z
	.enum(["true", "false"])
	.transform((value) => value === "true")
	.optional()
	.describe(
		"Send `false` to leave the chat unread, as for a refresh the user does not see. Left out, reading marks it read."
	);

export const listMessagesEndpoint = defineEndpoint({
	name: "listMessages",
	method: "GET",
	path: "/api/v3/conversations/{id}/messages",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"A chat's messages, the newest first: the whole tree, or with `leaf` only the branch that ends there. The first page marks the chat read, unless `markRead=false`.",
	params: z.object({ id: z.string() }),
	query: z.object({
		markRead: markReadFlag,
		leaf: z.string().min(1).max(200).optional(),
		...pageQuery(),
		all: z
			.enum(["true", "false"])
			.transform((value) => value === "true")
			.optional()
			.describe(
				"Every message in one answer, for the web interface's own session. Ignored for an app, which reads pages."
			),
	}),
	response: pageOf(messageSchema),
	errors: ["not_found", "invalid_cursor"],
});
