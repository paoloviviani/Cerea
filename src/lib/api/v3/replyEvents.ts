/**
 * What happens in a reply (ADR 0169, section 7): one schema per kind of update, under the names
 * the stored messages use, and the parts its text comes in. The same shapes are listed on a message
 * and sent on its stream. Only the fields named here are published.
 */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

// Nothing here that may gain a kind is a union: a generated client fails to decode a whole answer
// when it meets a member it does not know. One object each, with an open `type` and optional fields.

// ---- parts ----

const edit = z.object({ old: z.string(), new: z.string() });

const partKind = openEnum(
	["text", "reasoning", "artifact"],
	"Show a kind you do not know by its text, or leave it out."
);

const separate = z
	.boolean()
	.optional()
	.describe("Of reasoning: the model sent it beside its text, not inside it.");

const artifactFields = {
	identifier: z.string().optional().describe("Of an artifact: what this block writes to."),
	operation: openEnum(
		["create", "update"],
		"Of an artifact. A create of a known identifier rewrites it."
	).optional(),
	artifactType: z.string().optional(),
	title: z.string().optional(),
	language: z.string().optional(),
};

export const partSchema = z
	.object({
		type: partKind,
		id: z.string().describe("Unique within the message."),
		text: z.string(),
		complete: z
			.boolean()
			.describe("False while more may come, and after a reply was stopped or failed in it."),
		...artifactFields,
		edits: z
			.array(edit)
			.optional()
			.describe(
				"For an artifact update, the replacements to make: while the block is still arriving, those completed so far."
			),
		deleted: z.boolean().optional().describe("The user deleted this version: no content."),
		whole: z
			.string()
			.optional()
			.describe(
				"For an artifact update of a deleted version: the whole text after it, since `edits` have nothing to be made in. Only in the list of messages."
			),
		separate,
	})
	.meta({ id: "Part" });

const partHeader = z
	.object({ type: partKind, id: z.string(), separate, ...artifactFields })
	.meta({ id: "PartStart" });

export type Part = z.output<typeof partSchema>;

// ---- updates ----

const toolCall = z.object({
	name: z.string(),
	parameters: z.record(z.string(), z.unknown()),
});

const fileRef = {
	name: z.string(),
	fileId: z.string().optional().describe("Absent when the file is no longer kept."),
	versionId: z.string().optional(),
};

const withheld = z
	.object({ rule: z.string(), pipeline: z.string().optional() })
	.optional()
	.describe("A privacy rule withheld the file: it is listed, and no tool may read it.");

const deliverable = z
	.object({
		...fileRef,
		size: z.number().optional(),
		uploaded: z.boolean().optional(),
		prompt: z.string().optional(),
		revisedPrompt: z.string().optional(),
	})
	.meta({ id: "ProducedFile" });

const elicitationRequest = z.object({
	elicitationId: z.string(),
	source: z.string().optional(),
	server: z.string(),
	mode: openEnum(["form", "url"]),
	message: z.string(),
	fields: z.array(z.record(z.string(), z.unknown())).optional(),
	url: z.string().optional(),
	toolApproval: z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) }).optional(),
	childSessionId: z.string().optional(),
	childTitle: z.string().optional(),
	helper: z.object({ kind: z.string(), title: z.string() }).optional(),
	browse: z.record(z.string(), z.unknown()).optional(),
	reviewNote: z.string().optional(),
	reviewing: z.boolean().optional(),
	permissionClass: z.string().optional(),
	readOnly: z.boolean().optional(),
	secretValue: z.object({ key: z.string(), file: z.string() }).optional(),
});

const step = z.object({ tool: z.string(), label: z.string(), outcome: z.string() });

/** What the web interface's own session is given beside the contract's fields. Never to an app. */
export const webOnly = z
	.record(z.string(), z.unknown())
	.optional()
	.describe(
		"Only for the web interface's own signed-in session, never for an app: internal fields its page keeps. No part of the contract."
	);

const truncated = z
	.boolean()
	.optional()
	.describe(
		"Long values here are cut or left out. `tool-updates` has them whole: the message's, or for an agent session `/agents/tool-updates`."
	);

