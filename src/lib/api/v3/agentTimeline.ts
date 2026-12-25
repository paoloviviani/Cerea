/**
 * An agent session's transcript and its stream (`/api/v3/agents`). The messages, parts, updates and
 * part events are those of a chat's reply (`messages.ts`, `replyEvents.ts`), so an app draws both
 * with one renderer. What differs: a message is one of the engine's, a session's messages are a
 * list and not a tree, and an approval is named by id, not carried.
 */
import { z } from "zod";
import { codeId, computerId, COMPUTER_CALL_ERRORS } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { messageSchema } from "./messages.ts";
import { streamEvents, UPDATE_KINDS, updateSchema, webOnly } from "./replyEvents.ts";
import { openEnum } from "./schema.ts";

const agentId = codeId
	.max(200)
	.describe("The session, from `GET /agents`, or a sub-agent's from `GET /agents/subagents`.");

const common = { area: "agents", access: "user", recentSignIn: true } as const;

/** A page of the transcript, and of the snapshot a stream starts with. */
export const AGENT_PAGE = 40;

// -- shapes -------------------------------------------------------------------------------------

/** An approval or a question, as the transcript names it: what it asks is not here. */
export const agentApprovalRefSchema = z
	.object({
		id: z.string().describe("Its id in `GET /agents/approvals`."),
		state: openEnum(
			["checking", "open", "closed"],
			"`checking`: the reviewer is looking at it, nothing to answer yet. `open`: show it and answer it."
		),
		agentId: z
			.string()
			.optional()
			.describe("The session that asks: a sub-agent's id when it is not this one."),
		action: openEnum(["accept", "decline"], "Of a closed one, when known.").optional(),
		note: z.string().optional().describe("What the reviewer said about it."),
	})
	.meta({ id: "AgentApprovalRef" });

export type AgentApprovalRef = z.output<typeof agentApprovalRefSchema>;

export const AGENT_UPDATE_KINDS = [...UPDATE_KINDS, "approval"] as const;

export const agentUpdateSchema = updateSchema
	.extend({
		type: openEnum(
			AGENT_UPDATE_KINDS,
			"What happened. The field of this name holds the rest: skip a kind you do not know."
		),
		approval: agentApprovalRefSchema.optional(),
	})
	.meta({ id: "AgentUpdate" });

export type AgentUpdate = z.output<typeof agentUpdateSchema>;

export const agentMessageSchema = messageSchema
	.pick({ id: true, role: true, createdAt: true, parts: true, files: true, children: true })
	.extend({
		updates: z.array(agentUpdateSchema),
		messageId: z
			.string()
			.optional()
			.describe(
				"Of a user message: the `messageId` it was sent with (`POST /agents/messages`), to find a send that got no answer."
			),
		command: z
			.object({ name: z.string(), arguments: z.string() })
			.optional()
			.describe("Of a slash command: show `/name arguments`, and its parts folded away."),
		sentBy: z
			.object({
				agentId: z.string(),
				title: z.string().describe("Its title at that moment."),
				computerId: z.string().optional().describe("Set when it is on another computer."),
				computer: z.string().optional(),
			})
			.optional()
			.describe("Of a message another session wrote, not the user."),
	})
	.meta({ id: "AgentMessage" });

export type AgentMessage = z.output<typeof agentMessageSchema>;

export const agentSubagentSchema = z
	.object({
		id: z.string().describe("A session: its transcript is `GET /agents/messages`."),
		title: z.string().optional(),
		status: openEnum(["running", "completed", "failed", "canceled"]),
		createdAt: z.string(),
		updatedAt: z.string(),
		toolCallId: z
			.string()
			.optional()
			.describe(
				"The `uuid` of the parent's `tool` update that started it: where to show it. Absent when no call did."
			),
		engineId: z.string(),
	})
	.meta({ id: "AgentSubagent" });

export type AgentSubagent = z.output<typeof agentSubagentSchema>;

// -- the stream ---------------------------------------------------------------------------------

const ofMessage = { messageId: z.string().describe("The `id` of the message.") };

const agentUpdateEvent = agentUpdateSchema.extend({
	messageId: z
		.string()
		.optional()
		.describe(
			"The message it belongs to. Absent on an `approval` that belongs to none yet: show it after the last message."
		),
});

