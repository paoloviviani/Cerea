/**
 * Auto for the chat's tools (ADR 0147): the administrator's choice of the chat's second option
 * (Allow or Auto), and what a review of one tool call says. The reviewer is the agents' decision-model
 * reviewer (ADR 0107), configured here by the administrator for the whole deployment.
 */

/** The chat's second option, as one deployment offers it. Never both. */
export type ChatSecondOption = "allow" | "auto";

export interface ChatToolAutoConfig {
	/** What the chat's second option is: Allow (every call runs) or Auto (a decision model reviews). */
	mode: ChatSecondOption;
	/** A gateway model of `kind: decision`; null while none is chosen. */
	decisionModelId: string | null;
	/** Allow at or above this probability (0.50 to 0.99). */
	threshold: number;
	/** The policy text inside the fixed frame; empty means the default. */
	instructions: string;
}

/**
 * What the reviewer is told besides the call (ADR 0156), already rendered and budgeted by
 * `review/context.ts`. Each part is `null` when it could not be built; the frame then says so.
 */
export interface ReviewContext {
	/** Part 1, trusted: the user's own messages (first and most recent, with dates). */
	userWords: string | null;
	/**
	 * `userWords` is empty because the user's messages could not be read or identified in time,
	 * not because none of them matched. The frame says which.
	 */
	userWordsUnread?: boolean;
	/**
	 * True only when `userWords` holds everything the user wrote, complete: then a request in it may
	 * count (`frame.ts`). False, or absent, whenever something of theirs may be missing.
	 */
	requestsKnown?: boolean;
	/** Trusted and computed: how often the reviewed command already ran; absent when it never did. */
	repeated?: string | null;
	/** Part 4, trusted and computed: where the call's outbound targets came from. */
	targets: string | null;
	/** Parts 2 and 3, untrusted: the run's earlier calls with source labels, the agent's own line. */
	agentDid: string | null;
	/** Part 2, untrusted: prompts a model wrote (delegating prompts), labelled by writer. */
	modelPrompts: string | null;
}

/** One writing tool call, as the reviewer is asked about it. */
export interface ToolReviewAsk {
	/** `server:tool` for a connector, the builtin's name otherwise. */
	tool: string;
	args: Record<string, unknown>;
	/** What the user asked and what the run did so far; absent where the caller holds no history. */
	context?: ReviewContext;
	/** A current gateway token for the review, where the run may have outlasted the turn's. */
	freshToken?: (held: string) => Promise<string>;
}

/** What a review decided: let it run, or send it to the person as a card. Never a refusal. */
export type ToolReview = { allow: true; reason: string } | { allow: false; reason: string };

/** What a turn (and the sub-agents and tasks it starts) asks before a card opens. */
export interface ToolReviewer {
	review(ask: ToolReviewAsk, signal?: AbortSignal): Promise<ToolReview>;
}
