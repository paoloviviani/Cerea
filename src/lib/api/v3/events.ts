/**
 * What happens in a reply (ADR 0169, section 7): one schema per kind of update, under the names
 * the stored messages use, and the parts its text comes in. The same shapes are listed on a message
 * and sent on its stream. Only the fields named here are published.
 */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

// ---- parts ----

const edit = z.object({ old: z.string(), new: z.string() });

const textFields = {
	id: z.string().describe("Unique within the message."),
	text: z.string(),
	complete: z
		.boolean()
		.describe("False while more may come, and after a reply was stopped or failed in it."),
};

const artifactFields = {
	identifier: z.string().describe("The artifact this block writes to."),
	operation: openEnum(["create", "update"], "A create of a known identifier rewrites it."),
	artifactType: z.string().optional(),
	title: z.string().optional(),
	language: z.string().optional(),
};

export const partSchema = z
	.discriminatedUnion("type", [
		z.object({ type: z.literal("text"), ...textFields }).meta({ id: "TextPart" }),
		z.object({ type: z.literal("reasoning"), ...textFields }).meta({ id: "ReasoningPart" }),
		z
			.object({
				type: z.literal("artifact"),
				...textFields,
				...artifactFields,
				edits: z
					.array(edit)
					.optional()
					.describe("For an update, the replacements to make, once the block has ended."),
				deleted: z.boolean().optional().describe("The user deleted this version: no content."),
			})
			.meta({ id: "ArtifactPart" }),
	])
	.meta({ id: "Part" });

const partHeader = z
	.discriminatedUnion("type", [
		z.object({ type: z.literal("text"), id: z.string() }).meta({ id: "TextPartStart" }),
		z.object({ type: z.literal("reasoning"), id: z.string() }).meta({ id: "ReasoningPartStart" }),
		z
			.object({ type: z.literal("artifact"), id: z.string(), ...artifactFields })
			.meta({ id: "ArtifactPartStart" }),
	])
	.meta({ id: "PartStart" });

export type Part = z.output<typeof partSchema>;

// ---- updates ----

const base = {
	id: z
		.string()
		.describe("What the update is about: one with the same type and id continues or replaces it."),
	afterPart: z
		.number()
		.int()
		.describe("How many parts come before it: where it belongs among them."),
};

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

const toolUpdate = z
	.discriminatedUnion("subtype", [
		z
			.object({
				type: z.literal("tool"),
				...base,
				subtype: z.literal("call"),
				uuid: z.string(),
				call: toolCall,
				readOnlyNoAsk: z.boolean().optional(),
				parentUuid: z.string().optional(),
			})
			.meta({ id: "ToolCallUpdate" }),
		z
			.object({
				type: z.literal("tool"),
				...base,
				subtype: z.literal("result"),
				uuid: z.string(),
				result: z.object({
					status: openEnum(["success", "error"]),
					call: toolCall,
					outputs: z.array(z.record(z.string(), z.unknown())).optional(),
					display: z.boolean().optional(),
					message: z.string().optional(),
				}),
			})
			.meta({ id: "ToolResultUpdate" }),
		z
			.object({
				type: z.literal("tool"),
				...base,
				subtype: z.literal("error"),
				uuid: z.string(),
				message: z.string(),
			})
			.meta({ id: "ToolErrorUpdate" }),
		z
			.object({
				type: z.literal("tool"),
				...base,
				subtype: z.literal("eta"),
				uuid: z.string(),
				eta: z.number(),
			})
			.meta({ id: "ToolEtaUpdate" }),
		z
			.object({
				type: z.literal("tool"),
				...base,
				subtype: z.literal("progress"),
				uuid: z.string(),
				progress: z.number(),
				total: z.number().optional(),
				message: z.string().optional(),
			})
			.meta({ id: "ToolProgressUpdate" }),
	])
	.meta({ id: "ToolUpdate" });

