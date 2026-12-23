import type { ObjectId } from "mongodb";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "./types";
import type { NestedAgentBuiltinTool, NestedAgentDeps } from "./nestedAgent";
import {
	deriveTitle,
	resolveSubAgentModel,
	resolveSubAgentTools,
	singleLine,
	TASK_MAX_CHARS,
	TASK_MIN_CHARS,
	TITLE_MAX,
	type DelegateModel,
} from "./delegateTool";
import { logger } from "#lib/server/logger.ts";
import { APP_SIGNED_OUT, runSignIn } from "#lib/server/appSignIn/runSignIn.ts";
import { startBackgroundTask, startedText } from "#lib/server/backgroundTasks/handoff.ts";
import {
	cancelTask,
	claimResume,
	getTask,
	listTasks,
	parseTaskId,
	queueMessage,
	TaskLimitError,
} from "#lib/server/backgroundTasks/store.ts";
import { compactThread } from "#lib/server/backgroundTasks/compact.ts";
import { abortRun, startRun } from "#lib/server/backgroundTasks/runner.ts";
import type { BackgroundTask } from "#lib/types/BackgroundTask.ts";
import {
	BACKGROUND_TASK_PREPROMPT,
	TASK_CANCEL_DESCRIPTION,
	TASK_READ_DESCRIPTION,
	TASK_SEND_DESCRIPTION,
	TASK_START_DESCRIPTION,
	TASKS_DESCRIPTION,
} from "./backgroundTaskPrompt";
import { safeSlice } from "#lib/utils/cutText.ts";

/**
 * The chat's background tasks (ADR 0143): sub-agents that outlive the turn.
 *
 * `task_start` returns at once with an id; the task works on the server, and when it finishes,
 * fails or needs the user the chat is woken (`code/chatWake.ts`). `task_read` and `tasks` read
 * state and results, `task_cancel` stops one. What a task returns is text a sub-agent wrote from
 * the web and connectors: untrusted (`textGeneration/untrusted.ts`).
 */
export const TASK_START_TOOL_NAME = "task_start";
export const TASK_READ_TOOL_NAME = "task_read";
export const TASKS_TOOL_NAME = "tasks";
export const TASK_CANCEL_TOOL_NAME = "task_cancel";
export const TASK_SEND_TOOL_NAME = "task_send";
export const TASK_TOOL_NAMES: ReadonlySet<string> = new Set([
	TASK_START_TOOL_NAME,
	TASK_READ_TOOL_NAME,
	TASKS_TOOL_NAME,
	TASK_CANCEL_TOOL_NAME,
	TASK_SEND_TOOL_NAME,
]);

const RESULT_CHARS = 14_000;
const MAX_LISTED = 25;

const clip = (text: string, max: number) =>
	text.length > max ? `${safeSlice(text, 0, max)}…` : text;

const STATE_WORDS: Record<BackgroundTask["state"], string> = {
	running: "working",
	needs_user: "needs the user",
	done: "done",
	failed: "failed",
	cancelled: "cancelled",
	interrupted: "interrupted (the server restarted while it worked)",
};

function line(task: BackgroundTask): string {
	const steps = task.progress?.steps ? `, ${task.progress.steps} steps` : "";
	return `- ${task._id.toString()}: "${singleLine(task.title, 60)}" is ${STATE_WORDS[task.state]}${steps}`;
}

function describe(task: BackgroundTask): string {
	const head = `Task ${task._id.toString()} "${singleLine(task.title, 80)}" is ${STATE_WORDS[task.state]} (run ${task.runs}).`;
	if (task.state === "running") {
		return (
			`${head} ${task.progress?.steps ?? 0} steps so far` +
			(task.progress?.activity ? `, now ${task.progress.activity}` : "") +
			". You will be woken when it ends; do not wait for it."
		);
	}
	const parts = [head];
	if (task.blocked && task.blocked.length > 0) {
		parts.push(
			`It could not use ${task.blocked.join(", ")}: the user has to approve that first. Call it yourself if they would want that, or tell them.`
		);
	}
	if (task.result) parts.push(`Result:\n${clip(task.result, RESULT_CHARS)}`);
	else if (task.error) parts.push(`Why it stopped: ${task.error}`);
	else if (task.state === "interrupted") parts.push("It stopped before it had an answer.");
	return parts.join("\n\n");
}

const identity = (
	ctx: BuiltinToolContext
): { userId: ObjectId; conversationId: ObjectId } | { error: string } => {
	if (!ctx.userId || !ctx.conversationId) {
		return { error: "Background tasks need a signed-in user and a conversation." };
	}
	return { userId: ctx.userId, conversationId: ctx.conversationId };
};

