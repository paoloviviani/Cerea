/** Conversations: list, create, read, change, delete. Messages are not sent here. */
import { z } from "zod";
import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";
import { defineEndpoint } from "./define.ts";
import { markReadFlag, messageSchema } from "./messages.ts";
import { webOnly } from "./replyEvents.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const conversationParams = z.object({ id: z.string() });
const messageParams = z.object({ id: z.string(), messageId: z.string() });

const queryFlag = z
	.enum(["true", "false"])
	.transform((value) => value === "true")
	.optional();

const snippet = z.object({
	text: z.string(),
	spans: z
		.array(z.object({ start: z.number().int(), end: z.number().int() }))
		.describe("The matched ranges of `text`, as UTF-16 offsets with `end` excluded."),
	from: openEnum(["user", "assistant"]),
	messageId: z.string(),
});

const conversationSummary = z
	.object({
		id: z.string(),
		title: z.string(),
		titleByUser: z.boolean().describe("The user typed the title: it is not generated again."),
		model: z.string(),
		projectId: z.string().nullable(),
		unread: z.boolean().describe("A scheduled run answered and the user has not opened it since."),
		archivedAt: z.string().nullable(),
		updatedAt: z.string(),
		lastActivityAt: z.string(),
		snippet: snippet.optional().describe("Only for a match in the message text."),
	})
	.meta({ id: "ConversationSummary" });

const replyState = z
	.object({
		messageId: z.string(),
		status: openEnum(["running", "waiting", "awaiting_input", "done", "failed"]),
		until: z.string().optional().describe("While `waiting`: when it goes on."),
		reason: z.string().optional(),
		error: z.string().optional(),
		serverNow: z
			.string()
			.describe("The server's clock as this was read: count `until` down from it."),
	})
	.meta({ id: "ReplyState" });

export const conversationSchema = z
	.object({
		id: z.string(),
		title: z.string(),
		titleByUser: z.boolean(),
		model: z.string().describe("A model id, or a custom model's `custom:` id."),
		projectId: z.string().nullable(),
		projectName: z
			.string()
			.nullable()
			.describe("Null when there is no project or the user can no longer read it."),
		knowledgeBases: z.array(z.object({ id: z.string(), name: z.string() })),
		webSearch: z.boolean().nullable().describe("Null when the user's setting applies."),
		toolApproval: openEnum(["always-allow", "manual"])
			.optional()
			.describe("This conversation's own choice; absent when the user's setting applies."),
		reasoningEffort: openEnum(REASONING_EFFORTS as readonly [string, ...string[]])
			.optional()
			.describe("Absent when the user's setting applies."),
		unread: z.boolean(),
		archivedAt: z.string().nullable(),
		leftProject: z
			.boolean()
			.optional()
			.describe(
				"Only in the answer to a change with `archived: true`: the conversation was in a project and has been taken out of it."
			),
		createdAt: z.string(),
		updatedAt: z.string(),
		lastActivityAt: z.string(),
		reply: replyState.optional().describe("The last reply's state, when it has one."),
		systemPrompt: z
			.string()
			.optional()
			.describe(
				"The model's default instructions, as they were when the chat was started. Absent when it has none."
			),
		rootMessageId: z
			.string()
			.optional()
			.describe("The first message of the tree. Absent on a chat from before branches."),
		projectDefaults: z
			.object({ defaultWebSearch: z.boolean().optional() })
			.optional()
			.describe("What the chat's project sets where the chat has no choice of its own."),
		plan: z
			.object({
				goal: z.string(),
				steps: z.array(
					z.object({
						step: z.string(),
						status: openEnum(["pending", "in_progress", "completed", "skipped"]),
						label: z.string().optional(),
						priority: z.string().optional(),
					})
				),
				version: z.number().int(),
				updatedAt: z.string(),
			})
			.optional()
			.describe("The model's current plan."),
		archivedSubAgents: z
			.array(z.string())
			.optional()
			.describe("Helpers the user archived, by the `uuid` of their `subAgent` update."),
		deletedSubAgents: z
			.array(z.string())
			.optional()
			.describe("Helpers the user deleted, by the same `uuid`."),
		web: webOnly,
	})
	.meta({ id: "Conversation" });

const createdConversationSchema = conversationSchema
	.extend({
		messages: z
			.array(messageSchema)
			.optional()
			.describe(
				"The messages it starts with, so that the first can be sent without reading them. Left out when a repeat answers an earlier conversation."
			),
		replaced: z
			.array(z.string())
			.optional()
			.describe(
				"Conversations deleted to make this one: first sends of the last day that failed without a word of reply. Drop them from a list you hold."
			),
	})
	.meta({ id: "CreatedConversation" });

