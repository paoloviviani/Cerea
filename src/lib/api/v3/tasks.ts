/** The assistant's helpers: sub-agents of a reply, and background tasks. */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

const conversationParams = z.object({ id: z.string() });
const subAgentParams = z.object({ id: z.string(), uuid: z.string() });
const taskParams = z.object({ id: z.string(), taskId: z.string() });

const entry = z
	.object({
		kind: openEnum(["asked", "wrote", "note", "call"]),
		text: z.string().optional().describe("For all kinds but `call`."),
		failed: z.boolean().optional(),
		dropped: z.boolean().optional().describe("Some text was left out."),
		id: z.string().optional(),
		tool: z.string().optional(),
		builtin: z.boolean().optional().describe("The tool is one of Cerea's own, not a connector's."),
		label: z.string().optional().describe("What a call did, short."),
		args: z.string().optional(),
		outcome: openEnum(["ok", "error", "refused", "pending"]).optional(),
		result: z.string().optional(),
	})
	.meta({ id: "TranscriptEntry" });

const subAgent = z
	.object({
		uuid: z.string(),
		messageId: z.string(),
		title: z.string(),
		model: z.string(),
		kind: openEnum(["delegate", "research"]),
		status: openEnum(["running", "waiting", "done", "failed", "stopped", "background"]),
		truncated: z.boolean(),
		createdAt: z.string(),
		updatedAt: z.string(),
		archived: z.boolean().optional().describe("The user archived it. Lists still return it."),
	})
	.meta({ id: "SubAgent" });

const task = z
	.object({
		id: z.string(),
		conversationId: z.string(),
		title: z.string(),
		state: openEnum(["running", "needs_user", "done", "failed", "cancelled", "interrupted"]),
		runs: z.number().int(),
		progress: z.object({ steps: z.number().int(), activity: z.string().optional() }).optional(),
		blocked: z
			.array(z.string())
			.optional()
			.describe("Tools it was refused for want of the user's approval."),
		createdAt: z.string(),
		updatedAt: z.string(),
		finishedAt: z.string().optional(),
		archived: z.boolean().optional().describe("The user archived it. Lists still return it."),
		movedFrom: z
			.string()
			.optional()
			.describe("The `uuid` of the sub-agent it was before it moved to the background."),
	})
	.meta({ id: "BackgroundTask" });

const base = { area: "conversations", access: "user", recentSignIn: false } as const;

export const listSubAgentsEndpoint = defineEndpoint({
	...base,
	name: "listSubAgents",
	method: "GET",
	path: "/api/v3/conversations/{id}/subagents",
	summary: "What the replies of a conversation handed to sub-agents, oldest first.",
	errors: ["not_found", "invalid_cursor"],
	params: conversationParams,
	query: z.object({ ...pageQuery() }),
	response: pageOf(subAgent),
});

export const getSubAgentEndpoint = defineEndpoint({
	...base,
	name: "getSubAgent",
	method: "GET",
	path: "/api/v3/conversations/{id}/subagents/{uuid}",
	summary: "One sub-agent and a page of its transcript. Read again while it runs.",
	errors: ["not_found", "invalid_cursor"],
	params: subAgentParams,
	query: z.object({
		...pageQuery(50, 2000),
		since: z.iso
			.datetime()
			.optional()
			.describe(
				"The `updatedAt` of the sub-agent already held: when nothing is newer, `unchanged` is true and the transcript is empty."
			),
	}),
	response: z.object({
		subAgent,
		transcript: pageOf(entry),
		unchanged: z.boolean().optional().describe("Nothing is newer than `since`."),
	}),
});

const archiving = z.object({
	archived: z
		.boolean()
		.describe("True marks it as archived, false removes the mark. Lists return it either way."),
});

export const updateSubAgentEndpoint = defineEndpoint({
	...base,
	name: "updateSubAgent",
	method: "PATCH",
	path: "/api/v3/conversations/{id}/subagents/{uuid}",
	status: 204,
	summary: "Archive a finished sub-agent, or bring it back. `conflict` while it is working.",
	errors: ["not_found", "conflict"],
	params: subAgentParams,
	body: archiving,
	maxBodyBytes: 1024,
	response: z.undefined(),
});

export const deleteSubAgentEndpoint = defineEndpoint({
	...base,
	name: "deleteSubAgent",
	method: "DELETE",
	path: "/api/v3/conversations/{id}/subagents/{uuid}",
	status: 204,
	summary: "Delete a finished sub-agent and its transcript. `conflict` while it is working.",
	errors: ["not_found", "conflict"],
	params: subAgentParams,
	response: z.undefined(),
});

export const backgroundSubAgentEndpoint = defineEndpoint({
	...base,
	name: "moveSubAgentToBackground",
	method: "POST",
	path: "/api/v3/conversations/{id}/subagents/{uuid}/background",
	status: 204,
	summary:
		"Let a working sub-agent carry on as a background task. `not_found` when it is not working.",
	errors: ["not_found", "conflict"],
	params: subAgentParams,
	response: z.undefined(),
});

export const listTasksEndpoint = defineEndpoint({
	...base,
	name: "listTasks",
	method: "GET",
	path: "/api/v3/conversations/{id}/tasks",
	summary: "The background tasks of a conversation, oldest first.",
	errors: ["not_found", "invalid_cursor"],
	params: conversationParams,
	query: z.object({ ...pageQuery() }),
	response: pageOf(task),
});

export const getTaskEndpoint = defineEndpoint({
	...base,
	name: "getTask",
	method: "GET",
	path: "/api/v3/conversations/{id}/tasks/{taskId}",
	summary: "One background task, how it ended, and a page of its transcript.",
	errors: ["not_found", "invalid_cursor"],
	params: taskParams,
	query: z.object({ ...pageQuery(50, 2000) }),
	response: z.object({
		task,
		result: z.string().optional(),
		error: z.string().optional(),
		transcript: pageOf(entry),
	}),
});

export const cancelTaskEndpoint = defineEndpoint({
	...base,
	name: "cancelTask",
	method: "POST",
	path: "/api/v3/conversations/{id}/tasks/{taskId}/cancel",
	summary: "Stop a background task. One that is already over is answered as it is.",
	errors: ["not_found"],
	params: taskParams,
	response: task,
});

export const updateTaskEndpoint = defineEndpoint({
	...base,
	name: "updateTask",
	method: "PATCH",
	path: "/api/v3/conversations/{id}/tasks/{taskId}",
	summary: "Archive a background task, or bring it back. `conflict` while it is working.",
	errors: ["not_found", "conflict"],
	params: taskParams,
	body: archiving,
	maxBodyBytes: 1024,
	response: task,
});

export const deleteTaskEndpoint = defineEndpoint({
	...base,
	name: "deleteTask",
	method: "DELETE",
	path: "/api/v3/conversations/{id}/tasks/{taskId}",
	status: 204,
	summary:
		"Delete a background task with its transcript and result. `conflict` while it is working.",
	errors: ["not_found", "conflict"],
	params: taskParams,
	response: z.undefined(),
});