/** A task of this chat for an id the model gave: another chat's or another user's reads as unknown. */
async function ownTask(
	ctx: BuiltinToolContext,
	raw: unknown
): Promise<{ task: BackgroundTask } | { error: string }> {
	const who = identity(ctx);
	if ("error" in who) return who;
	const id = parseTaskId(raw);
	if (!id) return { error: "task_id must be the id a task_start or tasks call gave." };
	const task = await getTask(who.userId, id);
	if (!task || !task.conversationId.equals(who.conversationId)) {
		return { error: "There is no such task in this conversation." };
	}
	return { task };
}

export interface BackgroundTaskToolsParams {
	/** The models this user may choose for a sub-agent. */
	models: DelegateModel[];
}

export function createBackgroundTaskTools(
	params: BackgroundTaskToolsParams
): NestedAgentBuiltinTool[] {
	let deps: NestedAgentDeps | undefined;
	const bind = (next: NestedAgentDeps) => {
		deps = next;
	};
	const modelIds = params.models.map((m) => m.id);
	const modelHint =
		modelIds.length > 0
			? `Optional: another model, one of ${modelIds.slice(0, 12).join(", ")}${modelIds.length > 12 ? ", …" : ""}. Default: this conversation's model.`
			: "Leave unset: this conversation's model is used.";

	const start: NestedAgentBuiltinTool = {
		name: TASK_START_TOOL_NAME,
		bind,
		definition: {
			type: "function",
			function: {
				name: TASK_START_TOOL_NAME,
				description: TASK_START_DESCRIPTION,
				parameters: {
					type: "object",
					properties: {
						task: {
							type: "string",
							description:
								"The full brief: the goal, the context, what to return, and any limits. The task knows nothing else.",
						},
						title: {
							type: "string",
							description: "A few words naming the task, shown to the user.",
						},
						tools: {
							type: "array",
							items: { type: "string" },
							description:
								"Optional: the tools it may use, a subset of this chat's server-side tools (web search, web fetch, connectors). Default: all of them.",
						},
						model: { type: "string", description: modelHint },
					},
					required: ["task"],
				},
			},
		},
		preprompt: BACKGROUND_TASK_PREPROMPT,
		async execute(args, ctx) {
			const who = identity(ctx);
			if ("error" in who) return who;
			if (!deps) return { error: "Background tasks are not available in this turn." };
			const task = typeof args.task === "string" ? args.task.trim() : "";
			if (task.length < TASK_MIN_CHARS) {
				return {
					error:
						"task_start needs a `task`: the full brief for the task, which cannot see this conversation.",
				};
			}
			if (task.length > TASK_MAX_CHARS) {
				return { error: `The brief is too long (limit ${TASK_MAX_CHARS} characters). Shorten it.` };
			}
			const titleArg = typeof args.title === "string" ? singleLine(args.title, TITLE_MAX) : "";
			const picked = resolveSubAgentModel(args.model, deps, params.models);
			if ("error" in picked) return { error: picked.error };
			const tools = resolveSubAgentTools(deps, args.tools);
			if ("error" in tools) return { error: tools.error };

			try {
				const started = await startBackgroundTask({
					ctx,
					deps,
					models: params.models,
					title: titleArg || deriveTitle(task),
					task,
					allowed: tools.allowed,
					...(picked.model ? { model: picked.model.id } : {}),
				});
				return { resultText: startedText(started.id, started.title) };
			} catch (err) {
				if (err instanceof TaskLimitError) return { error: err.message };
				logger.warn({ err: String(err) }, "[task] could not start a background task");
				return { error: "The task could not be started. Try again, or do the work in this turn." };
			}
		},
	};

	const read: NestedAgentBuiltinTool = {
		name: TASK_READ_TOOL_NAME,
		bind,
		definition: {
			type: "function",
			function: {
				name: TASK_READ_TOOL_NAME,
				description: TASK_READ_DESCRIPTION,
				parameters: {
					type: "object",
					properties: {
						task_id: { type: "string", description: "The id from task_start or tasks." },
					},
					required: ["task_id"],
				},
			},
		},
		async execute(args, ctx): Promise<BuiltinToolResult> {
			const found = await ownTask(ctx, args.task_id);
			if ("error" in found) return found;
			return { resultText: describe(found.task) };
		},
	};

	const list: NestedAgentBuiltinTool = {
		name: TASKS_TOOL_NAME,
		bind,
		definition: {
			type: "function",
			function: {
				name: TASKS_TOOL_NAME,
				description: TASKS_DESCRIPTION,
				parameters: { type: "object", properties: {} },
			},
		},
		async execute(_args, ctx): Promise<BuiltinToolResult> {
			const who = identity(ctx);
			if ("error" in who) return who;
			const tasks = await listTasks(who.userId, who.conversationId);
			if (tasks.length === 0) return { resultText: "This conversation has no background tasks." };
			const shown = tasks.slice(-MAX_LISTED);
			return { resultText: shown.map(line).join("\n") };
		},
	};

	const cancel: NestedAgentBuiltinTool = {
		name: TASK_CANCEL_TOOL_NAME,
		bind,
		definition: {
			type: "function",
			function: {
				name: TASK_CANCEL_TOOL_NAME,
				description: TASK_CANCEL_DESCRIPTION,
				parameters: {
					type: "object",
					properties: {
						task_id: { type: "string", description: "The id from task_start or tasks." },
					},
					required: ["task_id"],
				},
			},
		},
		async execute(args, ctx): Promise<BuiltinToolResult> {
			const found = await ownTask(ctx, args.task_id);
			if ("error" in found) return found;
			const { task } = found;
			const done = await cancelTask(task.userId, task._id);
			if (!done) {
				return { resultText: `Task ${task._id.toString()} is already ${STATE_WORDS[task.state]}.` };
			}
			abortRun(task._id.toString());
			return {
				resultText: `Cancelled task ${task._id.toString()} "${singleLine(task.title, 60)}".`,
			};
		},
	};

	const send: NestedAgentBuiltinTool = {
		name: TASK_SEND_TOOL_NAME,
		bind,
		definition: {
			type: "function",
			function: {
				name: TASK_SEND_TOOL_NAME,
				description: TASK_SEND_DESCRIPTION,
				parameters: {
					type: "object",
					properties: {
						task_id: { type: "string", description: "The id from task_start or tasks." },
						message: {
							type: "string",
							description:
								"What to tell the task. It sees its own earlier work, not this conversation: include what it needs.",
						},
					},
					required: ["task_id", "message"],
				},
			},
		},
		async execute(args, ctx): Promise<BuiltinToolResult> {
			if (!deps) return { error: "Background tasks are not available in this turn." };
			const found = await ownTask(ctx, args.task_id);
			if ("error" in found) return found;
			const { task } = found;
			const message = typeof args.message === "string" ? args.message.trim() : "";
			if (message.length < 2) return { error: "task_send needs a `message` for the task." };
			if (message.length > TASK_MAX_CHARS) {
				return { error: `The message is too long (limit ${TASK_MAX_CHARS} characters).` };
			}
			if (task.state === "running") {
				const queued = await queueMessage(task, message, deps.appSession);
				if (queued) {
					return {
						resultText: `Sent to task ${task._id.toString()}: it takes the message at its next step. You will be woken when it ends.`,
					};
				}
				// It ended meanwhile: carry on as for a task that is not running.
			}
			// Said now: a run would only end at once, and nothing would pick the chat up for it.
			const userId = ctx.userId;
			if (
				task.appStarted &&
				task.appSession &&
				userId &&
				!(await runSignIn(userId, task.appSession))
			) {
				return { error: APP_SIGNED_OUT };
			}
			// The tools it was started with, within what this turn offers now.
			const tools = resolveSubAgentTools(deps, task.tools);
			if ("error" in tools) return { error: tools.error };
			const thread = compactThread([...task.thread, { role: "user", content: message }]);
			let claimed: Awaited<ReturnType<typeof claimResume>>;
			try {
				// An app's task stays its starter's; a web task goes to whoever prompts it now.
				const hold = task.appStarted ? undefined : (deps.appSession ?? null);
				claimed = await claimResume(task.userId, task._id, thread, hold);
			} catch (err) {
				if (err instanceof TaskLimitError) return { error: err.message };
				logger.warn({ err: String(err) }, "[task] could not resume a background task");
				return { error: "The task could not be continued. Try again." };
			}
			if (!claimed) {
				return { error: "The task is working: send the message again in a moment." };
			}
			startRun(claimed.task, claimed.runId, {
				deps,
				models: params.models,
				allowed: tools.allowed,
			});
			return {
				resultText:
					`Continuing task ${task._id.toString()} "${singleLine(task.title, 60)}" (run ${claimed.task.runs}) with your message and its earlier work. ` +
					"You will be woken when it ends; do not wait or poll.",
			};
		},
	};

	return [start, send, read, list, cancel];
}

export function isBackgroundTaskTool(tool: Pick<BuiltinTool, "name">): boolean {
	return TASK_TOOL_NAMES.has(tool.name);
}
