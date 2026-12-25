/** Messages sent while a reply runs, which wait for it to end (ADR 0172). */
import { z } from "zod";
import { deviceLocationSchema } from "#lib/utils/location.ts";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";
import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "./uploads.ts";

const path = "/api/v3/conversations/{id}/waiting-messages";
const conversationParams = z.object({ id: z.string() });

const fileRef = z.object({ fileId: z.string(), versionId: z.string() }).meta({ id: "SendFile" });

const attachment = z
	.object({ id: z.string(), name: z.string(), type: z.string(), size: z.number().int() })
	.meta({ id: "WaitingUpload" });

const content = {
	id: z.string().describe("The id you chose for it."),
	waitsFor: z.string().describe("The reply it goes after."),
	text: z.string().optional(),
	uploads: z.array(attachment).describe("Its uploads, read with `/uploads/{id}/content`."),
	files: z.array(fileRef),
	dictated: z.boolean().optional(),
	createdAt: z.string(),
};

export const waitingMessageSchema = z
	.object({
		...content,
		state: openEnum(
			["waiting", "sending", "held", "sent"],
			"`held`: the reply was stopped or failed, or the send was refused, so it is not sent by itself: withdraw it and give it back to the user. `sent` is only answered to a repeated `POST`."
		),
		sentMessageId: z
			.string()
			.optional()
			.describe("While `sending`: the id its user message will have."),
		replyId: z.string().optional().describe("While `sending`: the id of the reply to it."),
		refusal: z
			.object({ code: z.string(), detail: z.string().optional() })
			.optional()
			.describe("While `held` after a refused send: the problem it was refused with."),
	})
	.meta({ id: "WaitingMessage" });

export const listWaitingMessagesEndpoint = defineEndpoint({
	name: "listWaitingMessages",
	method: "GET",
	path,
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary: "The messages waiting in a chat, oldest first.",
	errors: ["not_found"],
	params: conversationParams,
	response: z.object({ items: z.array(waitingMessageSchema) }),
});

export const addWaitingMessageBodySchema = z
	.object({
		messageId: z.string().describe("A version 4 UUID you choose."),
		waitsFor: z.string().describe("The running reply."),
		text: z.string().optional(),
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
	.meta({ id: "AddWaitingMessage" });

export const addWaitingMessageEndpoint = defineEndpoint({
	name: "addWaitingMessage",
	method: "POST",
	path,
	area: "conversations",
	access: "user",
	recentSignIn: false,
	status: 201,
	summary:
		"Send a message while a reply runs: it waits and is sent when that reply ends, at once when it already has. A reply working with tools ends after its current round of calls for it. Consecutive messages go as one, a blank line between. Safe to repeat with the same id and content. `limit_reached`: too many wait already.",
	errors: [
		"not_found",
		"message_not_found",
		"send_mismatch",
		"conflict",
		"limit_reached",
		"gone",
		"file_too_large",
		"unsupported_file_type",
		"unavailable",
	],
	params: conversationParams,
	body: addWaitingMessageBodySchema,
	response: waitingMessageSchema,
});

export const withdrawWaitingMessageEndpoint = defineEndpoint({
	name: "withdrawWaitingMessage",
	method: "DELETE",
	path: "/api/v3/conversations/{id}/waiting-messages/{messageId}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Take a waiting message back, to edit or drop it. Answers what it held to one caller: once, or with `take` again to that `take`. `conflict`: it is already being sent. `not_found`: nothing waits under this id for you, and in a chat of yours a version 4 UUID can then no longer be added (`POST` answers `gone`), so a `DELETE` that overtakes its `POST` still cancels it.",
	errors: ["not_found", "conflict"],
	params: z.object({ id: z.string(), messageId: z.string() }),
	query: z.object({
		take: z
			.uuidv4()
			.optional()
			.describe(
				"A version 4 UUID you choose for this withdrawal. Repeat a `DELETE` that got no answer with the same one: for 10 minutes it is answered the same content."
			),
	}),
	response: z.object(content).meta({ id: "WithdrawnMessage" }),
});
