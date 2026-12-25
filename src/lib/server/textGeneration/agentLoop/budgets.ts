/** Limit checks: rounds, wall time, context fractions; a turn also counts its tokens. */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { CallReport } from "#lib/server/turnStats.ts";
import type { Ending, Limit, RunState } from "./types";

// A turn's limits. Rounds with parallel tool calls are cheap, and a long tool phase that is
// getting somewhere should not be cut short; when the budget does run out the
// turn still answers — the no-tools call after the loop asks for the answer
// itself instead of leaving the person with the last round's preamble.
//
// A turn stops at whichever limit comes first: the round ceiling, a
// wall-clock budget for the whole turn, a token budget (`turnWork`: about what
// the turn costs) or, when the model's window is known, a nearly full context
// window. Constants, not settings.
export const MAX_TOOL_ROUNDS = 80;
/** The tool phase of one turn, from its start; matches the 20-minute per-round idle limit. */
export const MAX_TURN_MS = 20 * 60 * 1000;
export const MAX_TURN_TOKENS = 2_500_000;
/** What a token the provider read from its cache counts: about what cached input is billed at. */
export const CACHED_TOKEN_WEIGHT = 0.1;
/**
 * What a token sent again counts when no cache is reported for it. Such a token may be billed in
 * full, so this is what bounds the cost of a turn without caching: at most four times the budget.
 */
export const RESENT_TOKEN_WEIGHT = 0.25;

/**
 * What the main model's calls of a turn, in order, count towards `MAX_TURN_TOKENS`.
 *
 * Every round sends the whole chat again. Counted in full, that alone ends the turn of a long chat
 * after a few rounds, however little it did. So only what is new counts in full: the output, and the
 * input beyond what the call before it sent and got back (all of it on the first call).
 */
export function turnWork(calls: readonly CallReport[]): number {
	let work = 0;
	let sentBefore = 0;
	for (const { inputTokens, cachedInputTokens = 0, outputTokens = 0 } of calls) {
		work += outputTokens;
		// A call that failed or reported nothing says nothing about what was sent before.
		if (inputTokens === undefined) continue;
		const cached = Math.min(cachedInputTokens, inputTokens);
		const resent = Math.max(0, Math.min(inputTokens, sentBefore) - cached);
		const fresh = inputTokens - cached - resent;
		work += cached * CACHED_TOKEN_WEIGHT + resent * RESENT_TOKEN_WEIGHT + fresh;
		sentBefore = inputTokens + outputTokens;
	}
	return Math.round(work);
}

/** Which limit ended a tool phase. */
export type TurnLimit = "rounds" | "time" | "tokens" | "context";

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
				: limit === "tokens"
					? "its limit on work"
					: "its limit on working memory: your context window is full";
	// What was read in this turn may not be replayed in full on "continue".
	const keep =
		limit === "context"
			? " Write down in this reply every finding, name, id and number needed to carry on, since the tool results may not be available later."
			: "";
	return `[SYSTEM: This turn has reached ${what}, so no more tools can be used in it, and nothing will run after this reply until the person writes again. Answer the person now. Say that you stopped at the turn's limit, say exactly how far you got and what is still left to do, and tell them they can write "continue" to carry on from there. Do not say you will carry on or keep working on it in this reply; you will not.${keep}]`;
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

/** The last request's size: how full the window is. */
export const contextFull = <U, R>(maxAt: number, end: Ending<U, R>): Limit<U, R> => ({
	reached: (state: RunState) => state.lastTokens >= maxAt,
	end,
});

/** What a picture costs in the estimate, whatever its bytes: its base64 length says nothing. */
const PICTURE_TOKENS = 1_000;

/**
 * A rough size of messages in tokens, for what no provider has counted yet: four characters a
 * token, and a flat figure for each part that is not text.
 */
export function estimateTokens(messages: ReadonlyArray<ChatCompletionMessageParam>): number {
	let characters = 0;
	let pictures = 0;
	for (const message of messages) {
		const { content } = message;
		if (typeof content === "string") characters += content.length;
		else {
			for (const part of content ?? []) {
				if (part.type === "text") characters += part.text.length;
				else pictures += 1;
			}
		}
		if (message.role !== "assistant") continue;
		characters += (message as { reasoning_content?: string }).reasoning_content?.length ?? 0;
		for (const call of message.tool_calls ?? []) {
			if (call.type === "custom") continue;
			characters += call.function.name.length + call.function.arguments.length;
		}
	}
	return Math.ceil(characters / 4) + pictures * PICTURE_TOKENS;
}

/** What the tool definitions of a request add to the estimate. */
export function toolDefinitionTokens(tools: ReadonlyArray<unknown> | undefined): number {
	return tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0;
}

/** What `estimateTokens` misses of `characters` of dense text, at 2.5 characters a token. */
export const denseExtraTokens = (characters: number) =>
	Math.ceil(characters / DENSE_CHARS_PER_TOKEN - characters / 4);

export const DENSE_CHARS_PER_TOKEN = 2.5;

/** The part of the window kept for the answer that ends a turn whose context is full. */
export const answerAllowance = (windowTokens: number) =>
	Math.min(4096, Math.floor(windowTokens / 8));

/** Whether a request the provider refused may have been refused for its size. */
export const mayBeTooLarge = (size: number, maxTokens: number | undefined, windowTokens: number) =>
	size + (maxTokens ?? 0) > windowTokens || size >= windowTokens * 0.6;

/**
 * The largest length, at least `floor`, to which all texts over it can be cut so that together they
 * hold in `budget` characters. A cut text takes `overhead` more, for the mark that says so.
 */
export function commonCap(
	lengths: readonly number[],
	budget: number,
	floor: number,
	overhead: number
): number {
	let low = floor;
	let high = Math.max(floor, ...lengths);
	while (low < high) {
		const cap = Math.ceil((low + high) / 2);
		const total = lengths.reduce((sum, length) => sum + Math.min(length, cap + overhead), 0);
		if (total <= budget) low = cap;
		else high = cap - 1;
	}
	return low;
}

/**
 * The token limits a request carries, lowered to what a request of `size` leaves of the window
 * (1,024 at least). Never raised, and none is added.
 */
export function loweredTokenLimits(
	base: object,
	size: number,
	windowTokens: number
): Record<string, number> {
	const left = Math.max(1024, Math.floor(windowTokens - size) - 256);
	return Object.fromEntries(
		["max_tokens", "max_completion_tokens", "max_new_tokens"].flatMap((key) => {
			const configured = (base as Record<string, unknown>)[key];
			return typeof configured === "number" ? [[key, Math.min(configured, left)]] : [];
		})
	);
}
