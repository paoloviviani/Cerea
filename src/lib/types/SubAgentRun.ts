import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Conversation } from "./Conversation";
import type { MessageSubAgentUpdate } from "./MessageUpdate";
import type { Timestamps } from "./Timestamps";

/** One tool call a sub-agent made, as the loop hands it to the executor. */
export interface PausedCall {
	id: string;
	name: string;
	arguments: string;
}

/**
 * Everything a sub-agent's loop needs to carry on from the point it stopped to ask the person
 * (ADR 0147): plain JSON, because it lives in the database while the turn is parked and may be
 * picked up by another process, hours later.
 */
export interface PausedNestedRun {
	/**
	 * What the run's own tools keep (page reads used, pages that failed), by tool name. Optional:
	 * a run paused before it existed starts these from zero.
	 */
	toolState?: Record<string, unknown>;
	/** The thread so far, without the system message. The last message is the assistant's round of calls. */
	thread: ChatCompletionMessageParam[];
	/** The round (0-based) the calls belong to. */
	iteration: number;
	totalTokens: number;
	spentTokens: number;
	warned: boolean;
	repetitionNudged: boolean;
	lengthCutRetries: number;
	/** Retries spent on tool calls cut off or written as text. Absent: none yet. */
	truncatedCallRetries?: number;
	leakedMarkupRetries?: number;
	/** A final reply asked for again, returned if the run gets no further. */
	keptAnswer?: string;
	/** The cut retries spent when `keptAnswer` was kept. */
	keptAnswerCuts?: number;
	/** Repeat counts of every call so far, for the repetition check. */
	callCounts: Array<[string, number]>;
	/** Milliseconds the run has been working, not waiting: the run's own deadline counts these only. */
	activeMs: number;
	round: {
		/** Tool messages already settled this round (refusals, calls that ran). */
		done: ChatCompletionMessageParam[];
		/** Calls still to run, in order; the first is the one asked about. */
		waiting: PausedCall[];
		/** How many times each call of the round has been made, for the call log. */
		repeatCounts: Array<[string, number]>;
	};
}

/** What the card tracks, so a run resumed elsewhere carries on the same card. */
export interface PausedCard {
	title: string;
	model: string;
	preset?: "research";
	steps: MessageSubAgentUpdate["steps"];
	/** Which step each call id is, so its outcome lands on the right line. */
	stepIndex: Array<[string, number]>;
	fetched: string[];
	blocked: string[];
}

/**
 * A `delegate` or `research` run paused on a call the person has to approve (ADR 0147). The card
 * for that call opens in the parent turn, which parks; the answer is recorded here and the run
 * carries on when the turn resumes. A row exists only while the run is paused or being resumed.
 */
export interface SubAgentRun extends Timestamps {
	_id: ObjectId;
	runId: string;
	conversationId: Conversation["_id"];
	/** The assistant message the parent turn writes into. */
	messageId: string;
	generationId?: string;
	userId?: OwnerKey;
	sessionId?: string;
	/** The parent's `delegate` or `research` call this run answers. */
	toolUuid: string;
	toolCallId: string;
	tool: "delegate" | "research";
	/** What the run was started with, to rebuild its brief and limits. */
	params: {
		title: string;
		/** The tools it may use. */
		allowed: string[];
		/** The model it was asked to use, when not the conversation's. */
		model?: string;
		/** Left out because sub-agents cannot use them, to say so in the answer. */
		dropped?: string[];
	};
	/**
	 * `waiting`: paused, the ask is open or queued. `answered`: the person decided; the run is to
	 * carry on. `running`: being resumed (a claim with `takenAt`). `done`: finished.
	 * `abandoned`: the turn was stopped, or the run could not carry on.
	 */
	status: "waiting" | "answered" | "running" | "done" | "abandoned";
	/** The call asked about. */
	ask: {
		tool: string;
		args: Record<string, unknown>;
		mcp?: { server: string; toolName: string };
	};
	/** The open prompt, once there is one; a run queued behind another's has none yet. */
	elicitationId?: string;
	decision?: { allow: boolean };
	takenAt?: Date;
	paused: PausedNestedRun;
	card: PausedCard;
}
