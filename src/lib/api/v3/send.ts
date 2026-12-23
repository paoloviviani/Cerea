/** Sending a message, stopping a reply and ending its wait (ADR 0169, section 7). */
import { z } from "zod";
import { deviceLocationSchema } from "#lib/utils/location.ts";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";
import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "./uploads.ts";

const conversationParams = z.object({ id: z.string() });
const replyParams = z.object({ id: z.string(), messageId: z.string() });

const fileRef = z.object({ fileId: z.string(), versionId: z.string() }).meta({ id: "SendFile" });

export const sendBodySchema = z
	.object({
		mode: z
			.enum(["send", "edit", "retry"])
			.describe(
				"`send` a new message, `edit` one of the user's messages, or ask a reply again (`retry`)."
			),
		replyId: z.string().describe("A version 4 UUID you choose for the reply."),
		messageId: z
			.string()
			.optional()
			.describe("A version 4 UUID you choose for the user message. Not for `retry`."),
		parentId: z
			.string()
			.nullable()
			.optional()
			.describe("For `send`: the message this one answers. Absent only in an empty chat."),
		targetId: z
			.string()
			.optional()
			.describe("For `edit`: the user message. For `retry`: the reply."),
		text: z.string().optional(),
		// The web interface may name more (checked where the caller is known): apps are told 50.
		uploads: z
			.array(z.string())
			.max(MAX_WEB_FILES)
			.meta({ maxItems: MAX_OPEN_UPLOADS })
			.optional()
			.describe("Ids from `/uploads`."),
		files: z
			.array(fileRef)
			.max(MAX_WEB_FILES)
			.meta({ maxItems: MAX_OPEN_UPLOADS })
			.optional()
			.describe("Files this chat already has."),
		dictated: z.boolean().optional().describe("Some of the text was spoken."),
		timezone: z.string().max(100).optional(),
		location: deviceLocationSchema.describe("Used only where the user's setting is the device."),
		abilities: z
			.array(openEnum(["python"]))
			.max(20)
			.optional()
			.describe("What your app can run itself. Absent: nothing."),
	})
	.meta({ id: "SendMessage" });

export type SendBody = z.output<typeof sendBodySchema>;

export const sendMessageEndpoint = defineEndpoint({
	name: "sendMessage",
	method: "POST",
	path: "/api/v3/conversations/{id}/messages",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	status: 202,
	summary:
		"Send a message. The reply then runs on the server: follow it with its events. Safe to repeat with the same ids and content: a changed time zone, location or abilities is the same send. `message_not_found`: a message the send names is not in the chat, so read it again. `model_gone`: the chat's model is no longer there, so change it. `gone`: the reply was deleted.",
	errors: [
		"not_found",
		"message_not_found",
		"reply_running",
		"send_mismatch",
		"id_in_use",
		"conflict",
		"limit_reached",
		"rate_limited",
		"gone",
		"model_gone",
		"file_withheld",
		"file_too_large",
		"unsupported_file_type",
		"unavailable",
	],
	params: conversationParams,
	body: sendBodySchema,
	response: z
		.object({
			messageId: z.string().describe("The user message the reply answers."),
			replyId: z.string(),
			eventNumber: z.number().int().describe("Follow the reply's events with `after` set to this."),
		})
		.meta({ id: "SentMessage" }),
});

export const stopReplyEndpoint = defineEndpoint({
	name: "stopReply",
	method: "POST",
	path: "/api/v3/conversations/{id}/messages/{messageId}/stop",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "Stop one reply. A reply that has ended is left as it is.",
	errors: ["not_found"],
	params: replyParams,
	body: z
		.object({
			lastEvent: z
				.number()
				.int()
				.min(0)
				.optional()
				.describe("The number of the last event the user saw: the text is cut there."),
		})
		.meta({ id: "StopReply" }),
	response: z.object({}),
});

export const wakeReplyEndpoint = defineEndpoint({
	name: "wakeReply",
	method: "POST",
	path: "/api/v3/conversations/{id}/messages/{messageId}/wake",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "Stop waiting: a reply that waits on a timer goes on now.",
	errors: ["not_found", "no_longer_waiting"],
	params: replyParams,
	response: z.object({}),
});
