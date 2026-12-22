/** Limit checks: rounds, wall time, tokens, context fractions. */
import type { Ending, Limit, RunState } from "./types";

// A turn's limits. Rounds with parallel tool calls are cheap, and a long tool phase that is
// getting somewhere should not be cut short; when the budget does run out the
// turn still answers — the no-tools call after the loop asks for the answer
// itself instead of leaving the person with the last round's preamble.
//
// A turn stops at whichever of three limits comes first: the round ceiling, a
// wall-clock budget for the whole turn, or a token budget (input plus output
// over the main model's rounds; each round re-sends the context, so this is
// what the turn costs). Constants, not settings.
export const MAX_TOOL_ROUNDS = 80;
/** The tool phase of one turn, from its start; matches the 20-minute per-round idle limit. */
export const MAX_TURN_MS = 20 * 60 * 1000;
export const MAX_TURN_TOKENS = 2_500_000;

/** Which limit ended a tool phase. */
export type TurnLimit = "rounds" | "time" | "tokens";

/**
 * What the model is told when the turn hit its limit. It goes to the model, not
 * the UI. It must never promise to continue: nothing runs after this answer
 * until the person sends another message.
 */
export function turnLimitInstruction(limit: TurnLimit): string {
	const what =
		limit === "rounds"
			? "its limit on tool rounds"
			: limit === "time"
				? "its time limit"
				: "its limit on work";
	return `[SYSTEM: This turn has reached ${what}, so no more tools can be used in it, and nothing will run after this reply until the person writes again. Answer the person now. Say that you stopped at the turn's limit, say exactly how far you got and what is still left to do, and tell them they can write "continue" to carry on from there. Do not say you will carry on or keep working on it in this reply; you will not.]`;
}

const CONTEXT_WARN_FRACTION = 0.85;
const CONTEXT_MAX_FRACTION = 0.95;
const FALLBACK_CONTEXT_WINDOW = 200_000;

/**
 * Where the context warning and the context stop sit, in tokens.
 *
 * Budget thresholds are fractions of the USABLE window: what remains after
 * reserving the completion allowance every request asks for. Without the
 * reservation, a large max_tokens lets a request exceed the window between
 * the 85% nudge and the 95% stop — an unrecoverable provider error instead
 * of a forced summary. The floor guards a degenerate reserve that would
 * leave no room to work at all.
 */
export function contextThresholds(
	contextLengthTokens: number | undefined,
	maxTokens: unknown
): { warnAt: number; maxAt: number } {
	const windowTokens = contextLengthTokens ?? FALLBACK_CONTEXT_WINDOW;
	const completionReserve = typeof maxTokens === "number" ? maxTokens : 0;
	const usableTokens = Math.max(windowTokens - completionReserve, Math.floor(windowTokens / 4));
	return {
		warnAt: Math.floor(usableTokens * CONTEXT_WARN_FRACTION),
		maxAt: Math.floor(usableTokens * CONTEXT_MAX_FRACTION),
	};
}

export const timeLimit = <U, R>(expired: () => boolean, end: Ending<U, R>): Limit<U, R> => ({
	reached: expired,
	end,
});

/** Cumulative tokens: what the run has cost. */
export const tokenBudget = <U, R>(max: number | undefined, end: Ending<U, R>): Limit<U, R> => ({
	reached: (state: RunState) => max !== undefined && state.spentTokens >= max,
	end,
});

/** The last request's size: how full the window is. */
export const contextFull = <U, R>(maxAt: number, end: Ending<U, R>): Limit<U, R> => ({
	reached: (state: RunState) => state.lastTokens >= maxAt,
	end,
});
