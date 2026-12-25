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

const waiting = z.object({
	conversationId: z.string(),
	messages: z
		.array(z.object({ id: z.string(), state: openEnum(["waiting", "sending", "held"]) }))
		.describe("Those waiting in the chat now, oldest first: empty once none is."),
});

const agent = z.object({
	computerId: z.string(),
	agentId: z
		.string()
		.describe(
			"The top session. Its sub-agents' work and asks, and open questions, count towards it, which they do not in `state` of `GET /agents` (see `treeState` there)."
		),
	state: openEnum(
		["running", "waiting_approval", "error", "idle", "gone"],
		"`waiting_approval`: it or a sub-agent asks for an approval or an answer. `error`: its last turn failed, until it starts again. `idle`: nothing is going on. `gone`: the session was deleted, or its computer is no longer connected."
	),
});
const agentApproval = z.object({
	id: z.string().describe("As in `GET /agents/approvals`: unique only within its session."),
	computerId: z.string(),
	agentId: z.string().describe("The session that asks, a sub-agent's included."),
});

export const eventSchemas = {
	/** The first event of every connection. It replaces whatever the client held. */
	snapshot: z.object({
		replies: z.array(reply).describe("The replies running or waiting."),
		approvals: z.array(approval).describe("Those waiting for an answer."),
		waiting: z.array(waiting).optional().describe("The chats with messages waiting to be sent."),
		tasks: z.array(task).describe("The background tasks running or needing the user."),
		agents: z
			.array(agent)
			.optional()
			.describe(
				"The agent sessions that are not idle, on the computers connected now. Only for a sign-in from the last 7 days."
			),
		agentApprovals: z
			.array(agentApproval)
			.optional()
			.describe("What agent sessions wait to be answered. As `agents`."),
	}),
	reply,
	approval: approval.extend({ state: openEnum(["open", "closed"]) }),
	waiting_messages: waiting.describe(
		"A chat's waiting messages changed: read `GET /conversations/{id}/waiting-messages`."
	),
	task,
	agent: agent.describe(
		"An agent session changed: it replaces what you held for this `computerId` and `agentId`. It comes when the state changes, and also with the state it already had (`idle` included) when the session or one of its sub-agents was created or renamed, or when a session was deleted: read the lists again for what else changed, and notify only when the state differs from what you held. `gone` may name a session you did not hold. Only for a sign-in from the last 7 days, as agents are. A computer is heard from when it is connected; after it connects, its sessions arrive as these. When its connection drops and returns, sessions leave as `gone` and come back: that is not new work."
	),
	agent_approval: agentApproval
		.extend({ state: openEnum(["open", "closed"]) })
		.describe(
			"An agent session asks, or no longer does: read `GET /agents/approvals`. When a computer's connection drops and returns, its asks are closed and then open again: know an ask by `computerId`, `agentId` and `id` together, and do not notify twice for one. An ask an automatic reviewer is deciding is not reported. Only for a sign-in from the last 7 days."
		),
	reauth_required: z
		.object({ code: z.literal("reauth_required") })
		.describe(
			"The sign-in is older than 7 days now: no more agent or schedule events come on this stream, which stays open. Sign in again for them."
		),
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
		change: openEnum(["created", "renamed", "moved", "archived", "unarchived", "deleted"]),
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