export const agentStreamEvents = {
	reset: z
		.object({})
		.describe("Drop every message, approval and queued message: what follows replaces them."),
	message: z
		.object({ message: agentMessageSchema })
		.describe("This message as it now is: replace the one with the same id, else add it last."),
	partReset: streamEvents.partReset.extend(ofMessage),
	partStart: streamEvents.partStart.extend(ofMessage),
	partDelta: streamEvents.partDelta.extend(ofMessage),
	partEdit: streamEvents.partEdit.extend(ofMessage),
	partEnd: streamEvents.partEnd.extend(ofMessage),
	tool: agentUpdateEvent,
	plan: agentUpdateEvent,
	backgroundTask: agentUpdateEvent,
	compaction: agentUpdateEvent,
	turnState: agentUpdateEvent,
	approval: agentUpdateEvent,
	usage: z
		.object({
			used: z.number().optional().describe("Tokens in the context window."),
			max: z.number().optional().describe("The window's size."),
			input: z.number().optional(),
			output: z.number().optional(),
			cacheRead: z.number().optional(),
			reasoning: z.number().optional(),
		})
		.describe("The engine's counters: replace what you hold."),
	queued: z
		.object({
			queued: z.array(
				z.object({
					messageId: z.string().describe("The `messageId` it was sent with."),
					text: z.string(),
					files: z.number().int().optional().describe("How many files it has."),
				})
			),
		})
		.describe("The messages waiting for the running turn, all of them; empty: none."),
	state: z
		.object({
			state: openEnum(["running", "waiting", "awaiting_input", "done", "failed"]),
			serverNow: z.number().describe("The server's clock, epoch milliseconds."),
			reason: z.string().optional().describe("Why it failed or stopped."),
			retry: z
				.object({
					attempt: z.number(),
					message: z.string(),
					next: z.number().optional().describe("Epoch milliseconds of the next try."),
				})
				.optional()
				.describe("The model's provider is refusing and the engine will try again."),
		})
		.describe("The turn's state."),
	subagent: z
		.object({ agentId: z.string() })
		.describe(
			"A sub-agent did something: read it or `GET /agents/subagents` again if it is on screen, not more than once every few seconds."
		),
	background: z
		.object({
			running: z.number().int().describe("Commands the session waits for."),
			persistent: z.number().int().describe("Commands left running on purpose."),
		})
		.describe("The session's background command counts changed; both 0 when none is left."),
	ready: z
		.object({
			hasMore: z
				.boolean()
				.optional()
				.describe(
					"After a `reset`: whether there are older messages (`GET /agents/messages?before`). Absent on a resume: keep what you had."
				),
			before: z.string().optional().describe("The `before` for them."),
			web: webOnly,
		})
		.describe("What you hold is now whole. Show it."),
	caughtUp: streamEvents.caughtUp.describe(
		"Once per connection, after the first `ready`: what had happened when you connected has all been sent. What follows is new."
	),
	reauth_required: z
		.object({ code: z.literal("reauth_required") })
		.describe("The sign-in is too old now: the stream closes. Sign in again."),
};

export type AgentStreamEvent = {
	[K in keyof typeof agentStreamEvents]: {
		event: K;
		data: z.input<(typeof agentStreamEvents)[K]>;
	};
}[keyof typeof agentStreamEvents];

// -- endpoints ----------------------------------------------------------------------------------

export const agentEventsEndpoint = defineEndpoint({
	...common,
	name: "streamAgentEvents",
	method: "GET",
	path: "/api/v3/agents/events",
	summary:
		"Follow a session as server-sent events. On connect again send `Last-Event-ID`: the last `id` you got, as it is; most events have none. It answers what you missed, or `reset` and the newest messages. Events before `ready` rebuild what you hold; show it then. While there is nothing to send, a comment line `: heartbeat` comes every 2 seconds or sooner; after 15 seconds without a byte, connect again. A connection closes after 30 minutes, and when the computer connects again. Data may carry a `pad` field: ignore it.",
	query: z.object({
		computerId,
		agentId,
		background: z
			.enum(["true", "false"])
			.optional()
			.describe(
				"For the web's signed-in session, ignored from others: a stream nobody reads on screen. It counts apart, so that it never refuses one that is."
			),
	}),
	response: z.undefined(),
	errors: [...COMPUTER_CALL_ERRORS, "rate_limited"],
	events: agentStreamEvents,
});