/** An MCP App page a tool's result came with. The rules to enforce are in public-api-artifacts.md. */
const mcpApp = z
	.object({
		id: z.string().describe("Names the page: `/conversations/{id}/mcp-apps/{appId}/content`."),
		connector: z.string().describe("Send it with the page's calls and reports."),
		server: z.string().describe("The connector's name, to show."),
		tool: z.string().describe("The tool that linked the page."),
		uri: z.string().describe("The page's `ui://` address."),
		size: z.number().int().describe("Bytes of HTML."),
		prefersBorder: z.boolean().optional(),
		network: z
			.object({
				connect: z.array(z.string()).describe("Origins it may connect to."),
				resources: z
					.array(z.string())
					.describe("Origins it may load scripts, styles, images, media and fonts from."),
				frames: z.array(z.string()).describe("Origins it may frame."),
				baseUris: z.array(z.string()).describe("Origins its `base` may name."),
			})
			.describe("Everything else is blocked. All empty: no network at all."),
		input: z
			.record(z.string(), z.unknown())
			.optional()
			.describe(
				"The call's arguments as sent: give the page these as its tool input. Absent where they were not kept; then use `parameters`."
			),
		permissions: z
			.array(z.string())
			.describe(
				"Device permissions to grant the page's web view. Grant nothing that is not listed."
			),
		contentSecurityPolicy: z
			.string()
			.describe("The policy that says the same as `network`, to put before the page's own markup."),
	})
	.meta({ id: "McpApp" });

