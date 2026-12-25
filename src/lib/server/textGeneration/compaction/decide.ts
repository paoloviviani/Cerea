/**
 * When a long chat is summarised for the model, and what the summary covers (ADR 0171,
 * docs/dev/chat-compaction.md). Pure: no I/O, no configuration.
 *
 * Sizes are tokens. Where the provider did not report a figure they are estimated at
 * CHARS_PER_TOKEN characters a token, and one token for each character of Chinese, Japanese, Korean
 * and the like. That is more than ordinary prose takes, so a wrong estimate usually summarises a
 * little early; dense data can still take more.
 */
import type { Message, MessageFile } from "#lib/types/Message.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import {
	MessageToolUpdateType,
	type MessageToolUpdate,
	MessageUpdateStatus,
	MessageUpdateType,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { withoutNestedToolUpdates } from "#lib/utils/nestedToolCalls.ts";
import { stripThink } from "#lib/utils/stripThink.ts";
import { isTextFile, PROSE_SAMPLE_TAIL_CHARS, SAMPLE_HEAD_CHARS } from "../utils/largeContent";

export const CHARS_PER_TOKEN = 3;
const WIDE = /[\u2E80-\uFFFF]/g;
/** The length of a text in characters of CHARS_PER_TOKEN a token: a wide one is a token of its own. */
export function weightedLength(text: string): number {
	return text.length + (CHARS_PER_TOKEN - 1) * (text.match(WIDE)?.length ?? 0);
}

/** What one image is counted as. */
export const IMAGE_TOKENS = 1_000;
/** Tool schemas and the like, on top of the preprompt, when nothing was measured. */
export const TOOL_OVERHEAD_TOKENS = 4_000;
/** The most recent messages kept whole, as a share of the threshold. */
export const KEEP_SHARE = 0.25;
/** A compaction that would cover less than this share of the threshold is not worth making. */
export const MIN_NEW_SHARE = 0.1;

/** After a summary failed, this many answers of the branch go by before the next try. */
export const FAILED_WAIT_ANSWERS = 3;

const DEFAULT_MAX_OUTPUT = 4_096;
const SAFETY_TOKENS = 1_000;
/** The note a large text file is replaced by, beside its sample. */
const LARGE_NOTE_CHARS = 1_000;

/**
 * The size at which a chat is summarised: `percent` of the window, never so close to the window
 * that the reply does not fit, and never under a quarter of it.
 */
export function usableTokens(
	window: number,
	maxOutput: number | undefined,
	percent: number
): number {
	const room = window - (maxOutput ?? DEFAULT_MAX_OUTPUT) - SAFETY_TOKENS;
	return Math.floor(Math.max(window / 4, Math.min((percent / 100) * window, room)));
}

/**
 * The index of the last message a stored summary stands for, or -1. A boundary only counts when a
 * user message follows it, since the request could not start with one otherwise: an earlier one is
 * used then, or the full history sent.
 */
export function compactionBoundary(
	messages: ReadonlyArray<Pick<Message, "from" | "compaction">>
): number {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i].compaction && messages[i + 1]?.from === "user") return i;
	}
	return -1;
}

function fileChars(file: MessageFile): number {
	if (!isTextFile(file)) return 0;
	if (file.largeAsFile) return SAMPLE_HEAD_CHARS + PROSE_SAMPLE_TAIL_CHARS + LARGE_NOTE_CHARS;
	return weightedLength(Buffer.from(file.value, "base64").toString("utf-8"));
}

/** The size of what one call gave back; nothing for an update that is no outcome. */
function outcomeChars(update: MessageToolUpdate): number {
	if (update.subtype === MessageToolUpdateType.Error) return weightedLength(update.message);
	if (update.subtype !== MessageToolUpdateType.Result) return 0;
	const { result } = update;
	if (result.status !== ToolResultStatus.Success) return weightedLength(result.message);
	const first = result.outputs[0];
	return weightedLength(typeof first?.text === "string" ? first.text : JSON.stringify(first ?? ""));
}