const elicitationUpdate = z
	.discriminatedUnion("subtype", [
		z
			.object({
				type: z.literal("elicitation"),
				...base,
				subtype: z.literal("request"),
				request: elicitationRequest,
				expiresAt: z.number().optional().describe("Epoch milliseconds."),
				toolUuid: z.string().optional(),
			})
			.meta({ id: "ElicitationRequestUpdate" }),
		z
			.object({
				type: z.literal("elicitation"),
				...base,
				subtype: z.literal("resolved"),
				elicitationId: z.string(),
				action: openEnum(["accept", "decline", "cancel"]),
				resolution: openEnum(["user", "expired", "aborted", "withdrawn"]),
				note: z.string().optional(),
				content: z.record(z.string(), z.unknown()).optional(),
			})
			.meta({ id: "ElicitationResolvedUpdate" }),
	])
	.meta({ id: "ElicitationUpdate" });

const codeExecutionUpdate = z
	.discriminatedUnion("subtype", [
		z
			.object({
				type: z.literal("codeExecution"),
				...base,
				subtype: z.literal("request"),
				executionId: z.string(),
				code: z.string(),
				toolUuid: z.string().optional(),
				expiresAt: z.number().optional(),
				runner: openEnum(["server"]).optional(),
			})
			.meta({ id: "CodeExecutionRequestUpdate" }),
		z
			.object({
				type: z.literal("codeExecution"),
				...base,
				subtype: z.literal("resolved"),
				executionId: z.string(),
				outcome: z.object({
					ok: z.boolean(),
					stdout: z.string(),
					stderr: z.string(),
					result: z.string().optional(),
					error: z.string().optional(),
					timeout: z.object({ seconds: z.number(), mountedFiles: z.array(z.string()) }).optional(),
				}),
				files: z.array(deliverable).optional(),
			})
			.meta({ id: "CodeExecutionResolvedUpdate" }),
		z
			.object({
				type: z.literal("codeExecution"),
				...base,
				subtype: z.literal("outputs"),
				runKey: z.string(),
				files: z.array(deliverable),
			})
			.meta({ id: "CodeExecutionOutputsUpdate" }),
	])
	.meta({ id: "CodeExecutionUpdate" });

const step = z.object({ tool: z.string(), label: z.string(), outcome: z.string() });