/** What an update of each kind carries, under the field named as its `type`. */
export const payloadSchemas = {
	status: z
		.object({
			status: openEnum(["started", "error", "finished"]),
			message: z.string().optional(),
			statusCode: z.number().optional(),
		})
		.meta({ id: "StatusUpdate" }),
	title: z
		.object({ title: z.string(), source: openEnum(["model", "fallback"]).optional() })
		.meta({ id: "TitleUpdate" }),
	tool: z
		.object({
			uuid: z.string(),
			call: toolCall.optional().describe("`call`."),
			builtin: z
				.boolean()
				.optional()
				.describe("`call`: the tool is Cerea's own, not a connector's."),
			readOnlyNoAsk: z.boolean().optional(),
			parentUuid: z.string().optional(),
			result: z
				.object({
					status: openEnum(["success", "error"]),
					call: toolCall,
					outputs: z
						.array(z.record(z.string(), z.unknown()))
						.optional()
						.describe(
							"Bytes are left out: where an entry had them it says `omitted`, with their `size` and, for a file of the chat, `fileId` and `versionId`."
						),
					display: z.boolean().optional(),
					message: z.string().optional(),
					app: mcpApp
						.optional()
						.describe("The result has a page to show. `outputs` is what the page is given."),
				})
				.optional()
				.describe("`result`."),
			message: z.string().optional().describe("`error` and `progress`."),
			eta: z.number().optional(),
			progress: z.number().optional(),
			total: z.number().optional(),
			truncated,
		})
		.meta({ id: "ToolUpdate" }),
	file: z.object({ ...fileRef, mime: z.string(), withheld }).meta({ id: "FileUpdate" }),
	finalAnswer: z.object({ interrupted: z.boolean() }).meta({ id: "FinalAnswerUpdate" }),
	reasoning: z.object({ status: z.string() }).meta({ id: "ReasoningStatusUpdate" }),
	routerMetadata: z
		.object({ route: z.string(), model: z.string(), provider: z.string().optional() })
		.meta({ id: "RouterMetadataUpdate" }),
	turnStats: z.object({ stats: z.lazy(() => turnStatsSchema) }).meta({ id: "TurnStatsUpdate" }),
	elicitation: z
		.object({
			request: elicitationRequest.optional().describe("`request`."),
			expiresAt: z.number().optional().describe("Epoch milliseconds."),
			toolUuid: z.string().optional(),
			elicitationId: z.string().optional().describe("`resolved`, as the next two."),
			action: openEnum(["accept", "decline", "cancel"]).optional(),
			resolution: openEnum(["user", "expired", "aborted", "withdrawn"]).optional(),
			note: z.string().optional(),
			content: z.record(z.string(), z.unknown()).optional(),
			truncated,
		})
		.meta({ id: "ElicitationUpdate" }),
	plan: z
		.object({
			uuid: z.string(),
			goal: z.string(),
			steps: z.array(
				z.object({
					step: z.string(),
					status: openEnum(["pending", "in_progress", "completed", "skipped"]),
					label: z.string().optional(),
					priority: z.string().optional(),
				})
			),
			explanation: z.string().optional(),
			version: z.number(),
		})
		.meta({ id: "PlanUpdate" }),
	subAgent: z
		.object({
			uuid: z.string(),
			title: z.string(),
			model: z.string(),
			preset: z.string().optional(),
			status: openEnum(["running", "waiting", "done", "failed", "stopped", "background"]),
			activity: z.string().optional(),
			steps: z.array(step),
			truncated,
		})
		.meta({ id: "SubAgentUpdate" }),
	browse: z
		.object({
			uuid: z.string(),
			goal: z.string(),
			model: z.string(),
			vision: z.boolean().optional(),
			status: openEnum(["running", "waiting", "done", "failed", "stopped"]),
			where: z.object({ kind: z.string(), name: z.string().optional() }).optional(),
			activity: z.string().optional(),
			waitingOn: z.string().optional(),
			driving: z.boolean().optional(),
			steps: z.array(
				z.object({
					id: z.number(),
					action: z.string(),
					page: z.string().optional(),
					state: z.string(),
					note: z.string().optional(),
				})
			),
			finalUrl: z.string().optional(),
			stoppedReason: z.string().optional(),
			stopDetail: z.string().optional(),
			stopNote: z.string().optional(),
			leftOpen: z.string().optional(),
			pageChanged: z.boolean().optional(),
			truncated,
		})
		.meta({ id: "BrowseUpdate" }),
	memory: z
		.object({
			uuid: z.string(),
			action: openEnum(["remembered", "forgot", "file_added", "file_replaced"]),
			text: z.string(),
			documentId: z.string().optional(),
			memoryId: z.string().optional(),
			scope: z.string().optional(),
			projectId: z.string().optional(),
			knowledgeBaseId: z.string().optional(),
			knowledgeBaseName: z.string().optional(),
			source: z.string().optional(),
		})
		.meta({ id: "MemoryUpdate" }),
	turnState: z
		.object({
			state: openEnum(["running", "waiting", "awaiting_input", "done", "failed"]),
			serverNow: z.number(),
			until: z.number().optional(),
			reason: z.string().optional(),
			error: z.string().optional(),
			retry: z
				.object({ attempt: z.number(), message: z.string(), next: z.number().optional() })
				.optional(),
		})
		.meta({ id: "TurnStateUpdate" }),
	backgroundTask: z
		.object({
			taskId: z.string(),
			callId: z.string().optional(),
			state: openEnum(["running", "completed", "error", "cancelled"]),
			command: z
				.string()
				.optional()
				.describe("Set on the result of a coding agent's background command: what ran."),
			summary: z.string().optional(),
			text: z.string().optional(),
			followUp: z.boolean().optional(),
			automatic: z.boolean().optional(),
			truncated,
		})
		.meta({ id: "BackgroundTaskUpdate" }),
	codeExecution: z
		.object({
			executionId: z.string().optional().describe("`request` and `resolved`."),
			code: z.string().optional().describe("`request`, as the next three."),
			toolUuid: z.string().optional(),
			expiresAt: z.number().optional(),
			runner: openEnum(["server"]).optional(),
			outcome: z
				.object({
					ok: z.boolean(),
					stdout: z.string(),
					stderr: z.string(),
					result: z.string().optional(),
					error: z.string().optional(),
					timeout: z.object({ seconds: z.number(), mountedFiles: z.array(z.string()) }).optional(),
				})
				.optional()
				.describe("`resolved`."),
			files: z.array(deliverable).optional().describe("`resolved` and `outputs`."),
			runKey: z.string().optional().describe("`outputs`."),
			truncated,
		})
		.meta({ id: "CodeExecutionUpdate" }),
	agentSession: z
		.object({
			action: openEnum(["started", "prompted", "ended", "deleted"]),
			deviceId: z.string(),
			workspaceId: z.string(),
			sessionId: z.string(),
			title: z.string(),
			labels: z.object({ device: z.string(), workspace: z.string() }),
			wake: openEnum(["needs-access", "paused"]).optional(),
		})
		.meta({ id: "AgentSessionUpdate" }),
	compaction: z
		.object({
			status: openEnum(["running", "done", "failed"]),
			summary: z.string().optional().describe("When `done`."),
		})
		.meta({ id: "CompactionUpdate" })
		.describe(
			"Earlier messages are being summarised for the model before this answer. They all stay in the chat."
		),
	// Previews of a call still being written: only in a stream's `draft` event, never listed.
	artifactDraft: z
		.object({
			toolCallId: z.string(),
			command: z.string().optional(),
			identifier: z.string().optional(),
			artifactType: z.string().optional(),
			title: z.string().optional(),
			content: z.string(),
			contentComplete: z.boolean().optional(),
			truncated: z.boolean().optional().describe("Only the start of a very long text is here."),
		})
		.meta({ id: "ArtifactDraftUpdate" }),
	toolDraft: z
		.object({ toolCallId: z.string(), name: z.string(), bytes: z.number() })
		.meta({ id: "ToolDraftUpdate" }),
} as const;

