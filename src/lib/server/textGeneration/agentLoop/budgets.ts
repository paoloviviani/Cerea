/** Limit checks: rounds, wall time, tokens, context fractions. */
import type { Ending, Limit, RunState } from "./types";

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
