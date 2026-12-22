/**
 * The streaming model call's reader: one stream of chunks folded into the tokens the client reads,
 * the calls the model is writing and what the panel shows while it writes them.
 */
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { Stream } from "openai/streaming";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { logger } from "#lib/server/logger.ts";
import type { TurnStatsCollector } from "#lib/server/turnStats.ts";
import { ARTIFACT_TOOL_NAME } from "../builtinTools/artifactTool";
import type { ArtifactsMode } from "../artifacts";
import { extractArtifactDraft } from "../mcp/artifactDraft";
import {
	StreamIdleError,
	streamIdleTimeoutMs,
	streamToolCallIdleTimeoutMs,
	withIdleTimeout,
} from "../utils/idleTimeout";
import type { StreamedCallFragment } from "./modelCall";

/** The timer of one model call, as the turn's stats keep it. */
export type CallTimer = ReturnType<TurnStatsCollector["begin"]>;

/**
 * Whether the CLIENT currently has an unbalanced think opener. Diverges from the round's merger once
 * tool-call deltas stop the content stream: the close may then land only in the round's content, and
 * a client left with an unclosed block renders that reasoning as still streaming for the rest of the
 * turn.
 */
export interface ThinkBalance {
	open: boolean;
}

interface StreamReading {
	stream: Stream<ChatCompletionChunk>;
	/** Cancels the request when the stream goes quiet. */
	abortRequest: () => void;
	call: CallTimer;
	turnStats: TurnStatsCollector;
	/** Whether the turn has been stopped. */
	stopped: () => boolean;
	/** Something reached the person. */
	onOutput: () => void;
}

/** The text deltas of one streaming chunk, however the provider shapes them. */
function deltaText(delta: { content?: string | Array<{ text?: string }> | null }): string {
	if (typeof delta.content === "string") return delta.content;
	const maybeParts = delta.content as unknown;
	if (Array.isArray(maybeParts)) {
		return maybeParts
			.map((part) =>
				typeof part === "object" &&
				part !== null &&
				"text" in part &&
				typeof (part as Record<string, unknown>).text === "string"
					? String((part as Record<string, unknown>).text)
					: ""
			)
			.join("");
	}
	return "";
}

/** The reasoning deltas of one streaming chunk, under any provider's field name. */
function deltaReasoning(delta: object): string {
	// Not in the OpenAI delta type; each field is set by some gateway or other.
	const fields = delta as {
		reasoning?: unknown;
		reasoning_content?: unknown;
		reasoning_text?: unknown;
	};
	for (const value of [fields.reasoning, fields.reasoning_content, fields.reasoning_text]) {
		if (typeof value === "string") return value;
	}
	return "";
}

/**
 * Folds one stream's provider reasoning deltas and content deltas into the
 * single token stream the client reads, reasoning wrapped in the think tag.
 * A blank reasoning delta cannot open a block on its own, but is not thrown
 * away either: whitespace-only deltas are held until a non-blank one opens the
 * block, so the persisted trace stays byte-exact. Once a block is open every
 * reasoning delta counts, blank or not, and the first content delta closes it.
 */
function createReasoningMerger() {
	let open = false;
	let pendingWhitespace = "";
	return {
		/** Whether the stream is inside a reasoning block right now. */
		get open() {
			return open;
		},
		/** The tokens one chunk's deltas add to the stream ("" when it adds none). */
		push(content: string, reasoning: string): string {
			let combined = "";
			if (reasoning.length > 0) {
				if (open) {
					combined += reasoning;
				} else if (reasoning.trim().length > 0) {
					combined += THINK_OPEN + pendingWhitespace + reasoning;
					pendingWhitespace = "";
					open = true;
				} else {
					pendingWhitespace += reasoning;
				}
			}
			if (content.length > 0) {
				if (open) {
					combined += THINK_CLOSE + content;
					open = false;
				} else {
					combined += content;
				}
			}
			return combined;
		},
		/** The closing tag when a block is still open (and the block is then closed), else "". */
		close(): string {
			if (!open) return "";
			open = false;
			return THINK_CLOSE;
		},
	};
}

