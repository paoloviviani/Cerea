/**
 * Background tasks as the tools, the runner and the panel read and write them (ADR 0143). Every
 * function is owner-scoped by `userId`: another user's task id is "not found", never "not yours".
 *
 * Only the live run (`runId`) may write a task's outcome, so a run that lost its task (cancelled,
 * deleted, swept as interrupted) cannot bring it back.
 */

import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { ringLive } from "#lib/server/bus/channels.ts";
import { claim, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { cleanText } from "#lib/server/subAgentTranscripts/entries.ts";
import { maxRunningTasksPerUser } from "./limits";
import type {
	BackgroundTask,
	BackgroundTaskState,
	BackgroundTaskView,
} from "#lib/types/BackgroundTask.ts";

/**
 * Where a task keeps its lease (ADR 0153): the run's id is the owner, the heartbeat is the clock (a
 * run silent for longer than the runner's stale window lost its process), `runs` is the attempt
 * count. A finished task keeps none of them.
 */
const RUN: JobFields = { beat: "heartbeatAt", owner: "runId", attempts: "runs", unset: true };

export class TaskLimitError extends Error {
	constructor(readonly limit: number) {
		super(
			`You already have ${limit} background tasks running, the most at once. ` +
				"Wait for one to finish (you will be told), or cancel one with task_cancel, then start this one."
		);
		this.name = "TaskLimitError";
	}
}

/** Tasks of one chat that are listed, the newest; older ones stay until the chat is deleted. */
export const MAX_TASKS_PER_CONVERSATION = 50;

export function toView(task: BackgroundTask): BackgroundTaskView {
	return {
		id: task._id.toString(),
		conversationId: task.conversationId.toString(),
		title: task.title,
		state: task.state,
		runs: task.runs,
		...(task.progress ? { progress: task.progress } : {}),
		...(task.blocked && task.blocked.length > 0 ? { blocked: task.blocked } : {}),
		createdAt: task.createdAt.toISOString(),
		updatedAt: task.updatedAt.toISOString(),
		...(task.finishedAt ? { finishedAt: task.finishedAt.toISOString() } : {}),
		...(task.archivedAt ? { archived: true as const } : {}),
		...(task.movedFrom ? { movedFrom: task.movedFrom } : {}),
	};
}

export function parseTaskId(raw: unknown): ObjectId | null {
	return typeof raw === "string" && ObjectId.isValid(raw) && raw.length === 24
		? new ObjectId(raw)
		: null;
}

/**
 * Make a task running with its first run. The per-user cap is settled after the insert, like the
 * schedules': two starts racing both insert, and the later one is taken back.
 */
export async function createTask(input: {
	userId: OwnerKey;
	conversationId: ObjectId;
	originMessageId?: string;
	appSession?: string;
	title: string;
	task: string;
	model?: string;
	tools: string[];
	preset?: "research";
	/** A thread to start from (a sub-agent moved to the background keeps its own). */
	thread?: ChatCompletionMessageParam[];
	movedFrom?: string;
}): Promise<{ task: BackgroundTask; runId: string }> {
	const now = new Date();
	const runId = new ObjectId().toHexString();
	const task: BackgroundTask = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(input.userId),
		conversationId: input.conversationId,
		...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
		...(input.appSession ? { appSession: input.appSession, appStarted: true as const } : {}),
		title: input.title,
		task: input.task,
		...(input.model ? { model: input.model } : {}),
		tools: input.tools,
		...(input.preset ? { preset: input.preset } : {}),
		...(input.movedFrom ? { movedFrom: input.movedFrom } : {}),
		state: "running",
		thread: input.thread ?? [{ role: "user", content: input.task }],
		runs: 1,
		runId,
		heartbeatAt: now,
		progress: { steps: 0 },
		createdAt: now,
		updatedAt: now,
	};
	await collections.backgroundTasks.insertOne(task);
	const limit = maxRunningTasksPerUser();
	const running = await collections.backgroundTasks.countDocuments({
		userId: await ownerFilterValue(input.userId),
		state: "running",
	});
	if (running > limit) {
		await collections.backgroundTasks.deleteOne({ _id: task._id });
		throw new TaskLimitError(limit);
	}
	ringLive({ userId: task.userId });
	return { task, runId };
}

export async function getTask(userId: OwnerKey, id: ObjectId): Promise<BackgroundTask | null> {
	return collections.backgroundTasks.findOne({ _id: id, userId: await ownerFilterValue(userId) });
}

/** The newest tasks of one chat, oldest first. */
export async function listTasks(
	userId: OwnerKey,
	conversationId: ObjectId
): Promise<BackgroundTask[]> {
	const newest = await collections.backgroundTasks
		.find({ userId: await ownerFilterValue(userId), conversationId }, { projection: { thread: 0 } })
		.sort({ createdAt: -1 })
		.limit(MAX_TASKS_PER_CONVERSATION)
		.toArray();
	return newest.reverse() as BackgroundTask[];
}