/** One schema per kind, by the name it is stored and sent under. */
export const updateSchemas = {
	status: z
		.object({
			type: z.literal("status"),
			...base,
			status: openEnum(["started", "error", "finished"]),
			message: z.string().optional(),
			statusCode: z.number().optional(),
		})
		.meta({ id: "StatusUpdate" }),
	title: z
		.object({
			type: z.literal("title"),
			...base,
			title: z.string(),
			source: openEnum(["model", "fallback"]).optional(),
		})
		.meta({ id: "TitleUpdate" }),
	tool: toolUpdate,
	file: z
		.object({
			type: z.literal("file"),
			...base,
			...fileRef,
			mime: z.string(),
			withheld,
		})
		.meta({ id: "FileUpdate" }),
	finalAnswer: z
		.object({ type: z.literal("finalAnswer"), ...base, interrupted: z.boolean() })
		.meta({ id: "FinalAnswerUpdate" }),
	reasoning: z
		.object({
			type: z.literal("reasoning"),
			...base,
			subtype: z.literal("status"),
			status: z.string(),
		})
		.meta({ id: "ReasoningStatusUpdate" }),
	routerMetadata: z
		.object({
			type: z.literal("routerMetadata"),
			...base,
			route: z.string(),
			model: z.string(),
			provider: z.string().optional(),
		})
		.meta({ id: "RouterMetadataUpdate" }),
	turnStats: z
		.object({
			type: z.literal("turnStats"),
			...base,
			stats: z.lazy(() => turnStatsSchema),
		})
		.meta({ id: "TurnStatsUpdate" }),
	elicitation: elicitationUpdate,
	plan: z
		.object({
			type: z.literal("plan"),
			...base,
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
			type: z.literal("subAgent"),
			...base,
			uuid: z.string(),
			title: z.string(),
			model: z.string(),
			preset: z.string().optional(),
			status: openEnum(["running", "waiting", "done", "failed", "stopped", "background"]),
			activity: z.string().optional(),
			steps: z.array(step),
		})
		.meta({ id: "SubAgentUpdate" }),
	browse: z
		.object({
			type: z.literal("browse"),
			...base,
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
		})
		.meta({ id: "BrowseUpdate" }),
	memory: z
		.object({
			type: z.literal("memory"),
			...base,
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
			type: z.literal("turnState"),
			...base,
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
			type: z.literal("backgroundTask"),
			...base,
			taskId: z.string(),
			callId: z.string().optional(),
			state: openEnum(["running", "completed", "error"]),
			summary: z.string().optional(),
			text: z.string().optional(),
			followUp: z.boolean().optional(),
			automatic: z.boolean().optional(),
		})
		.meta({ id: "BackgroundTaskUpdate" }),
	codeExecution: codeExecutionUpdate,
	agentSession: z
		.object({
			type: z.literal("agentSession"),
			...base,
			action: openEnum(["started", "prompted", "ended"]),
			deviceId: z.string(),
			workspaceId: z.string(),
			sessionId: z.string(),
			title: z.string(),
			labels: z.object({ device: z.string(), workspace: z.string() }),
			wake: openEnum(["needs-access", "paused"]).optional(),
		})
		.meta({ id: "AgentSessionUpdate" }),
	// Previews of a call still being written. Named here; not sent yet.
	artifactDraft: z
		.object({
			type: z.literal("artifactDraft"),
			...base,
			toolCallId: z.string(),
			command: z.string().optional(),
			identifier: z.string().optional(),
			artifactType: z.string().optional(),
			title: z.string().optional(),
			content: z.string(),
			contentComplete: z.boolean().optional(),
		})
		.meta({ id: "ArtifactDraftUpdate" }),
	toolDraft: z
		.object({
			type: z.literal("toolDraft"),
			...base,
			toolCallId: z.string(),
			name: z.string(),
			bytes: z.number(),
		})
		.meta({ id: "ToolDraftUpdate" }),
} as const;

export type UpdateKind = keyof typeof updateSchemas;

export const updateSchema = z
	.discriminatedUnion("type", [
		updateSchemas.status,
		updateSchemas.title,
		updateSchemas.tool,
		updateSchemas.file,
		updateSchemas.finalAnswer,
		updateSchemas.reasoning,
		updateSchemas.routerMetadata,
		updateSchemas.turnStats,
		updateSchemas.elicitation,
		updateSchemas.plan,
		updateSchemas.subAgent,
		updateSchemas.browse,
		updateSchemas.memory,
		updateSchemas.turnState,
		updateSchemas.backgroundTask,
		updateSchemas.codeExecution,
		updateSchemas.agentSession,
		updateSchemas.artifactDraft,
		updateSchemas.toolDraft,
	])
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

export const streamEvents = {
	partReset: z.object({
		from: z.number().int().describe("Drop the part at this index and every later one."),
	}),
	partStart: z.object({ index: z.number().int(), part: partHeader }),
	partDelta: z.object({ id: z.string(), text: z.string() }),
	partEnd: z.object({
		id: z.string(),
		complete: z.boolean(),
		edits: z.array(edit).optional(),
	}),
	...updateSchemas,
	end: z.object({ status: openEnum(["done", "stopped", "failed"]) }),
	events_expired: z.object({}),
};

export const messageEventsEndpoint = defineEndpoint({
	name: "streamMessageEvents",
	method: "GET",
	path: "/api/v3/conversations/{id}/messages/{messageId}/events",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Follow a reply as server-sent events, from a number: `Last-Event-ID`, or `after` (the message's `eventNumber`). The first events rebuild its parts from the start. Data may carry a `pad` field: ignore it.",
	params: z.object({ id: z.string(), messageId: z.string() }),
	query: z.object({ after: z.coerce.number().int().min(0).optional() }),
	response: z.undefined(),
	errors: ["not_found", "rate_limited"],
	events: streamEvents,
});
