/**
 * When a long chat is summarised for the model, and what the summary covers (ADR 0170,
 * docs/dev/chat-compaction.md). Pure: no I/O, no configuration.
 *
 * Sizes are tokens. Where the provider did not report a figure they are estimated at
 * CHARS_PER_TOKEN characters a token, on the low side on purpose: an estimate that is too high
 * only summarises a little early.
 */
import type { Message, MessageFile } from "#lib/types/Message.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { withoutNestedToolUpdates } from "#lib/utils/nestedToolCalls.ts";
import { stripThink } from "#lib/utils/stripThink.ts";
import { isTextFile, PROSE_SAMPLE_TAIL_CHARS, SAMPLE_HEAD_CHARS } from "../utils/largeContent";

export const CHARS_PER_TOKEN = 3;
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
 * user message follows it: otherwise the request could not start with one, and the full history
 * is sent instead.
 */
export function compactionBoundary(
	messages: ReadonlyArray<Pick<Message, "from" | "compaction">>
): number {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i].compaction) return messages[i + 1]?.from === "user" ? i : -1;
	}
	return -1;
}

function fileChars(file: MessageFile): number {
	if (!isTextFile(file)) return 0;
	if (file.largeAsFile) return SAMPLE_HEAD_CHARS + PROSE_SAMPLE_TAIL_CHARS + LARGE_NOTE_CHARS;
	return Buffer.from(file.value, "base64").toString("utf-8").length;
}

/** One preprocessed message, as it will be sent, in tokens. Reasoning is not counted. */
export function estimateMessage(message: EndpointMessage): number {
	let chars = stripThink(message.content).length;
	let images = 0;
	for (const file of message.files ?? []) {
		if (message.from === "user" && file.mime.startsWith("image/")) images += 1;
		else if (message.from === "user") chars += fileChars(file);
	}
	if (message.from === "assistant") {
		for (const update of withoutNestedToolUpdates(message.updates ?? [])) {
			if (update.type !== MessageUpdateType.Tool) continue;
			if (update.subtype === MessageToolUpdateType.Call) {
				chars += (update.argumentsRaw ?? JSON.stringify(update.call.parameters ?? {})).length;
			} else if (update.subtype === MessageToolUpdateType.Result) {
				const result = update.result;
				if (result.status !== ToolResultStatus.Success) chars += result.message.length;
				else {
					const first = result.outputs[0];
					chars += (typeof first?.text === "string" ? first.text : JSON.stringify(first ?? ""))
						.length;
				}
			} else if (update.subtype === MessageToolUpdateType.Error) {
				chars += update.message.length;
			}
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

const estimateAll = (messages: EndpointMessage[]) =>
	messages.reduce((total, message) => total + estimateMessage(message), 0);

/**
 * How large the next request will be, for the branch after its last summary. `messages` are the
 * preprocessed ones, artifact operations already stubbed.
 *
 * Measured: what the provider counted at the end of the latest answer, plus the messages since.
 * Only answers whose turn began after the summary was made count: an older answer's figure is of
 * the history the summary replaced. An unfinished answer's does not count either. Otherwise estimated, with the prompt and tools added.
 */
export function measure(
	messages: EndpointMessage[],
	options: { prepromptChars?: number; extraChars?: number } = {}
): { tokens: number; measured: boolean } {
	const boundary = compactionBoundary(messages);
	const since = boundary === -1 ? 0 : (messages[boundary].compaction?.at ?? 0);
	for (let i = messages.length - 1; i > boundary; i -= 1) {
		const { from, stats, interrupted } = messages[i];
		if (from !== "assistant" || stats?.contextTokens === undefined) continue;
		// A stopped or parked answer may hold tool results that came after the last count.
		if (interrupted || i === messages.length - 1) continue;
		if ((stats.at ?? -1) < since) continue;
		return { tokens: stats.contextTokens + estimateAll(messages.slice(i + 1)), measured: true };
	}
	const summary = boundary === -1 ? "" : (messages[boundary].compaction?.summary ?? "");
	const overhead =
		Math.ceil(
			((options.prepromptChars ?? 0) + (options.extraChars ?? 0) + summary.length) / CHARS_PER_TOKEN
		) + TOOL_OVERHEAD_TOKENS;
	return { tokens: estimateAll(messages.slice(boundary + 1)) + overhead, measured: false };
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
export function chooseCut(messages: EndpointMessage[], threshold: number): number {
	if (messages.at(-1)?.from !== "user") return -1;
	const boundary = compactionBoundary(messages);
	const keep = threshold * KEEP_SHARE;
	const sizes = messages.map(estimateMessage);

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