/** The live run says it is still alive, and learns whether its task is still its own. */
export async function heartbeat(
	taskId: ObjectId,
	runId: string,
	progress?: BackgroundTask["progress"]
): Promise<boolean> {
	return lease.renew(
		collections.backgroundTasks,
		RUN,
		{ _id: taskId, state: "running" },
		{
			owner: runId,
			ttlMs: 0,
			set: { updatedAt: new Date(), ...(progress ? { progress } : {}) },
		}
	);
}

export async function saveThread(
	taskId: ObjectId,
	runId: string,
	thread: ChatCompletionMessageParam[],
	/** The tools it may use by now: it may have loaded some, and keeps them when it is continued. */
	tools: string[],
	/** `BackgroundTask.builtins`, for the thread's calls. */
	builtins?: string[]
): Promise<void> {
	await collections.backgroundTasks.updateOne(
		{ _id: taskId, runId, state: "running" },
		{ $set: { thread, tools, ...(builtins ? { builtins } : {}), updatedAt: new Date() } }
	);
}

/**
 * Messages queued for a running task: taken and cleared at its next round. The app that last sent
 * one, if no web message came after it, holds the task from then on.
 */
export async function takePending(taskId: ObjectId, runId: string): Promise<string[]> {
	const row = await collections.backgroundTasks.findOneAndUpdate(
		{ _id: taskId, runId, state: "running", "pending.0": { $exists: true } },
		[
			{ $set: { pending: [], appSession: { $ifNull: ["$pendingAppSession", "$appSession"] } } },
			{ $unset: "pendingAppSession" },
		],
		{ returnDocument: "before", projection: { pending: 1 } }
	);
	return row?.pending ?? [];
}

/** End the live run with an outcome. False when the run no longer owns the task. */
export async function finishRun(
	taskId: ObjectId,
	runId: string,
	outcome: {
		state: Exclude<BackgroundTaskState, "running">;
		result?: string;
		error?: string;
		blocked?: string[];
		thread?: ChatCompletionMessageParam[];
	}
): Promise<BackgroundTask | null> {
	const now = new Date();
	const row = await collections.backgroundTasks.findOneAndUpdate(
		{ _id: taskId, runId, state: "running" },
		lease.clear(RUN, {
			state: outcome.state,
			...(outcome.result !== undefined ? { result: outcome.result } : {}),
			...(outcome.error !== undefined ? { error: outcome.error } : {}),
			blocked: outcome.blocked ?? [],
			...(outcome.thread ? { thread: outcome.thread } : {}),
			updatedAt: now,
			finishedAt: now,
		}),
		{ returnDocument: "after" }
	);
	if (row) ringLive({ userId: row.userId });
	return row ?? null;
}

/** Cancel a task that is not running a run of this process (needs you, or running elsewhere). */
export async function cancelTask(userId: OwnerKey, id: ObjectId): Promise<BackgroundTask | null> {
	const now = new Date();
	const row = await collections.backgroundTasks.findOneAndUpdate(
		{
			_id: id,
			userId: await ownerFilterValue(userId),
			state: { $in: ["running", "needs_user", "interrupted"] },
		},
		lease.clear(RUN, { state: "cancelled", updatedAt: now, finishedAt: now }),
		{ returnDocument: "after" }
	);
	if (row) ringLive({ userId: row.userId });
	return row ?? null;
}

/**
 * Running tasks whose run is gone become `interrupted`. At start-up that is every running task
 * (this process has none yet); later it is those with no heartbeat for `staleMs` (another
 * instance died). Returns the tasks marked.
 */
export async function markInterrupted(staleMs?: number): Promise<BackgroundTask[]> {
	const now = new Date();
	const filter =
		staleMs === undefined
			? { state: "running" as const }
			: { state: "running" as const, ...lease.expired(RUN, now, staleMs) };
	const rows = await collections.backgroundTasks
		.find(filter, { projection: { thread: 0 } })
		.toArray();
	const marked: BackgroundTask[] = [];
	for (const row of rows as BackgroundTask[]) {
		const released = await lease.release(
			collections.backgroundTasks,
			RUN,
			{ _id: row._id, state: "running" },
			{ owner: row.runId, set: { state: "interrupted", updatedAt: now, finishedAt: now } }
		);
		if (released) marked.push({ ...row, state: "interrupted" });
		if (released) ringLive({ userId: row.userId });
	}
	return marked;
}

/**
 * Archive a task (out of the list, restorable) or bring it back. A working one is not archived:
 * it would go on unseen. Null when it is working.
 */
export async function setTaskArchived(
	userId: OwnerKey,
	id: ObjectId,
	archived: boolean
): Promise<BackgroundTask | null> {
	return collections.backgroundTasks.findOneAndUpdate(
		{
			_id: id,
			userId: await ownerFilterValue(userId),
			...(archived ? { state: { $ne: "running" as const } } : {}),
		},
		archived ? { $set: { archivedAt: new Date() } } : { $unset: { archivedAt: "" } },
		{ returnDocument: "after", projection: { thread: 0 } }
	) as Promise<BackgroundTask | null>;
}

/**
 * Delete a task that is not working, with its thread and, for one that was moved from a sub-agent's
 * call, the transcript that call left behind. False when it is working (it is cancelled first).
 */
