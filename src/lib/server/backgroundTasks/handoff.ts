/**
 * Making a background task out of a sub-agent call (ADR 0143): from `task_start`, from a
 * `delegate` or `research` call that asked for the background, and from a running one the user
 * moved there ("Continue in background"), which keeps the thread it had.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { logger } from "#lib/server/logger.ts";
import type {
	BuiltinToolContext,
	BuiltinToolResult,
} from "#lib/server/textGeneration/builtinTools/types.ts";
import type { NestedAgentDeps } from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import type { DelegateModel } from "#lib/server/textGeneration/builtinTools/delegateTool.ts";
import { createTask, TaskLimitError } from "./store";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { startRun } from "./runner";
import { maxRunningTasksPerUser } from "./limits";
import { MOVED_NOTE } from "#lib/server/subAgentTranscripts/notes.ts";
import { collections } from "#lib/server/database.ts";
import type { ObjectId } from "mongodb";

export { MOVED_NOTE };

export interface BackgroundStart {
	ctx: BuiltinToolContext;
	deps: NestedAgentDeps;
	models: DelegateModel[];
	title: string;
	task: string;
	allowed: ReadonlySet<string>;
	/** The model's id; absent means the conversation's own. */
	model?: string;
	preset?: "research";
	/** A thread to carry on from (a sub-agent moved to the background keeps its own). */
	thread?: ChatCompletionMessageParam[];
	/** The uuid of the call it was moved from: its transcript goes when the task is deleted. */
	movedFrom?: string;
}

/** Create the task and start its run. Throws `TaskLimitError` past the per-user cap. */
export async function startBackgroundTask(
	input: BackgroundStart
): Promise<{ id: string; title: string }> {
	const { ctx } = input;
	if (!ctx.userId || !ctx.conversationId) {
		throw new Error("Background tasks need a signed-in user and a conversation.");
	}
	const created = await createTask({
		userId: ctx.userId,
		conversationId: ctx.conversationId,
		...(ctx.messageId ? { originMessageId: ctx.messageId } : {}),
		...(input.deps.appSession ? { appSession: input.deps.appSession } : {}),
		title: input.title,
		task: input.task,
		model: input.model ?? input.deps.completionBase.model,
		tools: [...input.allowed],
		...(input.preset ? { preset: input.preset } : {}),
		...(input.thread ? { thread: input.thread } : {}),
		...(input.movedFrom ? { movedFrom: input.movedFrom } : {}),
	});
	startRun(created.task, created.runId, {
		deps: input.deps,
		models: input.models,
		allowed: input.allowed,
		// Started inside the turn that holds the deps: its token may stand in for a missing grant.
		withinTurn: true,
	});
	return { id: created.task._id.toString(), title: created.task.title };
}

/** The words a model reads after a task was started or a sub-agent moved. */
export const startedText = (id: string, title: string) =>
	`Started background task ${id} "${title}". ` +
	"It works on the server and keeps going after this turn. You will be woken when it finishes, fails or needs the user; do not wait or poll. " +
	"Tell the user it is running, and carry on with anything else they asked.";

export const movedText = (id: string, title: string) =>
	`The sub-agent was moved to the background as task ${id} "${title}", with everything it had done so far. ` +
	"The user chose to stop waiting for it. You will be woken when it finishes, fails or needs the user; do not wait or poll. " +
	"Tell the user it carries on in the background, and carry on with anything else they asked.";

/** Whether the user may have one more task running now: the check before a sub-agent is stopped to move. */
export async function hasRoomForTask(userId: ObjectId): Promise<boolean> {
	const running = await collections.backgroundTasks.countDocuments({
		userId: await ownerFilterValue(userId),
		state: "running",
	});
	return running < maxRunningTasksPerUser();
}

/** Move a stopped sub-agent into a task: its thread plus the note that it carries on. */
export async function moveToBackground(
	input: Omit<BackgroundStart, "thread"> & { thread: ChatCompletionMessageParam[] }
): Promise<BuiltinToolResult> {
	try {
		const started = await startBackgroundTask({
			...input,
			thread: [...input.thread, { role: "user", content: MOVED_NOTE }],
		});
		return { resultText: movedText(started.id, started.title) };
	} catch (err) {
		if (err instanceof TaskLimitError) return { error: err.message };
		logger.warn({ err: String(err) }, "[task] a sub-agent could not be moved to the background");
		return { error: "The sub-agent could not be moved to the background." };
	}
}
