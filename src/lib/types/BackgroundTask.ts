import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey.ts";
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

export interface BackgroundTask extends Timestamps {
	_id: ObjectId;
	/** Owner. Every read and write is scoped by it. */
	userId: OwnerKey;
	conversationId: ObjectId;
	/** The assistant message the task was started in: the branch the result is reported to. */
	originMessageId?: string;
	/**
	 * The `sessionId` of the app the task is held to (ADR 0169): its runs, and the turn their end
	 * starts, get a token only while that sign-in lasts. The app that started it, or on a task the
	 * web started the app that last prompted it; absent when the web did.
	 */
	appSession?: string;
	/** An app started it: it stays held to that app, whoever prompts it later. */
	appStarted?: true;
	title: string;
	/** The brief the first run started from. */
	task: string;
	/** The catalogue model the task runs on; absent means the conversation's own at that time. */
	model?: string;
	/** `research`: the web research agent's prompt; absent is a general sub-agent. */
	preset?: "research";
	/** The tools it may use: names of the server-side tools and connector tools it was started with. */
	tools: string[];
	state: BackgroundTaskState;
	/** The last run's answer (the partial one on `needs_user`). */
	result?: string;
	/** Why the last run failed, in words the model and the user can read. */
	error?: string;
	/** Tools a run was refused for want of the user's approval. */
	blocked?: string[];
	/** The names that were Cerea's own tools in every run so far: how the thread's calls are worded. */
	builtins?: string[];
	/** The sub-agent's own messages, without its system message. */
	thread: ChatCompletionMessageParam[];
	/** Runs so far: the first, then one per `task_send`. */
	runs: number;
	/** The live run: only it may write the task's outcome. */
	runId?: string;
	heartbeatAt?: Date;
	/** Messages sent to a running task, taken at its next round. */
	pending?: string[];
	/** The app that sent the last of them: it becomes `appSession` when they are taken up. */
	pendingAppSession?: string;
	progress?: { steps: number; activity?: string };
	finishedAt?: Date;
	/** When the owner archived it: out of the list, restorable. A new run brings it back. */
	archivedAt?: Date;
	/** The uuid of the sub-agent's call it was moved from ("Continue in background"). */
	movedFrom?: string;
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
	archived?: true;
	/** The uuid of the card it was moved from. */
	movedFrom?: string;
}

/** A task with what the side view needs: its thread as a transcript and how it ended. */
export interface BackgroundTaskDetail extends BackgroundTaskView {
	thread: TranscriptEntry[];
	result?: string;
	error?: string;
}