export type UpdateKind = keyof typeof payloadSchemas;

export const UPDATE_KINDS = Object.keys(payloadSchemas) as [UpdateKind, ...UpdateKind[]];

/** The subtypes of the kinds that have them, and the fields each one always carries. */
export const UPDATE_SUBTYPES: Partial<Record<UpdateKind, Record<string, readonly string[]>>> = {
	tool: {
		call: ["call"],
		result: ["result"],
		error: ["message"],
		eta: ["eta"],
		progress: ["progress"],
	},
	elicitation: { request: ["request"], resolved: ["elicitationId", "action", "resolution"] },
	codeExecution: {
		request: ["executionId", "code"],
		resolved: ["executionId", "outcome"],
		outputs: ["runKey", "files"],
	},
	reasoning: { status: ["status"] },
};

const payloadFields = Object.fromEntries(
	UPDATE_KINDS.map((kind) => [kind, payloadSchemas[kind].optional()])
) as { [K in UpdateKind]: z.ZodOptional<(typeof payloadSchemas)[K]> };

export const updateSchema = z
	.object({
		type: openEnum(
			UPDATE_KINDS,
			"What happened. The field of this name holds the rest: skip a kind you do not know."
		),
		subtype: openEnum(
			[...new Set(Object.values(UPDATE_SUBTYPES).flatMap((kinds) => Object.keys(kinds)))] as [
				string,
				...string[],
			],
			"For `tool`, `elicitation`, `codeExecution` and `reasoning`."
		).optional(),
		id: z
			.string()
			.describe(
				"What the update is about: one with the same type and id continues or replaces it."
			),
		afterPart: z
			.number()
			.int()
			.describe("How many parts come before it: where it belongs among them."),
		...payloadFields,
		web: webOnly,
	})
	.meta({ id: "Update" });

export type Update = z.output<typeof updateSchema>;

