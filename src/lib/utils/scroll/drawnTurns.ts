/**
 * Which turns of a long chat are drawn (mounted): the newest ones, and older
 * ones as the reader goes up. Every message stays in memory; this is only
 * about rendering. The unit is the whole turn.
 */

import type { Message } from "#lib/types/Message.ts";
import {
	isMessageCodeExecutionRequestUpdate,
	isMessageCodeExecutionResolvedUpdate,
	isMessageElicitationRequestUpdate,
	isMessageElicitationResolvedUpdate,
} from "#lib/utils/messageUpdates.ts";

/** How many messages the first window holds at least, and each reveal adds. */
export const DRAW_BATCH_MESSAGES = 40;

export interface DrawnTurn {
	/** The id of the turn's first message. */
	key: string;
	messages: Message[];
}

/** The start of a batch of whole turns that ends just before turn `end`. */
export function batchStart(turns: DrawnTurn[], end: number): number {
	let start = Math.min(end, turns.length);
	let messages = 0;
	while (start > 0 && messages < DRAW_BATCH_MESSAGES) {
		messages += turns[--start].messages.length;
	}
	return start;
}

/**
 * Whether the message holds a card that has to be mounted to work: a question
 * or approval nobody has answered (the server records a resolution even when
 * nobody did), or a run this page has to carry out. No clock is read, so the
 * server and the browser agree.
 */
export function holdsOpenAsk(message: Message): boolean {
	const open = new Set<string>();
	for (const update of message.updates ?? []) {
		if (isMessageElicitationRequestUpdate(update)) {
			open.add(update.request.elicitationId);
		} else if (isMessageElicitationResolvedUpdate(update)) {
			open.delete(update.elicitationId);
		} else if (isMessageCodeExecutionRequestUpdate(update)) {
			if (update.runner !== "server") open.add(update.executionId);
		} else if (isMessageCodeExecutionResolvedUpdate(update)) {
			open.delete(update.executionId);
		}
	}
	return open.size > 0;
}

/** The oldest turn before `end` that is still waiting for the user, else `end`. */
export function openAskBefore(turns: DrawnTurn[], end: number): number {
	for (let i = 0; i < end; i++) {
		if (turns[i].messages.some(holdsOpenAsk)) return i;
	}
	return end;
}

/** The first turn of the initial window: one batch from the end, or further
 * back to the oldest turn still waiting for the user. */
export function initialStart(turns: DrawnTurn[]): number {
	return openAskBefore(turns, batchStart(turns, turns.length));
}

/** What has to be remembered between two looks at the transcript. */
export interface DrawnWindow {
	conversationKey: string | undefined;
	/** Index of the first drawn turn, counted from the start of the transcript. */
	start: number;
	/** Keys that tell whether a later list is still the same transcript. */
	anchorKeys: string[];
	/** The first drawn message and the list's length, to recognise the same
	 * transcript under new ids. */
	sample: string;
}

const sampleOf = (turns: DrawnTurn[], start: number): string => {
	const first = turns[start]?.messages[0];
	const count = turns.reduce((n, turn) => n + turn.messages.length, 0);
	return first ? `${count}\n${first.from}\n${first.content}` : "";
};

/**
 * The window for the transcript as it is now. It starts over for another
 * conversation: a new key, or a list that shares nothing with the last one (the
 * key and the messages can change one after the other). Otherwise the start
 * stays, so new turns never un-draw old ones, and a shorter path mounts nothing
 * above the reader here: the column draws more through its anchored path when
 * the window is left too short or a card waits above it. Only a list that no
 * longer reaches the start gets the initial window again.
 *
 * `sameTranscript` says the caller knows the list was switched within one
 * conversation (a branch), even if no turn is shared.
 */
export function drawnWindow(
	previous: DrawnWindow | undefined,
	conversationKey: string | undefined,
	turns: DrawnTurn[],
	sameTranscript = false
): DrawnWindow {
	let kept = Infinity;
	if (previous && previous.conversationKey === conversationKey && previous.anchorKeys.length) {
		const same =
			sameTranscript ||
			turns.some((turn) => previous.anchorKeys.includes(turn.key)) ||
			sampleOf(turns, previous.start) === previous.sample;
		if (same) kept = previous.start;
	}
	return windowAt(conversationKey, turns, kept < turns.length ? kept : initialStart(turns));
}

/** The window that starts at turn `start`. */
export function windowAt(
	conversationKey: string | undefined,
	turns: DrawnTurn[],
	start: number
): DrawnWindow {
	const anchorKeys = [turns[0]?.key, turns[start]?.key].filter((key) => key !== undefined);
	return { conversationKey, start, anchorKeys, sample: sampleOf(turns, start) };
}
