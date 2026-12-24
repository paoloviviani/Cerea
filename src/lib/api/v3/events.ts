/** One stream per user for everything that happens: ids and states, never text. */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

const reply = z.object({
	conversationId: z.string(),
	messageId: z.string(),
	state: openEnum(["running", "waiting", "awaiting_input", "done", "failed"]),
});
const approval = z.object({ id: z.string(), conversationId: z.string() });
const task = z.object({
	id: z.string(),
	conversationId: z.string(),
	state: openEnum(["running", "needs_user", "done", "failed", "cancelled", "interrupted"]),
});

export const eventSchemas = {
	/** The first event of every connection. It replaces whatever the client held. */
	snapshot: z.object({
		replies: z.array(reply).describe("The replies running or waiting."),
		approvals: z.array(approval).describe("Those waiting for an answer."),
		tasks: z.array(task).describe("The background tasks running or needing the user."),
	}),
	reply,
	approval: approval.extend({ state: openEnum(["open", "closed"]) }),
	task,
	schedule_run: z
		.object({
			scheduleId: z.string(),
			status: z.string().describe("How the run went, such as `sent` or `failed`."),
			at: z.string(),
		})
		.describe("Only for a sign-in from the last 7 days, as schedules are."),
	connector: z
		.object({
			connectorId: z.string(),
			change: openEnum(["created", "changed", "deleted"]),
		})
		.describe(
			"A connector of the user's was added, changed, signed in to or out of, switched, or removed. A sign-in that was declined or failed changes nothing and sends nothing. Computers' connectors are not reported."
		),
	computer: z
		.object({ computerId: z.string() })
		.describe(
			"A computer of the user's was added, confirmed, changed or removed, or went online or offline: read `GET /computers` again. At most one every few seconds for one computer."
		),
	conversation: z.object({
		conversationId: z.string(),
		change: openEnum(["created", "renamed", "archived", "unarchived", "deleted"]),
	}),
};

export const getEventsEndpoint = defineEndpoint({
	name: "streamEvents",
	method: "GET",
	path: "/api/v3/events",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Server-sent events: a `snapshot`, then changes. No history: after a reconnect, read the new snapshot; nothing is replayed, so all that follows it is new. After 15 seconds without an event a comment line `: heartbeat` comes; after 45 seconds without a byte, connect again. The server closes the stream from time to time; reconnect. Ignore kinds you do not know.",
	errors: ["rate_limited"],
	events: eventSchemas,
	response: z.string().describe("A `text/event-stream`."),
});