/** The turn's numbers. The hidden values themselves are never published. */
export const turnStatsSchema = z
	.object({
		model: z.string().optional(),
		inputTokens: z.number().optional(),
		cachedInputTokens: z.number().optional(),
		outputTokens: z.number().optional(),
		reasoningTokens: z.number().optional(),
		contextTokens: z
			.number()
			.optional()
			.describe("How full the context window was at the end: the last request's tokens."),
		subAgentCalls: z.number().optional(),
		subAgentInputTokens: z.number().optional(),
		subAgentOutputTokens: z.number().optional(),
		subAgentReasoningTokens: z.number().optional(),
		firstTokenMs: z.number().optional(),
		tokensPerSecond: z.number().optional(),
		cost: z.string().optional(),
		costSource: openEnum(["gateway"]).optional(),
		costCurrency: z.string().optional(),
		at: z.number().optional(),
		stoppedAt: openEnum(["rounds", "time", "tokens", "context"]).optional(),
		redaction: z
			.object({
				applied: z.boolean(),
				blocked: z.boolean(),
				entities: z.array(
					z.object({
						type: z.string(),
						count: z.number(),
						mode: z.string().optional(),
						rule: z
							.object({
								id: z.string().optional(),
								name: z.string().optional(),
								owner: z.string().optional(),
							})
							.optional(),
						sources: z.array(z.string()),
					})
				),
			})
			.optional(),
	})
	.meta({ id: "TurnStats" });

// ---- the stream ----

const draftSchema = z
	.object({
		type: openEnum(
			["artifactDraft", "toolDraft"],
			"What is being written. The field of this name holds it: skip a kind you do not know."
		),
		id: z.string().describe("A draft replaces the one with the same type and id."),
		artifactDraft: payloadSchemas.artifactDraft.optional(),
		toolDraft: payloadSchemas.toolDraft.optional(),
	})
	.meta({ id: "Draft" });

/** The kinds a stream sends under their own name: every kind but the drafts. */
const LOGGED_KINDS = UPDATE_KINDS.filter(
	(kind) => kind !== "artifactDraft" && kind !== "toolDraft"
);

export const streamEvents = {
	partReset: z.object({
		from: z.number().int().describe("Drop the part at this index and every later one."),
	}),
	partStart: z.object({ index: z.number().int(), part: partHeader }),
	partDelta: z.object({ id: z.string(), text: z.string() }),
	partEdit: z
		.object({ id: z.string(), edit })
		.describe("One more replacement of an artifact update, as soon as it is complete."),
	partEnd: z.object({
		id: z.string(),
		complete: z.boolean(),
		edits: z.array(edit).optional(),
	}),
	...(Object.fromEntries(LOGGED_KINDS.map((kind) => [kind, updateSchema])) as Record<
		Exclude<UpdateKind, "artifactDraft" | "toolDraft">,
		typeof updateSchema
	>),
	draft: draftSchema,
	caughtUp: z
		.object({})
		.describe(
			"Once per connection, with no number: what had happened when you connected has all been sent. What follows is new. For a reply already over when you connected it comes just before `end`. `draft` events are not part of this: the first ones come after it."
		),
	end: z.object({ status: openEnum(["done", "stopped", "failed"]) }),
	events_expired: z.object({}),
};

export const messageToolUpdatesEndpoint = defineEndpoint({
	name: "getMessageToolUpdates",
	method: "GET",
	path: "/api/v3/conversations/{id}/messages/{messageId}/tool-updates",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"One reply's tool calls, code runs, approvals, helpers' steps and background results with nothing cut, for those a message marks `truncated`.",
	params: z.object({ id: z.string(), messageId: z.string() }),
	response: z.object({ updates: z.array(updateSchema) }),
	errors: ["not_found"],
});

export const messageEventsEndpoint = defineEndpoint({
	name: "streamMessageEvents",
	method: "GET",
	path: "/api/v3/conversations/{id}/messages/{messageId}/events",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Follow a reply as server-sent events, from a number: `Last-Event-ID`, or `after` (the message's `eventNumber`). The first events rebuild its parts from the start. A `draft` event has no number and is not replayed: keep the latest of each until what it previews arrives. `caughtUp` ends the replay (drafts apart: the first come after it). While there is nothing to send, a comment line `: heartbeat` comes every 2 seconds or sooner; after 15 seconds without a byte, connect again. Data may carry a `pad` field: ignore it.",
	params: z.object({ id: z.string(), messageId: z.string() }),
	query: z.object({ after: z.coerce.number().int().min(0).optional() }),
	response: z.undefined(),
	errors: ["not_found", "rate_limited"],
	events: streamEvents,
});