/** The results of a reply's last round of calls, in tokens. */
function lastRoundTokens(updates: Message["updates"]): number {
	let chars = 0;
	let answered = false;
	for (const update of withoutNestedToolUpdates(updates ?? [])) {
		if (update.type !== MessageUpdateType.Tool) continue;
		if (update.subtype !== MessageToolUpdateType.Call) {
			chars += outcomeChars(update);
			answered = true;
		} else if (answered) {
			chars = 0;
			answered = false;
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** One preprocessed message, as it will be sent, in tokens; `echo`: with its reasoning. */
export function estimateMessage(message: EndpointMessage, echo = true): number {
	const visible = stripThink(message.content);
	let chars = weightedLength(visible);
	// A round's reasoning is stored with its call and, in part, on the message too: the larger counts.
	let roundReasoning = 0;
	let images = 0;
	for (const file of message.files ?? []) {
		if (message.from === "user" && file.mime.startsWith("image/")) images += 1;
		else if (message.from === "user") chars += fileChars(file);
	}
	if (message.from === "assistant") {
		for (const update of withoutNestedToolUpdates(message.updates ?? [])) {
			if (update.type !== MessageUpdateType.Tool) continue;
			if (update.subtype === MessageToolUpdateType.Call) {
				chars += weightedLength(
					update.argumentsRaw ?? JSON.stringify(update.call.parameters ?? {})
				);
				roundReasoning += weightedLength(update.reasoning ?? "");
			} else {
				chars += outcomeChars(update);
			}
		}
		if (echo) {
			const stored =
				weightedLength(message.reasoning ?? "") +
				Math.max(0, weightedLength(message.content) - weightedLength(visible));
			chars += Math.max(stored, roundReasoning);
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

const estimateAll = (messages: EndpointMessage[], echo: boolean) =>
	messages.reduce((total, message) => total + estimateMessage(message, echo), 0);

/**
 * How large the next request will be, for the branch after its last summary. `messages` are the
 * preprocessed ones, artifact operations already stubbed.
 *
 * Measured only when the latest answer is complete and carries what the provider counted at its
 * end: that plus the new message. A figure from before the summary was made counts nothing: it is
 * of the history the summary replaced. In every other case (an answer that was stopped or failed, is
 * being resumed or has no figure) the size is estimated with the prompt and tools added, and is at least
 * what any figure says: tool results may have come after it, so it is only a lower bound.
 */
export function measure(
	messages: EndpointMessage[],
	options: { prepromptChars?: number; extraChars?: number; echoReasoning?: boolean } = {}
): { tokens: number; measured: boolean } {
	const echo = options.echoReasoning ?? true;
	const boundary = compactionBoundary(messages);
	const compaction = boundary === -1 ? undefined : messages[boundary].compaction;
	let atLeast = 0;
	let latest = true;
	for (let i = messages.length - 1; i > boundary; i -= 1) {
		const { from, stats, interrupted, updates, madeWay } = messages[i];
		if (from !== "assistant") continue;
		const failed = updates?.some(
			(u) => u.type === MessageUpdateType.Status && u.status === MessageUpdateStatus.Error
		);
		const complete = !interrupted && !failed && i !== messages.length - 1;
		if (stats?.contextTokens !== undefined && (stats.at ?? -1) >= (compaction?.at ?? 0)) {
			// A reply that made way ended on results no model call has counted.
			const uncounted = madeWay ? lastRoundTokens(updates) : 0;
			const tokens = stats.contextTokens + uncounted + estimateAll(messages.slice(i + 1), echo);
			if (latest && complete) return { tokens, measured: true };
			atLeast = Math.max(atLeast, tokens);
		}
		latest = false;
	}
	const overhead =
		Math.ceil(
			((options.prepromptChars ?? 0) +
				(options.extraChars ?? 0) +
				weightedLength(compaction?.summary ?? "")) /
				CHARS_PER_TOKEN
		) + TOOL_OVERHEAD_TOKENS;
	const estimate = estimateAll(messages.slice(boundary + 1), echo) + overhead;
	return { tokens: Math.max(estimate, atLeast), measured: false };
}

/**
 * Whether a summary failed in one of the branch's latest answers. A failed try costs time and
 * tokens, so it is not made on every turn. A try the user stopped is not a failure.
 */
export function failedRecently(messages: ReadonlyArray<Message>): boolean {
	return messages
		.filter((message) => message.from === "assistant")
		.slice(-FAILED_WAIT_ANSWERS)
		.some(
			(message) =>
				!message.interrupted &&
				message.updates?.some(
					(update) => update.type === MessageUpdateType.Compaction && update.status === "failed"
				)
		);
}

/**
 * The index of the last message a new summary should cover, or -1 for none. The most recent
 * messages stay whole (up to a quarter of the threshold, and always the last user message), and the
 * cut falls right before a user message. None when it would free next to nothing, which is what
 * stops a summary on every turn, and none when the branch ends on an answer (a parked turn being
 * resumed uses the summary it has).
 */
export function chooseCut(
	messages: EndpointMessage[],
	threshold: number,
	echoReasoning = true
): number {
	if (messages.at(-1)?.from !== "user") return -1;
	const boundary = compactionBoundary(messages);
	const keep = threshold * KEEP_SHARE;
	const sizes = messages.map((message) => estimateMessage(message, echoReasoning));

	let cut = -1;
	let kept = 0;
	for (let i = messages.length - 1; i > boundary + 1; i -= 1) {
		kept += sizes[i];
		if (messages[i].from !== "user") continue;
		// The last user message stays however large it is; earlier ones only within the budget.
		if (cut !== -1 && kept > keep) break;
		cut = i - 1;
	}
	if (cut <= boundary) return -1;
	let covered = 0;
	for (let i = boundary + 1; i <= cut; i += 1) {
		if (messages[i].from !== "system") covered += sizes[i];
	}
	return covered < threshold * MIN_NEW_SHARE ? -1 : cut;
}