/** Whether a chunk holds anything of what the gateway reports besides text. */
function carriesReport(chunk: unknown): boolean {
	const c = chunk as { usage?: unknown; pystino_redaction?: unknown; pystino_cost?: unknown };
	return Boolean(c.usage || c.pystino_redaction || c.pystino_cost);
}

/** What one round's stream came to, or that the turn was stopped while or after reading it. */
export type RoundStream =
	| { aborted: true }
	| {
			aborted: false;
			/** Reasoning (in the think tag) and text, with any open block closed. */
			content: string;
			/** Whether any of it was streamed to the client. */
			streamedContent: boolean;
			/** The calls as they came, in index order; one may lack an id or a name. */
			fragments: StreamedCallFragment[];
			finishReason: string | null | undefined;
	  };

/** Reads one round of a turn, streaming text, tool progress and artifact previews as it goes. */
export async function* readRoundStream(
	input: StreamReading & {
		/** Whether the request offered tools: it then gets the longer idle limit. */
		toolsOffered: boolean;
		artifactsMode: ArtifactsMode;
		think: ThinkBalance;
		loop: number;
	}
): AsyncGenerator<MessageUpdate, RoundStream> {
	const { call, turnStats, stopped, onOutput, think, artifactsMode, toolsOffered, loop } = input;
	let content = "";
	let streamedContent = false;
	// Per round: whitespace-only reasoning buffered but never flushed by a
	// non-blank delta never became part of a real trace.
	const reasoningMerger = createReasoningMerger();

	const toolCallState: Record<number, { id?: string; name?: string; arguments: string }> = {};
	let firstToolDeltaLogged = false;
	let sawToolCall = false;
	let tokenCount = 0;
	let finishReason: string | null | undefined;
	// Streaming artifact preview: last emission per tool-call index, what
	// it carried, and whether the "Writing…" placeholder went out. Per
	// round — a new round brings new calls.
	const draftEmitAt: Record<number, number> = {};
	const lastDraftSig: Record<number, string> = {};
	const emptyDraftSent: Record<number, boolean> = {};
	// Throttle for ArtifactDraft emissions while arguments stream.
	const ARTIFACT_DRAFT_THROTTLE_MS = 250;
	const TOOL_DRAFT_INTERVAL_MS = 2000;
	// "Writing <tool>… N KB": per tool-call index, the argument bytes so far and the
	// last time a progress update went out (see TOOL_DRAFT_INTERVAL_MS).
	const argBytes: Record<number, number> = {};
	const toolDraftAt: Record<number, number> = {};
	// Any chunk is activity (content, reasoning, tool-call name or arguments, usage).
	// Once a tool call has a name the limit is the longer tool-call one: a model
	// writing a whole file into one call may be held back by the serving stack until
	// the call is complete.
	// A round that offered tools gets the longer limit from its start: some servers
	// (vLLM's Qwen4 tool parser, measured 2026-12-04) send no chunk at all, not even
	// the call's name, while a call's arguments are generated.
	const roundIdleLimit = () =>
		toolsOffered || Object.values(toolCallState).some((s) => s.name)
			? streamToolCallIdleTimeoutMs()
			: streamIdleTimeoutMs();
	for await (const chunk of withIdleTimeout(input.stream, {
		timeoutMs: roundIdleLimit,
		onIdle: input.abortRequest,
	})) {
		if (carriesReport(chunk)) call.absorb(chunk);
		const choice = chunk.choices?.[0];
		// Before the delta guard: the terminal chunk can carry only a finish_reason.
		if (choice?.finish_reason) finishReason = choice.finish_reason;
		const delta = choice?.delta;
		if (!delta) continue;

		const chunkToolCalls = delta.tool_calls ?? [];
		if (chunkToolCalls.length > 0) {
			call.token();
			sawToolCall = true;
			for (const toolCall of chunkToolCalls) {
				const index = toolCall.index ?? 0;
				const current = toolCallState[index] ?? { arguments: "" };
				if (toolCall.id) current.id = toolCall.id;
				if (toolCall.function?.name) current.name = toolCall.function.name;
				if (toolCall.function?.arguments) {
					current.arguments += toolCall.function.arguments;
					argBytes[index] = (argBytes[index] ?? 0) + Buffer.byteLength(toolCall.function.arguments);
				}
				toolCallState[index] = current;
			}
			// Progress for a call being written, so a long one never looks hung: the
			// first time its name is known, then at most every TOOL_DRAFT_INTERVAL_MS.
			const draftNow = Date.now();
			for (const [indexStr, state] of Object.entries(toolCallState)) {
				if (!state.name) continue;
				const index = Number(indexStr);
				const last = toolDraftAt[index];
				if (last !== undefined && draftNow - last < TOOL_DRAFT_INTERVAL_MS) continue;
				toolDraftAt[index] = draftNow;
				// A draft is not output: a failure after only drafts may still fall back.
				yield {
					type: MessageUpdateType.ToolDraft,
					// The index, not the id: the id can arrive a chunk after the name.
					toolCallId: `index-${index}`,
					name: state.name,
					bytes: argBytes[index] ?? 0,
				};
			}
			if (!firstToolDeltaLogged) {
				try {
					const first =
						toolCallState[
							Object.keys(toolCallState)
								.map((k) => Number(k))
								.sort((a, b) => a - b)[0] ?? 0
						];
					logger.info(
						{ firstCallName: first?.name, hasId: Boolean(first?.id) },
						"[mcp] observed streamed tool_call delta"
					);
					firstToolDeltaLogged = true;
				} catch {}
			}
			// Streaming artifact preview (tool mode only): while an
			// `artifact` call's arguments stream in, emit a throttled
			// ArtifactDraft the panel shows as a growing block. The
			// executed call's canonical block replaces it; an `update`
			// draft (no content) renders as an "Editing…" placeholder,
			// and a call with no parsed args yet as "Writing…".
			if (artifactsMode === "tool") {
				const nowMs = Date.now();
				for (const [indexStr, state] of Object.entries(toolCallState)) {
					if (state.name !== ARTIFACT_TOOL_NAME || !state.id) continue;
					const index = Number(indexStr);
					// Throttle the parse, not only the emit: the arguments are
					// re-decoded from the start each time, so parsing on every
					// chunk would be quadratic over a long artifact.
					if (
						lastDraftSig[index] !== undefined &&
						nowMs - (draftEmitAt[index] ?? 0) < ARTIFACT_DRAFT_THROTTLE_MS
					) {
						continue;
					}
					const draft = extractArtifactDraft(state.arguments);
					if (!draft) {
						if (!emptyDraftSent[index]) {
							emptyDraftSent[index] = true;
							draftEmitAt[index] = nowMs;
							yield {
								type: MessageUpdateType.ArtifactDraft,
								toolCallId: state.id,
								content: "",
							};
						}
						continue;
					}
					const sig = JSON.stringify(draft);
					if (sig === lastDraftSig[index]) continue;
					const first = lastDraftSig[index] === undefined;
					if (!first && nowMs - (draftEmitAt[index] ?? 0) < ARTIFACT_DRAFT_THROTTLE_MS) {
						continue;
					}
					lastDraftSig[index] = sig;
					draftEmitAt[index] = nowMs;
					yield {
						type: MessageUpdateType.ArtifactDraft,
						toolCallId: state.id,
						...(draft.command ? { command: draft.command } : {}),
						...(draft.identifier ? { identifier: draft.identifier } : {}),
						...(draft.artifactType ? { artifactType: draft.artifactType } : {}),
						...(draft.title ? { title: draft.title } : {}),
						content: draft.content,
						...(draft.contentComplete ? { contentComplete: true } : {}),
					};
				}
			}
		}

		// Merge reasoning + content into a single combined token stream, mirroring
		// the OpenAI adapter so the UI can auto-detect think blocks.
		const combined = reasoningMerger.push(deltaText(delta), deltaReasoning(delta));

		if (combined.length > 0) {
			call.token();
			content += combined;
			if (!sawToolCall) {
				streamedContent = true;
				onOutput();
				yield { type: MessageUpdateType.Stream, token: combined };
				tokenCount += combined.length;
				think.open = reasoningMerger.open;
			} else if (think.open && !reasoningMerger.open) {
				// The close landed in `combined` after tool-call deltas already
				// stopped the content stream. The client saw the opener, so it
				// must see the closer too, or it renders that reasoning block as
				// still streaming for the rest of the turn.
				yield { type: MessageUpdateType.Stream, token: THINK_CLOSE };
				think.open = false;
			}
		}

		// Periodic abort check during streaming
		if (stopped()) {
			logger.info({ loop, tokenCount }, "[mcp] aborting during stream");
			return { aborted: true };
		}
	}
	logger.info(
		{ sawToolCalls: Object.keys(toolCallState).length > 0, tokens: tokenCount, loop },
		"[mcp] completion stream closed"
	);
	// Cumulative, after every call: the last one stands however the turn ends.
	yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };

	// Check abort after stream completes
	if (stopped()) {
		logger.info({ loop }, "[mcp] aborting after stream completed");
		return { aborted: true };
	}

	// Auto-close any unclosed think block so reasoning from this loop
	// doesn't swallow content from subsequent iterations.  The client-side
	// regex matches an opening think tag to end-of-string, so an unclosed block would
	// hide everything that follows.
	const closer = reasoningMerger.close();
	if (closer) {
		// Gate on what the client saw, not on streamedContent: a round can
		// stream content early and open the think block only after tool-call
		// deltas muted the stream — a bare closer then shows up as literal
		// text.
		if (think.open) {
			yield { type: MessageUpdateType.Stream, token: closer };
			think.open = false;
		}
		content += closer;
	}

	// Final artifact drafts: the arguments are complete once the round's
	// stream ends, but the throttled loop above may have skipped the tail
	// — and the contentComplete flag with it — with no further chunk to
	// re-trigger a parse. Emit one last draft per artifact call so the
	// panel previews at argument completion, before the call executes.
	if (artifactsMode === "tool") {
		for (const [indexStr, state] of Object.entries(toolCallState)) {
			if (state.name !== ARTIFACT_TOOL_NAME || !state.id) continue;
			const index = Number(indexStr);
			const draft = extractArtifactDraft(state.arguments);
			if (!draft) continue;
			const sig = JSON.stringify(draft);
			if (lastDraftSig[index] === sig) continue;
			lastDraftSig[index] = sig;
			draftEmitAt[index] = Date.now();
			yield {
				type: MessageUpdateType.ArtifactDraft,
				toolCallId: state.id,
				...(draft.command ? { command: draft.command } : {}),
				...(draft.identifier ? { identifier: draft.identifier } : {}),
				...(draft.artifactType ? { artifactType: draft.artifactType } : {}),
				...(draft.title ? { title: draft.title } : {}),
				content: draft.content,
				...(draft.contentComplete ? { contentComplete: true } : {}),
			};
		}
	}

	return {
		aborted: false,
		content,
		streamedContent,
		fragments: Object.values(toolCallState),
		finishReason,
	};
}