export const listConversationsEndpoint = defineEndpoint({
	name: "listConversations",
	method: "GET",
	path: "/api/v3/conversations",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "The user's conversations, newest activity first, or the ones matching a search.",
	errors: ["invalid_cursor", "not_found"],
	query: z.object({
		...pageQuery(),
		archived: queryFlag.describe("Only archived conversations, newest archived first."),
		projectId: z.string().optional().describe("Only the user's conversations in this project."),
		q: z
			.string()
			.max(200)
			.optional()
			.describe(
				'Search. Titles match as typed; message text matches whole words, `"a phrase"` and `-word`.'
			),
		content: queryFlag.describe(
			"Also search the message text (the default). Send `false` while the user is typing."
		),
	}),
	response: pageOf(conversationSummary),
});

export const createConversationEndpoint = defineEndpoint({
	name: "createConversation",
	method: "POST",
	path: "/api/v3/conversations",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	status: 201,
	summary:
		"Start an empty conversation. A repeat with the same `idempotencyKey` answers the first one.",
	errors: ["forbidden", "not_found", "limit_reached"],
	body: z.object({
		model: z.string().describe("A model id, or a custom model's `custom:` id."),
		projectId: z.string().optional(),
		knowledgeBaseIds: z.array(z.string()).max(20).optional(),
		toolApproval: z.enum(["always-allow", "manual"]).optional(),
		idempotencyKey: z
			.string()
			.min(8)
			.max(128)
			.optional()
			.describe("A random value of the client's, new for each conversation it means to start."),
	}),
	response: createdConversationSchema,
});

export const getConversationEndpoint = defineEndpoint({
	name: "getConversation",
	method: "GET",
	path: "/api/v3/conversations/{id}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"One conversation's settings and state, without its messages. Marks it read, unless `markRead=false`; the answer's `unread` is from before that.",
	errors: ["not_found"],
	params: conversationParams,
	query: z.object({ markRead: markReadFlag }),
	response: conversationSchema,
});

export const updateConversationEndpoint = defineEndpoint({
	name: "updateConversation",
	method: "PATCH",
	path: "/api/v3/conversations/{id}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Change the fields sent and no others. Archiving a conversation takes it out of its project.",
	errors: ["forbidden", "not_found"],
	params: conversationParams,
	body: z.object({
		title: z.string().trim().min(1).max(100).optional(),
		model: z.string().optional(),
		projectId: z
			.string()
			.nullable()
			.optional()
			.describe(
				"Move it into this project; null takes it out. Only the conversation's author can: to anyone else, the project's owner included, it is not found."
			),
		archived: z.boolean().optional(),
		knowledgeBaseIds: z
			.array(z.string())
			.max(20)
			.optional()
			.describe("Replaces the attached list."),
		webSearch: z.boolean().optional(),
		toolApproval: z.enum(["always-allow", "manual"]).optional(),
		reasoningEffort: z
			.enum(REASONING_EFFORTS as readonly [string, ...string[]])
			.nullable()
			.optional()
			.describe("Null goes back to the user's setting."),
	}),
	response: conversationSchema,
});

export const deleteConversationEndpoint = defineEndpoint({
	name: "deleteConversation",
	method: "DELETE",
	path: "/api/v3/conversations/{id}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	status: 204,
	summary: "Delete a conversation and everything in it.",
	errors: ["not_found"],
	params: conversationParams,
	response: z.undefined(),
});

export const deleteAllConversationsEndpoint = defineEndpoint({
	name: "deleteAllConversations",
	method: "DELETE",
	path: "/api/v3/conversations",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "Delete every conversation of the user's, archived and project ones included.",
	errors: [],
	query: z.object({
		confirm: z
			.enum(["delete-all"])
			.describe("Must be `delete-all`. Ask the user before sending it."),
	}),
	response: z.object({ deleted: z.number().int() }),
});

export const regenerateTitleEndpoint = defineEndpoint({
	name: "regenerateConversationTitle",
	method: "POST",
	path: "/api/v3/conversations/{id}/title",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "Write the title again. A title the user typed is kept (`conflict`).",
	errors: ["not_found", "conflict", "unavailable"],
	params: conversationParams,
	response: z.object({ title: z.string() }),
});

export const deleteMessageEndpoint = defineEndpoint({
	name: "deleteMessage",
	method: "DELETE",
	path: "/api/v3/conversations/{id}/messages/{messageId}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	status: 204,
	summary: "Delete a message and everything that follows it.",
	errors: ["not_found"],
	params: messageParams,
	response: z.undefined(),
});

export const messageCostEndpoint = defineEndpoint({
	name: "getMessageCost",
	method: "GET",
	path: "/api/v3/conversations/{id}/messages/{messageId}/cost",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "What an answer cost.",
	errors: ["not_found"],
	params: messageParams,
	response: z.object({
		available: z.boolean().describe("False when there is no cost to show."),
		cost: z
			.string()
			.nullable()
			.describe("A decimal number, as text so no digit is lost. Null while it is not known yet."),
		currency: z.string().nullable(),
	}),
});
