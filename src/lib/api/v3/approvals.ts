/** What waits for the user's answer: tool approvals, browser approvals, questions and forms. */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const answerValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

const field = z
	.object({
		name: z.string(),
		kind: openEnum(["string", "number", "boolean", "select"]),
		title: z.string().optional(),
		description: z.string().optional(),
		required: z.boolean(),
		minLength: z.number().int().optional(),
		maxLength: z.number().int().optional(),
		format: z.string().optional().describe("For `string`: `email`, `uri`, `date` or `date-time`."),
		integer: z.boolean().optional(),
		minimum: z.number().optional(),
		maximum: z.number().optional(),
		multiple: z.boolean().optional(),
		options: z
			.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() }))
			.optional(),
		otherLabel: z
			.string()
			.optional()
			.describe(
				"Set when the user may type their own value instead of picking: the choice's name."
			),
		minItems: z.number().int().optional(),
		maxItems: z.number().int().optional(),
		default: answerValue.optional(),
	})
	.meta({ id: "ApprovalField" });

/** What one ask says and offers, for chats and agents alike: one card, one renderer. */
export const approvalCardShape = {
	title: z
		.string()
		.describe("The heading of what is asked: for a `question`, the question or the first of them."),
	askedBy: z
		.string()
		.optional()
		.describe("Set when a helper asks, not the assistant: show it with the title."),
	server: z.string().optional().describe("The connector that asks."),
	message: z
		.string()
		.optional()
		.describe(
			"What is said besides `title` and the fields: a connector's request in full, or the line above several questions. Absent when it would only repeat them."
		),
	notes: z
		.array(z.string())
		.describe("Warnings and remarks: show all of them before the user answers."),
	facts: z
		.array(z.object({ label: z.string(), value: z.string() }))
		.describe("Show all of them before the user answers."),
	tool: z.string().optional(),
	argumentsText: z
		.string()
		.optional()
		.describe("The exact arguments of the call. The user must be able to read all of it."),
	risks: z.array(z.object({ id: z.string(), label: z.string() })),
	url: z.string().optional().describe("For `link`: the address to open."),
	picture: z
		.object({ mime: z.string(), base64: z.string() })
		.optional()
		.describe("For `browser`: the element the action is on."),
	fields: z.array(field).describe("What to fill in, for `question` and `form`."),
	actions: z
		.array(
			z.object({
				label: z.string(),
				action: openEnum(["accept", "decline", "cancel"]),
				content: z
					.record(z.string(), answerValue)
					.optional()
					.describe(
						"Send as `content`. For a form's accept, send the filled fields there instead."
					),
				help: z.string().optional(),
			})
		)
		.describe("The buttons to offer."),
};

export const approvalSchema = z
	.object({
		id: z.string(),
		conversationId: z.string(),
		conversationTitle: z.string(),
		messageId: z.string().optional(),
		kind: openEnum(["tool", "browser", "question", "form", "link"]),
		createdAt: z.string(),
		expiresAt: z.string().nullable(),
		...approvalCardShape,
	})
	.meta({ id: "Approval" });

export const listApprovalsEndpoint = defineEndpoint({
	name: "listApprovals",
	method: "GET",
	path: "/api/v3/approvals",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Everything waiting for the user's answer in their conversations, newest first. Texts are in the user's language.",
	errors: ["invalid_cursor"],
	query: z.object({ ...pageQuery() }),
	response: pageOf(approvalSchema),
});

export const answerApprovalEndpoint = defineEndpoint({
	name: "answerApproval",
	method: "POST",
	path: "/api/v3/conversations/{id}/approvals/{approvalId}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Answer once. A second answer, from this device or another, is `already_answered`; one that came too late is `no_longer_waiting`.",
	errors: ["not_found", "already_answered", "no_longer_waiting"],
	params: z.object({ id: z.string(), approvalId: z.string() }),
	body: z.object({
		action: z.enum(["accept", "decline", "cancel"]),
		content: z.record(z.string(), answerValue).optional(),
	}),
	response: z.object({ messageId: z.string().optional().describe("The reply that goes on.") }),
});