/**
 * Reads the answer asked for without tools, streamed like a tool round. Returns what the model
 * wrote, or null when the turn was stopped; a stream that dies mid-way returns what arrived, so a
 * partial answer still beats the canned fallback.
 */
export async function* readAnswerStream(
	input: StreamReading
): AsyncGenerator<MessageUpdate, string | null> {
	const { call, turnStats, stopped, onOutput } = input;
	const merger = createReasoningMerger();
	let text = "";
	try {
		for await (const chunk of withIdleTimeout(input.stream, { onIdle: input.abortRequest })) {
			if (carriesReport(chunk)) call.absorb(chunk);
			const delta = chunk.choices?.[0]?.delta;
			if (!delta) continue;
			const combined = merger.push(deltaText(delta), deltaReasoning(delta));
			if (combined.length > 0) {
				call.token();
				text += combined;
				onOutput();
				yield { type: MessageUpdateType.Stream, token: combined };
			}
			if (stopped()) return null;
		}
	} catch (err) {
		// A silent model is not "cut mid-stream": say so instead of serving half an answer.
		if (err instanceof StreamIdleError) throw err;
		logger.warn({ err: String(err) }, "[mcp] the no-tools answer was cut mid-stream");
	}
	text += merger.close();
	yield { type: MessageUpdateType.TurnStats, stats: turnStats.snapshot() };
	return text;
}