export async function deleteTask(userId: OwnerKey, id: ObjectId): Promise<boolean> {
	const gone = await collections.backgroundTasks.findOneAndDelete(
		{ _id: id, userId: await ownerFilterValue(userId), state: { $ne: "running" } },
		{ projection: { conversationId: 1, originMessageId: 1, title: 1, movedFrom: 1 } }
	);
	if (!gone) return false;
	const { conversationId, movedFrom, originMessageId } = gone;
	if (movedFrom) {
		await collections.subAgentTranscripts.deleteOne({ conversationId, uuid: movedFrom });
		// Its card, still in the chat, says that the transcript is gone.
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $addToSet: { deletedSubAgents: movedFrom } }
		);
	} else if (originMessageId) {
		// A task from before `movedFrom` is told by its message and title.
		await collections.subAgentTranscripts.deleteMany({
			conversationId,
			messageId: originMessageId,
			title: cleanText(gone.title, 200),
			status: "background",
		});
	}
	return true;
}

/** Delete a chat's tasks with it. */
export async function deleteConversationTasks(
	conversationId: ObjectId | ObjectId[]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	const { abortRunsOf } = await import("./runner");
	await abortRunsOf(ids);
	await collections.backgroundTasks.deleteMany({ conversationId: { $in: ids } });
}

/**
 * A message sent to a running task: it takes it at its next round. False when it is not running.
 * On a task started on the web, a message from an app is what will hold it, and one from the web
 * ends any hold at once, so that the message is acted on even if that app is removed meanwhile.
 */
export async function queueMessage(
	task: Pick<BackgroundTask, "_id" | "userId" | "appStarted">,
	message: string,
	/** The app whose reply sends it. */
	appSession?: string
): Promise<boolean> {
	const res = await collections.backgroundTasks.updateOne(
		{ _id: task._id, userId: await ownerFilterValue(task.userId), state: "running" },
		{
			$push: { pending: message },
			$set: {
				updatedAt: new Date(),
				...(!task.appStarted && appSession ? { pendingAppSession: appSession } : {}),
			},
			...(!task.appStarted && !appSession
				? { $unset: { appSession: "" as const, pendingAppSession: "" as const } }
				: {}),
		}
	);
	return res.matchedCount > 0;
}

/**
 * Start a new run of a task that is not running: the thread (with the new message in it) is
 * kept, the run counter goes up, and the last run's outcome is cleared. The per-user cap is
 * settled after the claim, like a start: past it the task goes back to how it was. Returns null
 * when the task is running, or not the user's; throws `TaskLimitError` past the cap.
 * `hold`, from this same write, gives the task to the app whose message this is, or with `null` to
 * none; left out, it stays as it is.
 */
export async function claimResume(
	userId: OwnerKey,
	id: ObjectId,
	thread: ChatCompletionMessageParam[],
	hold?: string | null
): Promise<{ task: BackgroundTask; runId: string } | null> {
	const now = new Date();
	const runId = new ObjectId().toHexString();
	const prior = await claim(collections.backgroundTasks, RUN, {
		filter: { _id: id, userId: await ownerFilterValue(userId), state: { $ne: "running" } },
		owner: runId,
		ttlMs: 0,
		now,
		set: {
			state: "running",
			thread,
			updatedAt: now,
			pending: [],
			progress: { steps: 0 },
			...(hold ? { appSession: hold } : {}),
		},
		unset: [
			"result",
			"error",
			"blocked",
			"finishedAt",
			"archivedAt",
			"pendingAppSession",
			...(hold === null ? ["appSession" as const] : []),
		],
		returnDocument: "before",
	});
	if (!prior) return null;
	const limit = maxRunningTasksPerUser();
	const running = await collections.backgroundTasks.countDocuments({
		userId: await ownerFilterValue(userId),
		state: "running",
	});
	if (running > limit) {
		// Back to how it was, if the claim is still ours.
		if (hold !== undefined) {
			await collections.backgroundTasks.updateOne(
				{ _id: id, runId },
				prior.appSession
					? { $set: { appSession: prior.appSession } }
					: { $unset: { appSession: "" } }
			);
		}
		await lease.release(
			collections.backgroundTasks,
			RUN,
			{ _id: id },
			{
				owner: runId,
				set: {
					state: prior.state,
					thread: prior.thread,
					runs: prior.runs,
					updatedAt: now,
					...(prior.result !== undefined ? { result: prior.result } : {}),
					...(prior.error !== undefined ? { error: prior.error } : {}),
					...(prior.blocked ? { blocked: prior.blocked } : {}),
					...(prior.finishedAt ? { finishedAt: prior.finishedAt } : {}),
					...(prior.archivedAt ? { archivedAt: prior.archivedAt } : {}),
				},
			}
		);
		throw new TaskLimitError(limit);
	}
	const task = await collections.backgroundTasks.findOne({
		_id: id,
		userId: await ownerFilterValue(userId),
	});
	if (task) ringLive({ userId: task.userId });
	return task ? { task, runId } : null;
}
