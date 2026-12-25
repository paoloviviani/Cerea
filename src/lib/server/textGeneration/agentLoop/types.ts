/**
 * The policy of one kind of run, and the state the engine keeps for it (ADR 0164).
 *
 * The engine (`engine.ts`) owns the thread, the round order, the retry counters, the model call's
 * retries, running the calls and the last call without tools. A policy is everything that differs
 * between callers. Nothing here knows about conversations, cards or the database.
 *
 * `U` is what the run yields to its caller while it works, `R` what it returns, `K` whatever the
 * policy keeps about one round of calls (the engine never looks inside it).
 */
import type {
	ChatCompletionMessageFunctionToolCall,
	ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { LoopTools } from "#lib/server/runTools/loopTools.ts";
import type {
	ExecuteToolCallsParams,
	NormalizedToolCall,
	ToolExecutionEvent,
} from "../mcp/toolInvocation";
import type { ModelReader, ModelReply } from "./modelCall";

/**
 * A hook's answer: a value, a promise of one, or a generator that yields updates on the way. A run
 * that yields nothing uses plain functions.
 */
export type Yielding<U, T> = T | Promise<T> | AsyncGenerator<U, T>;

/** What the engine counts for a run. Read-only to a policy. */
export interface RunState {
	/** The round under way, from 0; a resumed run starts at the round it paused in. */
	readonly round: number;
	/** The size of the last request and reply, as `accounting.tokens` read it. */
	readonly lastTokens: number;
	/** The sum of `lastTokens` over every round. */
	readonly spentTokens: number;
	/** Rounds that ran calls so far (not counting before a resume). */
	readonly roundsWithCalls: number;
	/** Names of the nudges already added. */
	readonly nudged: ReadonlySet<string>;
	/** How many times each repair has acted, by name. */
	readonly repairs: ReadonlyMap<string, number>;
}

/**
 * The last call without tools, when a limit is hit or a repair asks for it, and what comes of it.
 */
export interface Ending<U, R> {
	/** Log and report why the run is wrapping up. */
	announce?(state: RunState): void;
	/** Added to the thread as a user message before the call. */
	instruction: string;
	/** Whether the reply is an answer. Default: not empty. */
	usable?(text: string, finishReason?: string | null): boolean;
	answered(text: string): Yielding<U, R>;
	/** The reply was not usable (no `failure`), or the request itself failed. */
	unanswered(failure?: { error: unknown }): Yielding<U, R>;
}

export interface Limit<U, R> {
	/** `messages` is the thread as the next round would take it. */
	reached(state: RunState, messages: ChatCompletionMessageParam[]): boolean;
	end: Ending<U, R>;
}

/** A user message the engine adds once per run, when `due`. */
export interface Nudge<A> {
	name: string;
	due(input: A): boolean;
	message: string;
	log?(input: A): void;
}

export interface RepairInput {
	reply: ModelReply;
	state: RunState;
	/** Repairs that wanted to act again after their last attempt, in this round. */
	exhausted: ReadonlySet<string>;
}

export type RepairVerdict<U, R> =
	| { kind: "none" }
	/** Add these messages and ask again. */
	| { kind: "retry"; append: ChatCompletionMessageParam[]; log?(attempt: number): void }
	/** Treat these as the round's calls (a call recovered from the reply). */
	| { kind: "calls"; calls: ChatCompletionMessageFunctionToolCall[]; log?(attempt: number): void }
	| { kind: "answerWithoutTools"; end: Ending<U, R> };

/** One fix for a bad reply. The engine counts its retries and calls and holds them to `max`. */
export interface Repair<U, R> {
	name: string;
	/** Most times it may act in a run; absent means no limit of its own. */
	max?: number;
	/** Once over `max`, the reply's calls are not run (they are known to be broken). */
	discardsCallsWhenExhausted?: boolean;
	/** Told when it wanted to act again after its last attempt, for its log. */
	onExhausted?(state: RunState): void;
	detect(input: RepairInput): RepairVerdict<U, R>;
}

/** Runs calls through the policy's `calls.tools`. `watch` sees every event, and may end the run. */
export type ExecuteCalls<U, R> = (
	params: ExecuteToolCallsParams,
	watch?: (event: ToolExecutionEvent) => Generator<U, { ended: R } | undefined>
) => AsyncGenerator<
	U,
	{
		summary?: Extract<ToolExecutionEvent, { type: "complete" }>["summary"];
		ended?: { ended: R };
	}
>;

/**
 * How a round of calls came out: the messages to add after the assistant's, or the end of the run
 * (parked on a question, or stopped), in which case nothing more is added or saved.
 */
export type Settled<R> =
	| {
			messages: ChatCompletionMessageParam[];
			/** Replaces the engine's thread before `messages` are added (older pictures dropped). */
			thread?: ChatCompletionMessageParam[];
	  }
	| { ended: R };

/**
 * What comes of a request that failed for good. `retry` sends it once more with this thread, which
 * replaces the engine's; if that fails too, its error is thrown (a round) or the last call is
 * unanswered, unless `again` answers a round's second error with an ending. `result` and `end` are
 * read only for a round's call.
 */
export type ModelFailure<U, R> =
	| { result: R }
	| { end: Ending<U, R> }
	| {
			retry: ChatCompletionMessageParam[];
			again?(error: unknown): Ending<U, R> | undefined;
	  };

export interface AgentLoopPolicy<U, R, K> {
	/** The thread and where it is kept. */
	thread: {
		initial: ChatCompletionMessageParam[];
		/** Messages sent to the run while it works, added as user messages at the start of a round. */
		steering?(): Promise<string[]>;
		/** Given the whole thread at the start, after steering and after each round. */
		save?(messages: ChatCompletionMessageParam[]): Promise<void>;
	};
	/** A round kept from an earlier run (parked), with the counters as they were. */
	resume?: {
		round: number;
		kept: K;
		lastTokens: number;
		spentTokens: number;
		nudged: string[];
		repairs: Array<[string, number]>;
	};
	/** Called once, after the thread is first saved (a resumed run too): start the run's clock. */
	started?(): void;
	abort: {
		/** Checked at the start of each round: a value ends the run with it. */
		stopped(state: RunState): R | undefined;
		/** The same, after a model call. */
		afterReply?(): R | undefined;
	};
	/** Ends a run early, between rounds, to make way for something else (ADR 0172). */
	makeWay?: {
		/** The run carries on a reply that has already done something: a parked call resumed. */
		resumed?: boolean;
		/**
		 * Asked at the start of a round, after `abort.stopped`, only right after a round of this run
		 * ran calls, or once as a `resumed` run starts: a value ends the run with it.
		 */
		due(state: RunState, messages: ChatCompletionMessageParam[]): Promise<R | undefined>;
	};
	budgets: {
		/** At most this many rounds; the run then ends through `end`. */
		rounds?: { max: number; end: Ending<U, R> };
		/** Checked in order at the start of each round. */
		limits: Array<Limit<U, R>>;
		/** Added before a model call. */
		nudges: Array<Nudge<RunState>>;
		/** Added after a round of calls. */
		roundNudges: Array<Nudge<{ kept: K; state: RunState }>>;
	};
	model: {
		/** What stops a round's call, or the last call without tools. Read at each call. */
		signal(call: "round" | "last"): AbortSignal | undefined;
		/**
		 * Send one request. Retried on upstream trouble. Only this is covered by `failed`; what the
		 * reader throws is thrown by a round, and leaves the last call unanswered.
		 */
		open(input: {
			messages: ChatCompletionMessageParam[];
			withTools: boolean;
			signal: AbortSignal | undefined;
			state: RunState;
		}): Promise<ModelReader<U>>;
		onBackoff(info: {
			attempt: number;
			delayMs: number;
			err: unknown;
			round: number;
			call: "round" | "last";
		}): void;
		/**
		 * A request failed for good. A round then ends with a result or through the last call, or is
		 * sent again. For the last call only `retry` is read; anything else, or a throw, leaves it
		 * unanswered. `messages` is the thread that was sent.
		 */
		failed(
			err: unknown,
			state: RunState,
			at: { call: "round" | "last"; messages: ChatCompletionMessageParam[] }
		): Yielding<U, ModelFailure<U, R>>;
		/** Complete a reply's calls before the assistant message is built from them. */
		recoverCalls?(input: {
			reply: ModelReply;
			calls: ChatCompletionMessageFunctionToolCall[];
			state: RunState;
			messages: ChatCompletionMessageParam[];
		}): Yielding<U, ChatCompletionMessageFunctionToolCall[]>;
		/** The assistant message that carries a round's calls. */
		assistantMessage(
			reply: ModelReply,
			calls: ChatCompletionMessageFunctionToolCall[]
		): ChatCompletionMessageParam;
	};
	accounting: {
		tokens(reply: ModelReply, messages: ChatCompletionMessageParam[]): number;
	};
	/** Applied in order to each reply. */
	repairs: Array<Repair<U, R>>;
	/**
	 * A reply with no calls to run that no repair took: the run's end. `exhausted` as in
	 * `RepairInput`.
	 */
	finish(reply: ModelReply, state: RunState, exhausted: ReadonlySet<string>): Yielding<U, R>;
	/** Tools, approvals and guards. */
	calls: {
		/** What runs a round's calls: the run's grant, then `executeToolCalls`. */
		tools: LoopTools;
		/** Sort a round's calls; the assistant message is already in `thread`. */
		open(input: {
			reply: ModelReply;
			calls: ChatCompletionMessageFunctionToolCall[];
			thread: ChatCompletionMessageParam[];
			state: RunState;
		}): Yielding<U, K>;
		/** Run them. Also called for a kept round on resume. */
		settle(input: {
			kept: K;
			thread: ChatCompletionMessageParam[];
			state: RunState;
			execute: ExecuteCalls<U, R>;
		}): Yielding<U, Settled<R>>;
		/**
		 * A round is in the thread: its calls (none for a resumed round) and the messages that answer
		 * them.
		 */
		finished?(calls: NormalizedToolCall[], messages: ChatCompletionMessageParam[]): void;
	};
}
