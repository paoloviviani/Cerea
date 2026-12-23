import { THINK_CLOSE, THINK_OPEN, thinkTagPattern } from "#lib/utils/thinkTags.ts";
import {
	MessageReasoningUpdateType,
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import { isMessageToolUpdate } from "#lib/utils/messageUpdates.ts";
import { stripThink } from "#lib/utils/stripThink.ts";

export interface ApplyUpdateContext {
	/** The assistant message this turn writes into. Mutated in place. */
	message: Message;
	/** Mutated in place for title only; persisting it is the caller's job. */
	conv: Pick<Conversation, "title" | "titleSource" | "titleAttempts">;
	/**
	 * Content the message already had when the turn began. A resumed turn continues
	 * a message that is not empty, and the final answer replaces only what this turn
	 * produced — not what an earlier round of the same message already said.
	 */
	initialContent: string;
	/** Router models record route+model; everything else records provider alone. */
}

export interface AppliedUpdate {
	/** An empty stream token is not an event: the caller must drop it entirely. */
	skipped: boolean;
	/** `conv.title` changed and wants persisting. */
	titleChanged: boolean;
	finalAnswerReceived: boolean;
}

const SKIPPED: AppliedUpdate = { skipped: true, titleChanged: false, finalAnswerReceived: false };

/**
 * Join two consecutive tool-loop steps' text with a paragraph break.
 *
 * Pure concatenation is what glued "…play with trails." to "That one's on me…"
 * with no separator, in the persisted message (which the Markdown export
 * reads) and in the streamed tokens the UI renders. Empty segments never earn
 * a break, and neither does a boundary that already has one — so streaming
 * stays incremental (the break rides on the next step's first token) and
 * breaks never double.
 */
export function joinStepText(existing: string, next: string): string {
	return existing + stepSeparator(existing, next) + next;
}

/** The break {@link joinStepText} inserts: `"\n\n"` or `""`. */
export function stepSeparator(existing: string, next: string): string {
	// Visible text is what counts: a step of pure think-block reasoning is an
	// empty segment, and so is a message that holds nothing but reasoning.
	if (stripThink(existing).trim().length === 0) return "";
	if (stripThink(next).trim().length === 0) return "";
	if (/\n\n$/.test(existing) || /^\n/.test(next)) return "";
	return "\n\n";
}

/**
 * A tool-loop step whose first visible words have not arrived yet: whether
 * the message is inside a think block right now, and any tag prefix a
 * token ended on ("<thi"), which only the next token can settle. Set when a
 * tool update passes, dropped once that step's answer starts. Kept beside the
 * message and advanced one token at a time, never recomputed from the whole
 * message: a step may reason for tens of thousands of tokens before it speaks,
 * and rescanning the content per token would make that quadratic. A message
 * object that outlives this map (a resumed turn) simply gets no break.
 */
interface PendingStep {
	inThink: boolean;
	carry: string;
}
const pendingSteps = new WeakMap<Message, PendingStep>();

/**
 * Advance `step` over `token`; the index in `token` where the step's first
 * visible (non-blank, outside a think block) character lands, or -1 while it is
 * still reasoning or blank. The same case-sensitive tags {@link stripThink}
 * recognises, so the two agree on what is visible.
 */
function firstVisibleIndex(step: PendingStep, token: string): number {
	const text = step.carry + token;
	const offset = step.carry.length;
	step.carry = "";
	let i = 0;
	while (i < text.length) {
		if (text[i] === "<") {
			const rest = text.slice(i, i + THINK_CLOSE.length);
			if (rest.startsWith(THINK_OPEN)) {
				step.inThink = true;
				i += THINK_OPEN.length;
				continue;
			}
			if (rest.startsWith(THINK_CLOSE)) {
				step.inThink = false;
				i += THINK_CLOSE.length;
				continue;
			}
			if (
				i + rest.length === text.length &&
				(THINK_OPEN.startsWith(rest) || THINK_CLOSE.startsWith(rest))
			) {
				step.carry = rest;
				return -1;
			}
		}
		if (!step.inThink && text[i].trim() !== "") return Math.max(0, i - offset);
		i++;
	}
	return -1;
}

/**
 * The message's content once a turn's final answer arrives. `initialContent` is what the message
 * held before this turn, which the answer does not replace.
 */
export function finalAnswerContent({
	content,
	initialContent,
	finalText,
	hadTools,
}: {
	content: string;
	initialContent: string;
	finalText: string;
	hadTools: boolean;
}): string {
	// Default behavior: replace the streamed text with the provider's final text.
	// However, when tools (MCP/function calls) were used, providers often stream
	// some content (e.g., a story) before triggering tools, then return a
	// different follow-up message afterwards (e.g., an image caption). Our
	// previous logic overwrote the pre-tool content. Preserve it by merging in
	// the pre-tool stream when tool updates occurred and the final text does
	// not already include the streamed prefix.
	if (hadTools) {
		const existing = content.slice(initialContent.length);
		// Whitespace-tolerant matching, mirroring the client's
		// mergeFinalAnswerContent (including its normForCompare: line
		// endings and Unicode normalization routinely differ between a
		// provider's streamed tokens and its final text while rendering
		// identically — byte comparison would duplicate the stored
		// message permanently). The two implementations must stay in
		// sync or views diverge.
		const norm = (text: string): string => text.replace(/\r\n/g, "\n").normalize("NFC");
		const normExisting = norm(existing);
		const normFinal = norm(finalText ?? "");
		const final = finalText ?? "";
		const trimmedExistingSuffix = normExisting.trimEnd();
		const trimmedFinalPrefix = normFinal.replace(/^\s+/, "");
		// Right-trimmed final for the trailing-junk case: a provider
		// final that is the streamed text plus a trailing newline (or
		// CRLF) must still count as streamed, or it falls through to
		// the paragraph-break join and the answer is stored twice,
		// permanently.
		const trimmedFinalSuffix = normFinal.trimEnd();
		// The step break this function inserts after a tool lands right after
		// a closing think tag for a reasoning model — inside the final text, not at its
		// edges — so compare whitespace-free too, or the answer is stored twice.
		const squash = (text: string): string => text.replace(/\s+/g, "");
		const squashedFinal = squash(normFinal);
		const alreadyStreamed =
			!!final &&
			(normExisting.endsWith(normFinal) ||
				(trimmedFinalPrefix.length > 0 && trimmedExistingSuffix.endsWith(trimmedFinalPrefix)) ||
				(trimmedFinalSuffix.length > 0 && trimmedExistingSuffix.endsWith(trimmedFinalSuffix)) ||
				(squashedFinal.length > 0 && squash(normExisting).endsWith(squashedFinal)));
		if (existing && existing.length > 0) {
			// A. If we already streamed the same final text, keep as-is.
			if (alreadyStreamed) {
				return initialContent + existing;
			}
			// B. If the final text already includes the streamed prefix, use it verbatim.
			else if (
				final &&
				(normFinal.startsWith(normExisting) ||
					(trimmedExistingSuffix.length > 0 &&
						trimmedFinalPrefix.startsWith(trimmedExistingSuffix)))
			) {
				return initialContent + final;
			}
			// C. Otherwise, merge with a paragraph break for readability.
			else {
				const needsGap = !/\n\n$/.test(existing) && !/^\n/.test(finalText ?? "");
				return initialContent + existing + (needsGap ? "\n\n" : "") + (finalText ?? "");
			}
		} else {
			return initialContent + (finalText ?? "");
		}
	} else {
		return initialContent + finalText;
	}
}

/**
 * Fold one update into the message a turn is building.
 *
 * Extracted from the conversation route so a turn woken by the sweeper persists
 * the same way a turn driven by an HTTP request does. Two implementations of this
 * would drift, and drift here means messages that persist subtly wrong — the
 * pre-tool merge below is exactly the kind of hard-won rule that gets lost.
 *
 * Deliberately does no I/O: the title write, the generation writer, metrics, the
 * wire padding and the SSE enqueue all stay with their callers, because those
 * differ between an HTTP turn and a swept one.
 */
export function applyUpdateToMessage(
	event: MessageUpdate,
	{ message, conv, initialContent }: ApplyUpdateContext
): AppliedUpdate {
	let titleChanged = false;
	let finalAnswerReceived = false;

	if (event.type === MessageUpdateType.Stream) {
		if (event.token === "") return SKIPPED;
		const step = pendingSteps.get(message);
		if (step) {
			// The break goes where the new step's answer starts: after any
			// reasoning it opens with (else the UI renders it inside the collapsed
			// reasoning block), never mid-reasoning, and only once.
			const at = firstVisibleIndex(step, event.token);
			if (at >= 0) {
				pendingSteps.delete(message);
				const head = event.token.slice(0, at);
				const tail = event.token.slice(at);
				const gap = stepSeparator(message.content + head, tail);
				// Mutating the event (not just `message.content`) keeps every
				// downstream consumer consistent: the updates log the route
				// persists, the generation-event writer, and the SSE token the
				// client appends to its live view. Nothing is buffered: the break
				// rides on the step's first visible token.
				if (gap) event.token = head + gap + tail;
			}
		}
		message.content += event.token;
	} else if (event.type === MessageUpdateType.ToolDraft) {
		// Ephemeral progress line: the latest per call replaces the last.
		message.updates ??= [];
		const prev = message.updates.findIndex(
			(u) => u.type === MessageUpdateType.ToolDraft && u.toolCallId === event.toolCallId
		);
		if (prev !== -1) message.updates[prev] = event;
		else message.updates.push(event);
		message.updatedAt = new Date();
		return { skipped: false, titleChanged, finalAnswerReceived };
	} else if (event.type === MessageUpdateType.ArtifactDraft) {
		// Ephemeral preview only: newer drafts replace older ones from the same
		// call (bounding what is persisted), and the transcript content is left
		// alone — the executed call's canonical block is what persists there.
		message.updates ??= [];
		const prev = message.updates.findIndex(
			(u) => u.type === MessageUpdateType.ArtifactDraft && u.toolCallId === event.toolCallId
		);
		if (prev !== -1) message.updates[prev] = event;
		else message.updates.push(event);
		message.updatedAt = new Date();
		return { skipped: false, titleChanged, finalAnswerReceived };
	} else if (event.type === MessageUpdateType.TurnStats) {
		// Cumulative over the turn's calls, so the latest replaces the last. It
		// belongs to the message's own `stats`, not to the replay log: the log
		// is copied around (and its values must never leave with an export).
		message.stats = event.stats;
		message.updatedAt = new Date();
		return { skipped: false, titleChanged, finalAnswerReceived };
	} else if (event.type === MessageUpdateType.Compaction) {
		// At most one per answer: the latest state replaces the earlier in place.
		message.updates ??= [];
		const prev = message.updates.findIndex((u) => u.type === MessageUpdateType.Compaction);
		if (prev !== -1) message.updates[prev] = event;
		else message.updates.push(event);
		message.updatedAt = new Date();
		return { skipped: false, titleChanged, finalAnswerReceived };
	} else if (event.type === MessageUpdateType.SubAgent || event.type === MessageUpdateType.Browse) {
		// One record per sub-agent (and per browse call): each state it reports replaces the last one
		// for the same call, so 25 steps store one update rather than 25.
		message.updates ??= [];
		const prev = message.updates.findIndex(
			(u) => u.type === event.type && "uuid" in u && u.uuid === event.uuid
		);
		if (prev !== -1) message.updates[prev] = event;
		else message.updates.push(event);
		message.updatedAt = new Date();
		return { skipped: false, titleChanged, finalAnswerReceived };
	} else if (
		event.type === MessageUpdateType.Reasoning &&
		event.subtype === MessageReasoningUpdateType.Stream &&
		"token" in event
	) {
		message.reasoning ??= "";
		message.reasoning += event.token;
	} else if (event.type === MessageUpdateType.Title) {
		// A reasoning model will put think markers in a title if nothing removes them.
		conv.title = event.title.replace(thinkTagPattern("gi"), "").trim();
		if (event.source) conv.titleSource = event.source;
		if (event.attempts !== undefined) conv.titleAttempts = event.attempts;
		titleChanged = true;
	} else if (event.type === MessageUpdateType.FinalAnswer) {
		message.interrupted = event.interrupted;
		message.content = finalAnswerContent({
			content: message.content,
			initialContent,
			finalText: event.text,
			hadTools: (message.updates ?? []).some((u) => u.type === MessageUpdateType.Tool),
		});
		finalAnswerReceived = true;
	} else if (event.type === MessageUpdateType.File) {
		message.files = [
			...(message.files ?? []),
			{
				type: "hash",
				name: event.name,
				value: event.sha,
				mime: event.mime,
				...(event.withheld ? { withheld: event.withheld } : {}),
			},
		];
	} else if (event.type === MessageUpdateType.RouterMetadata) {
		// Only the provider a gateway reports is taken from the update; a
		// route and model already on the message are preserved.
		if (event.provider) {
			message.routerMetadata = {
				route: message.routerMetadata?.route || "",
				model: message.routerMetadata?.model || "",
				provider: event.provider,
			};
		}
	}

	// A draft previews a call still streaming its arguments; once any call's
	// result lands, or the turn ends, the executed calls' canonical blocks are
	// in the content, and a stored draft would only hold the same content a
	// second time.
	if (
		(event.type === MessageUpdateType.Tool &&
			(event.subtype === MessageToolUpdateType.Call ||
				event.subtype === MessageToolUpdateType.Result ||
				event.subtype === MessageToolUpdateType.Error)) ||
		event.type === MessageUpdateType.FinalAnswer
	) {
		if (
			message.updates?.some(
				(u) => u.type === MessageUpdateType.ArtifactDraft || u.type === MessageUpdateType.ToolDraft
			)
		) {
			message.updates = message.updates.filter(
				(u) => u.type !== MessageUpdateType.ArtifactDraft && u.type !== MessageUpdateType.ToolDraft
			);
		}
	}

	// A tool ran: whatever streams next starts a new step's text, which gets
	// a paragraph break from the previous step's once its visible words arrive.
	if (isMessageToolUpdate(event) && !pendingSteps.has(message)) {
		const content = message.content;
		pendingSteps.set(message, {
			inThink: content.lastIndexOf(THINK_OPEN) > content.lastIndexOf(THINK_CLOSE),
			carry: "",
		});
	}

	// Append updates for audit/replay (streams too, to preserve ordering)
	if (!(
		event.type === MessageUpdateType.Status && event.status === MessageUpdateStatus.KeepAlive
	)) {
		message.updates ??= [];
		message.updates.push(event.type === MessageUpdateType.Stream ? { ...event } : event);
	}

	message.updatedAt = new Date();

	return { skipped: false, titleChanged, finalAnswerReceived };
}