export const listAgentMessagesEndpoint = defineEndpoint({
	...common,
	name: "listAgentMessages",
	method: "GET",
	path: "/api/v3/agents/messages",
	summary:
		"A page of a session's transcript, oldest first: the newest messages, or with `before` those older than it. The same objects the stream sends; follow the stream to keep them current. A computer whose galopin is too old to page answers the newest page whole, and `before` with `not_supported_by_computer`.",
	query: z.object({
		computerId,
		agentId,
		before: z.string().min(1).max(200).optional().describe("`before` of the page after it."),
		limit: z.coerce.number().int().min(1).max(100).default(AGENT_PAGE),
	}),
	response: z.object({
		items: z.array(agentMessageSchema),
		hasMore: z.boolean().describe("Whether there are older messages."),
		before: z.string().optional().describe("Set when there are: the `before` for them."),
		web: webOnly,
	}),
	errors: COMPUTER_CALL_ERRORS,
});

export const agentToolUpdatesEndpoint = defineEndpoint({
	...common,
	name: "getAgentToolUpdates",
	method: "GET",
	path: "/api/v3/agents/tool-updates",
	summary:
		"One tool call, or one background task, of a message with nothing cut, for an update marked `truncated`: its `tool` or `backgroundTask` updates, as the computer has them now. It looks in the newest messages and a bounded way back; for an older message pass `before`, else it answers `not_found`.",
	query: z.object({
		computerId,
		agentId,
		messageId: z.string().min(1).max(200).describe("The `id` of the message that holds it."),
		id: z.string().min(1).max(500).describe("The update's `id`."),
		before: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe("The `before` that gave the page holding the message, for an older one."),
	}),
	response: z.object({ updates: z.array(agentUpdateSchema) }),
	errors: COMPUTER_CALL_ERRORS,
});

export const listAgentSubagentsEndpoint = defineEndpoint({
	...common,
	name: "listAgentSubagents",
	method: "GET",
	path: "/api/v3/agents/subagents",
	summary:
		"The sub-agents a session has started. Ask again when the stream says `subagent` or a turn ends. An engine without sub-agents, or a galopin too old to list them, answers `not_supported_by_computer`: show none.",
	query: z.object({ computerId, agentId }),
	response: z.object({ items: z.array(agentSubagentSchema) }),
	errors: COMPUTER_CALL_ERRORS,
});

export const agentAttachmentContentEndpoint = defineEndpoint({
	...common,
	name: "getAgentAttachmentContent",
	method: "GET",
	path: "/api/v3/agents/attachments/content",
	summary: "A file the user sent with a message: the `fileId` of the message's `files`.",
	query: z.object({
		computerId,
		agentId,
		fileId: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	response: z.undefined(),
	raw: {
		description: "Served as an attachment. A file a privacy rule withheld answers `forbidden`.",
		requestHeaders: { Range: { description: "One `bytes=` range." } },
		responseType: "application/octet-stream",
		alsoStatuses: { "206": "The range asked for." },
	},
	errors: ["not_found", "computer_not_confirmed", "forbidden", "range_not_satisfiable"],
});

export const agentImageEndpoint = defineEndpoint({
	...common,
	name: "getAgentImage",
	method: "GET",
	path: "/api/v3/agents/images",
	summary:
		"A picture a tool made: the `url` of an image in a tool's result is this address. Asked from the computer each time; keep it by its `sha256`.",
	query: z.object({
		computerId,
		agentId,
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	response: z.undefined(),
	raw: {
		description: "PNG, JPEG, GIF or WebP, as its bytes say.",
		responseType: "image/png",
	},
	errors: [...COMPUTER_CALL_ERRORS, "unsupported_file_type"],
});

export const agentTimelineEndpoints: readonly Endpoint[] = [
	agentEventsEndpoint,
	listAgentMessagesEndpoint,
	listAgentSubagentsEndpoint,
	agentToolUpdatesEndpoint,
	agentAttachmentContentEndpoint,
	agentImageEndpoint,
];
