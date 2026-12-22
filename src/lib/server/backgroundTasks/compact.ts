/**
 * Keeping a task's thread to a size a model can carry on from (ADR 0143, `task_send`).
 *
 * A resumed task continues from its whole thread, and every `task_send` adds a run to it, so it
 * grows. When it is large, in two steps and only as far as needed:
 *
 * 1. the results of tool calls in older rounds are cut to their start (the answer that came out of
 *    them is in the thread already);
 * 2. if it is still large, the oldest rounds are replaced by one note, keeping the brief (the
 *    first message) and the most recent messages.
 *
 * A thread stays valid for the model API throughout: a tool message always follows the assistant
 * message that called it, and the cut never lands between them.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { COMPACTED_NOTE, COMPACTED_RESULT_MARK } from "#lib/server/subAgentTranscripts/notes.ts";

/** Characters of thread above which it is compacted (about 40k tokens). */
export const THREAD_MAX_CHARS = 160_000;
/** Messages at the end that step 1 leaves whole. */
const KEEP_RECENT = 12;
/** What a cut tool result keeps. */
const CUT_TO = 600;

const sizeOf = (thread: ChatCompletionMessageParam[]): number => JSON.stringify(thread).length;

const contentOf = (message: ChatCompletionMessageParam): string =>
	typeof message.content === "string" ? message.content : "";

/** Step 1: older tool results cut short. */
function cutOldResults(thread: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
	const boundary = Math.max(1, thread.length - KEEP_RECENT);
	return thread.map((message, index) => {
		if (index >= boundary || message.role !== "tool") return message;
		const text = contentOf(message);
		if (text.length <= CUT_TO) return message;
		return {
			...message,
			content: `${text.slice(0, CUT_TO)}${COMPACTED_RESULT_MARK}${text.length - CUT_TO} characters of an earlier result left out)`,
		};
	});
}

/** The index of the first message at or after `from` a thread may start from: never a tool result. */
function startAfter(thread: ChatCompletionMessageParam[], from: number): number {
	let at = from;
	while (at < thread.length && thread[at].role === "tool") at += 1;
	return at;
}

/**
 * The thread to continue from. Returns the same array when it is small enough. The first message
 * (the brief) is always kept.
 */
export function compactThread(
	thread: ChatCompletionMessageParam[],
	maxChars: number = THREAD_MAX_CHARS
): ChatCompletionMessageParam[] {
	if (thread.length === 0 || sizeOf(thread) <= maxChars) return thread;
	const cut = cutOldResults(thread);
	if (sizeOf(cut) <= maxChars) return cut;

	// Step 2: keep the brief and as many of the latest messages as fit, from a message boundary.
	const [brief, ...rest] = cut;
	const note: ChatCompletionMessageParam = {
		role: "user",
		content: COMPACTED_NOTE,
	};
	let keepFrom = Math.max(0, rest.length - KEEP_RECENT);
	let kept = rest.slice(startAfter(rest, keepFrom));
	// Fewer and fewer of the latest messages until it fits; the last message always stays.
	while (sizeOf([brief, note, ...kept]) > maxChars && keepFrom < rest.length - 1) {
		keepFrom += 1;
		kept = rest.slice(startAfter(rest, keepFrom));
	}
	if (kept.length === 0) kept = rest.slice(-1);
	// A kept message that is a lone tool result would have no call before it: drop its start.
	const droppedSomething = kept.length < rest.length;
	return droppedSomething ? [brief, note, ...kept] : [brief, ...kept];
}
