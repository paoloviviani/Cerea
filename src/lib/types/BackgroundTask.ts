import type { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Timestamps } from "./Timestamps";
import type { TranscriptEntry } from "./SubAgentTranscript";

/**
 * A background task (ADR 0143): a chat sub-agent whose run is not tied to the turn that started it.
 *
 * `running` works on the server; `needs_user` stopped because a tool it may not use without the
 * user's approval was refused (`blocked` names them); `done`, `failed` and `cancelled` are final
 * until the task is resumed; `interrupted` was running when the server restarted.
 */
export const BACKGROUND_TASK_STATES = [
	"running",
	"needs_user",
	"done",
	"failed",
	"cancelled",
	"interrupted",
] as const;
export type BackgroundTaskState = (typeof BACKGROUND_TASK_STATES)[number];

/** The states a wake is sent for: the task has something to tell the chat. */
export type BackgroundTaskOutcome = "done" | "failed" | "needs_user" | "interrupted";

export interface BackgroundTaskBudgets {
	/** Rounds of tool calls one run may make. */
	maxSteps: number;
	/** Cumulative tokens one run may spend. */
	maxTokens: number;
	/** Wall-clock limit of one run, in ms. */
	timeoutMs: number;
}

export interface BackgroundTask extends Timestamps {
	_id: ObjectId;
	/** Owner. Every read and write is scoped by it. */
	userId: ObjectId;
	conversationId: ObjectId;
	/** The assistant message the task was started in: the branch the result is reported to. */
	originMessageId?: string;
	title: string;
	/** The brief the first run started from. */
	task: string;
	/** The catalogue model the task runs on; absent means the conversation's own at that time. */
	model?: string;
	/** `research`: the web research agent's prompt; absent is a general sub-agent. */
	preset?: "research";
	/** The tools it may use: names of the server-side tools and connector tools it was started with. */
	tools: string[];
	budgets: BackgroundTaskBudgets;
	state: BackgroundTaskState;
	/** The last run's answer (the partial one on `needs_user`). */
	result?: string;
	/** Why the last run failed, in words the model and the user can read. */
	error?: string;
	/** Tools a run was refused for want of the user's approval. */
	blocked?: string[];
	/** The sub-agent's own messages, without its system message. */
	thread: ChatCompletionMessageParam[];
	/** Runs so far: the first, then one per `task_send`. */
	runs: number;
	/** The live run: only it may write the task's outcome. */
	runId?: string;
	heartbeatAt?: Date;
	/** Messages sent to a running task, taken at its next round. */
	pending?: string[];
	progress?: { steps: number; activity?: string };
	finishedAt?: Date;
}

/** What the panel and the tools show of a task: never the thread. */
export interface BackgroundTaskView {
	id: string;
	conversationId: string;
	title: string;
	state: BackgroundTaskState;
	runs: number;
	progress?: { steps: number; activity?: string };
	blocked?: string[];
	createdAt: string;
	updatedAt: string;
	finishedAt?: string;
}

/** A task with what the side view needs: its thread as a transcript and how it ended. */
export interface BackgroundTaskDetail extends BackgroundTaskView {
	thread: TranscriptEntry[];
	result?: string;
	error?: string;
}
