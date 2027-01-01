/**
 * The one place the machine's normalized shapes become the panel's frames.
 *
 * The wire vocabulary (`#lib/types/machineProtocol.ts`) tells a part's role
 * directly (`Part.role`), so no status inference is needed to tell a
 * user echo from an assistant token — the mapping here is a pure function of
 * one part or event at a time. The one place that still needs a sliver of
 * caller-held state is turn-level failure: `status: "idle"` means "done"
 * unless the turn's last assistant message carries an `error`, and a live
 * `status` event does not itself repeat that message — callers (the SSE
 * bridge) track the one string and pass it in, per spec §8's "keep
 * per-connection state only where needed".
 *
 * `snapshotToUpdates` folds a whole `Transcript` (a `session.sync` snapshot,
 * or an offline read); `eventToUpdates` folds one live `NormalizedEvent`.
 * Both route through the same part/permission/todo mapping so a snapshot and
 * its later live tail render identically.
 */

import { LOOP_STOPPED_REASON } from "#lib/utils/generationState.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import {
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageBackgroundTaskUpdate,
	type MessageElicitationRequestUpdate,
	type MessageElicitationResolvedUpdate,
	type MessagePlanUpdate,
	type MessageToolCallUpdate,
	type MessageToolErrorUpdate,
	type MessageToolResultUpdate,
	type MessageTurnStateUpdate,
} from "#lib/types/MessageUpdate.ts";
import type {
	AgentCompactionUpdate,
	AgentMessageBoundaryUpdate,
	AgentStreamUpdate,
	AgentUsageUpdate,
} from "#lib/types/CodeAgent.ts";
import { ToolResultStatus, type ToolResult } from "#lib/types/Tool.ts";
import type {
	Envelope,
	NormalizedEvent,
	Part,
	PermissionRequest,
	Question,
	RetryInfo,
	SessionStatus,
	Todo,
	ToolAttachment,
	Transcript,
	Usage,
} from "#lib/types/machineProtocol.ts";
import { usableAttachments, type ToolImageUrl } from "./toolImages";
import { normalizePresented, presentedName, type PresentedFile } from "#lib/utils/presentedFile.ts";
import type { ElicitationValue } from "#lib/types/McpElicitation.ts";
import { isAskHeld, reviewNoteFor } from "#lib/server/review/wording.ts";
import { isRelayAsk, relayRequest } from "#lib/server/code/relay/views.ts";
import { permissionToElicitation, questionToElicitation } from "#lib/utils/codeInboxCards.ts";

/**
 * The plan revision counter, per session. A module-wide counter was shared
 * by every session of every person on the process — one person's plan
 * updates moved another's `version`, and the uuid leaked the traffic. Kept
 * for the last few hundred sessions only: it is a re-key hint for a card,
 * not a record.
 */
const PLAN_VERSIONS_KEPT = 500;
const planVersions = new Map<string, number>();
function nextPlanVersion(sessionId: string): number {
	const version = (planVersions.get(sessionId) ?? 0) + 1;
	planVersions.delete(sessionId);
	planVersions.set(sessionId, version);
	if (planVersions.size > PLAN_VERSIONS_KEPT) {
		const oldest = planVersions.keys().next().value;
		if (oldest !== undefined) planVersions.delete(oldest);
	}
	return version;
}

/**
 * A subagent's envelope, as the parent's bridge sees it: which child asked,
 * and the title the approval/question card labels it with (from the session
 * list or a `session` event — null while unknown).
 */
export interface ChildContext {
	childId: string;
	childTitle?: string | null;
}

function toolCallUpdate(
	callId: string,
	tool: string,
	input: Record<string, unknown>
): MessageToolCallUpdate {
	return {
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Call,
		uuid: callId,
		// A tool part can arrive with no name (an ACP agent's call, an old transcript): name it,
		// as the live path does, rather than hand the view an undefined name.
		call: {
			name: typeof tool === "string" && tool ? tool : "unknown",
			parameters: (input ?? {}) as Record<string, string | number | boolean>,
		},
	};
}

function toolResultUpdate(
	callId: string,
	tool: string,
	input: Record<string, unknown>,
	output: string | undefined,
	attachments: ToolAttachment[] = [],
	imageUrl?: ToolImageUrl,
	omitted = 0,
	presented?: PresentedFile | null
): MessageToolResultUpdate {
	// A show_user call's own answer is JSON for the model: the card (and, on a
	// view that has no card, one plain line) is what the person sees.
	const outputs: Record<string, unknown>[] = presented
		? [
				{ text: `Shown to you: ${presentedName(presented)} (${presented.path})` },
				{
					presented: {
						path: presented.path,
						kind: presented.kind,
						title: presented.title,
						note: presented.note,
						mime: presented.mime,
						size: presented.size,
						revision: presented.revision,
					},
				},
			]
		: output
			? [{ text: output }]
			: [];
	// Images ride as URLs into the forwarder's attachment route, never as
	// bytes (PROTOCOL.md §7): a snapshot and the live stream share this map.
	const images = imageUrl ? usableAttachments(attachments) : [];
	if (imageUrl && images.length) {
		outputs.push({
			// `size` lets the strip hold a large image back until it is asked for.
			content: images.map((a) => ({
				type: "image",
				mimeType: a.mime,
				url: imageUrl(a.sha256),
				size: a.size,
			})),
		});
	}
	// Say so when images were left out, whether the machine dropped them
	// (`attachmentsOmitted`) or this side did (an entry it will not put in a url).
	const notShown = imageUrl
		? Math.max(0, omitted) + (Array.isArray(attachments) ? attachments.length - images.length : 0)
		: 0;
	if (notShown > 0) {
		outputs.push({
			text: `${notShown} ${notShown === 1 ? "image" : "images"} not shown (too many, too large or not a supported type).`,
			// The same count, structured, for the collapsed card's "+N" chip.
			imagesNotShown: notShown,
		});
	}
	const result: ToolResult = {
		status: ToolResultStatus.Success,
		call: { name: tool, parameters: (input ?? {}) as Record<string, string | number | boolean> },
		outputs,
		display: true,
	};
	return {
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid: callId,
		result,
	};
}

function toolErrorUpdate(callId: string, message: string): MessageToolErrorUpdate {
	return {
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Error,
		uuid: callId,
		message,
	};
}

/** The machine's `Usage` (spec §6) → Cerea's own side-channel shape. The
 * mapping lives here, in one place, so an upstream field rename is a
 * one-line fix rather than a hunt through every caller. */
function usageToUpdate(usage: Usage): AgentUsageUpdate {
	return {
		type: "usage",
		usage: {
			used: usage.contextUsed,
			...(usage.contextMax != null ? { max: usage.contextMax } : {}),
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			reasoning: usage.reasoning,
		},
	};
}

/** The text of the first `<tag>` element. Not a lazy regex, which is quadratic on unclosed tags. */
function inside(text: string, tag: string): string | undefined {
	const open = text.indexOf(`<${tag}>`);
	if (open < 0) return undefined;
	const from = open + tag.length + 2;
	const end = text.indexOf(`</${tag}>`, from);
	return end < 0 ? undefined : text.slice(from, end);
}

/**
 * opencode's background-task envelope (1.18.32 task tool, behind
 * OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS): `<task id state>` with a
 * `<summary>` and a `<task_result>`/`<task_error>` body. The task tool's
 * immediate output carries it (state "running" while the child keeps
 * working), and the finished child's result is injected back as a synthetic
 * text part carrying it (state "completed" or "error"). Null when the text
 * is not that shape — model prose quoting the tags must never become a
 * marker.
 */
export interface BackgroundTaskXml {
	id: string;
	state: "running" | "completed" | "error";
	summary?: string;
	text?: string;
}

export function parseBackgroundTaskXml(text: string | undefined): BackgroundTaskXml | null {
	// A command's output is its own: a `<task>` it printed is no task.
	if (!text || text.startsWith(SHELL_RESULT_OPEN)) return null;
	const open = text.match(/<task\s+id="([^"]+)"\s+state="([^"]+)">/);
	if (!open) return null;
	const state = open[2];
	if (state !== "running" && state !== "completed" && state !== "error") return null;
	const body = text.slice(
		open[0].length,
		text.lastIndexOf("</task>") >= 0 ? text.lastIndexOf("</task>") : undefined
	);
	const summary = inside(body, "summary")?.trim() || undefined;
	const result = inside(body, "task_result") ?? inside(body, "task_error");
	return {
		id: open[1],
		state,
		...(summary ? { summary } : {}),
		...(result !== undefined ? { text: result.trim() || undefined } : {}),
	};
}

const SHELL_RESULT_OPEN = '<background-result kind="shell" ';
const SHELL_RESULT_CLOSE = "\n</background-result>";
const SHELL_RESULT_HEAD =
	/^<background-result kind="shell" id="([^"\n]+)" state="(completed|error|cancelled)" command="/;
/** Output shown behind "Show result": the end of it, which says how the command went. */
const MAX_SHELL_OUTPUT = 4000;
const MAX_SHELL_COMMAND = 500;

export interface ShellResult {
	id: string;
	state: "completed" | "error" | "cancelled";
	command: string;
	text?: string;
}

/**
 * The message opencode adds when a background command ends:
 * `<background-result kind="shell" id state command>` and its output. Nothing in it is escaped, so
 * the command ends at the first `">` that closes a line. A command that exits non-zero is still
 * `completed`: opencode says so only in the last line. Null when the whole text is not that shape.
 */
export function parseShellResult(text: string | undefined): ShellResult | null {
	// Not one regex over the whole text: that takes quadratic time on text that does not close.
	if (!text?.startsWith(SHELL_RESULT_OPEN) || !text.endsWith(SHELL_RESULT_CLOSE)) return null;
	const head = SHELL_RESULT_HEAD.exec(text);
	if (!head) return null;
	const [opening, id, reported] = head;
	const end = text.indexOf('">\n', opening.length);
	const close = text.length - SHELL_RESULT_CLOSE.length;
	if (end < 0 || end + 3 > close) return null;
	const command = text.slice(opening.length, end);
	const body = text.slice(end + 3, close);
	const output = body.trim();
	// Untrimmed: opencode's own last line has no newline after it, a printed one does.
	const exited = /(?:^|\n\n)(?:Command timed out[^\n]*\n)?Exit code: [^\n]+$/.test(body);
	const state = reported === "completed" && exited ? "error" : (reported as ShellResult["state"]);
	const cut = output.length > MAX_SHELL_OUTPUT;
	return {
		id,
		state,
		command:
			command.length > MAX_SHELL_COMMAND ? `${safeSlice(command, 0, MAX_SHELL_COMMAND)}…` : command,
		...(output
			? { text: cut ? `…${safeSlice(output, output.length - MAX_SHELL_OUTPUT)}` : output }
			: {}),
	};
}

/** Whether a task tool call's input resumes a running child (`task_id`)
 * rather than spawning one — the honest "follow-up" label, not a new spawn. */
function isTaskFollowUp(input: Record<string, unknown> | undefined): boolean {
	if (!input) return false;
	for (const key of ["task_id", "taskId"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) return true;
	}
	return false;
}

function backgroundTaskUpdate(
	taskId: string,
	state: MessageBackgroundTaskUpdate["state"],
	options?: {
		callId?: string;
		summary?: string;
		text?: string;
		followUp?: boolean;
		automatic?: boolean;
		command?: string;
	}
): MessageBackgroundTaskUpdate {
	return {
		type: MessageUpdateType.BackgroundTask,
		taskId,
		...(options?.callId ? { callId: options.callId } : {}),
		state,
		...(options?.summary ? { summary: options.summary } : {}),
		...(options?.text ? { text: options.text } : {}),
		...(options?.followUp ? { followUp: true } : {}),
		...(options?.automatic ? { automatic: true } : {}),
		...(options?.command ? { command: options.command } : {}),
	};
}

/**
 * How an agent's thinking reaches the panel: the chat's own wire shape.
 *
 * The chat folds a model's reasoning into the answer stream wrapped in
 * the think tag (`runMcpFlow` does it for provider `reasoning` deltas),
 * and `ChatMessage` already splits that into a collapsible "Thinking" block
 * beside the answer text — collapsed once the turn is over, stripped from the
 * copy button. The agent view renders through the same component, so
 * reasoning parts take the same route instead of a second representation.
 *
 * Live, a `delta` names only its part, so the part's type — told by the
 * `part` event that announced it — has to be remembered between events:
 * `ThinkingState` is that memory, one per watched session, kept by the SSE
 * bridge. The wire has no "reasoning part finished" signal, so the block is
 * closed lazily, by the next frame that is not more reasoning (an answer
 * token, a tool call, a turn state, the next message).
 */

export interface ThinkingState {
	/** Part id → what its text is, learned from `part` events. */
	kinds: Map<string, "text" | "reasoning">;
	/** Deltas that arrived before their part's event, by part id: held until
	 * the part announces its type, because guessing "answer" is what glued
	 * the thinking onto the answer. Released as answer text if the turn (or
	 * the message) ends first, so a part the machine never announced loses
	 * nothing. */
	held: Map<string, string>;
	/** Part id → the text routed to the client so far (the part's own text,
	 * without the gap separators between reasoning parts). `partDiverges`
	 * compares a later `part` event against it. */
	routed: Map<string, string>;
	/** The part whose think block is open on the client, if any. */
	openPart: string | null;
	/** That part's message. */
	openMessage?: string;
	/** For the published messages: only the text's own order ends a block (`apart`). */
	published?: boolean;
	/** The last todo list this stream sent, per session (content, status,
	 * priority): opencode re-publishes `todo.updated` with an unchanged list,
	 * and a repeat must not make a new card. Per stream, never per server:
	 * every connection maps the same events, and a shared memory would let
	 * the first viewer's stream swallow the change for every other viewer. */
	todos?: Map<string, string>;
	/** User message ids that already emitted a `user` frame on this stream, so a
	 * message with only file parts (or an empty text part) emits one frame instead
	 * of one per file or none at all. */
	userEmitted?: Set<string>;
}

export function newThinkingState(published = false): ThinkingState {
	return {
		kinds: new Map(),
		held: new Map(),
		routed: new Map(),
		openPart: null,
		todos: new Map(),
		userEmitted: new Set(),
		published,
	};
}

const streamToken = (token: string, partId?: string): AgentStreamUpdate => ({
	type: MessageUpdateType.Stream,
	token,
	...(partId ? { partId } : {}),
});

/** Text of a part of a known kind → frames, opening or closing the thinking
 * block as the kind demands. */
function routeText(
	state: ThinkingState,
	partId: string,
	kind: "text" | "reasoning",
	text: string
): AgentStreamUpdate[] {
	if (!text) return [];
	state.routed.set(partId, (state.routed.get(partId) ?? "") + text);
	if (kind === "reasoning") {
		if (state.openPart === null) {
			state.openPart = partId;
			return [streamToken(THINK_OPEN + text)];
		}
		// A second reasoning part with no answer or tool between: one block.
		const gap = state.openPart === partId ? "" : "\n\n";
		state.openPart = partId;
		return [streamToken(gap + text)];
	}
	return [...closeThinking(state), streamToken(text, partId)];
}

function closeThinking(state: ThinkingState): AgentStreamUpdate[] {
	if (state.openPart === null) return [];
	state.openPart = null;
	return [streamToken(THINK_CLOSE)];
}

/** Held deltas given up on: they become answer text, in arrival order. */
function releaseHeld(state: ThinkingState): AgentStreamUpdate[] {
	const out: AgentStreamUpdate[] = [];
	for (const [partId, text] of state.held) out.push(...routeText(state, partId, "text", text));
	state.held.clear();
	return out;
}

/** Frames that are not part of the transcript's own flow: they never end a
 * thinking block that is still open. */
const isSideChannel = (update: AgentStreamUpdate) =>
	update.type === "usage" ||
	update.type === "childActivity" ||
	update.type === "compaction" ||
	update.type === "queued";

/**
 * Whether a frame arrives apart from the text: at a time of its own, saying nothing of where the
 * thinking ends. The panel's stream closes its block for these, a published part goes on, as it
 * does in the message once loaded.
 */
const apart = (state: ThinkingState, update: AgentStreamUpdate) =>
	isSideChannel(update) ||
	update.type === MessageUpdateType.Elicitation ||
	update.type === MessageUpdateType.Plan ||
	update.type === MessageUpdateType.BackgroundTask ||
	update.type === "user" ||
	(update.type === MessageUpdateType.TurnState && update.state === "running") ||
	(update.type === "messageBoundary" &&
		(update.role === "user" || update.messageId === state.openMessage));

/**
 * Whether a live `part` event replaces text the client already holds rather
 * than extending it. galopin turns a growing text part into deltas, so a
 * `part` event for a part already routed only arrives when its text is not an
 * extension (PROTOCOL.md §7: a non-prefix change under the same id) — the
 * bridge cannot express that as a frame, so it re-syncs the client with a
 * `reset` and the whole snapshot. A shorter prefix or an equal text is no
 * change; text never routed (a part not seen yet) is no divergence.
 */
export function partDiverges(state: ThinkingState, event: NormalizedEvent): boolean {
	if (event.kind !== "part" || event.part.role === "user") return false;
	const part = event.part;
	if (!((part.type === "text" && !part.synthetic) || part.type === "reasoning")) return false;
	const routed = state.routed.get(part.id);
	if (routed === undefined) return false;
	const text = part.text ?? "";
	return !text.startsWith(routed) && !routed.startsWith(text);
}

/** What the thinking state does with one live event's frames: a part event
 * learns the part's type (and releases what waited on it); a delta is routed
 * by it; anything else that produces frames closes an open thinking block. */
function applyThinking(
	state: ThinkingState,
	event: NormalizedEvent,
	frames: () => AgentStreamUpdate[]
): AgentStreamUpdate[] {
	// The model's own text and thinking; a user echo or a backend-injected
	// part keeps its own mapping and, like any other frame, ends the thinking.
	if (
		event.kind === "part" &&
		event.part.role !== "user" &&
		((event.part.type === "text" && !event.part.synthetic) || event.part.type === "reasoning")
	) {
		const part = event.part;
		const kind = part.type === "reasoning" ? "reasoning" : "text";
		// The text contract (PROTOCOL.md §7): a part's first event carries its
		// text so far and growth after that arrives as deltas, so a part whose
		// text the client has adds nothing here.
		state.kinds.set(part.id, kind);
		const out = routeText(state, part.id, kind, state.routed.has(part.id) ? "" : part.text);
		const waiting = state.held.get(part.id);
		if (waiting !== undefined) {
			state.held.delete(part.id);
			out.push(...routeText(state, part.id, kind, waiting));
		}
		if (state.openPart === part.id) state.openMessage = part.messageId;
		return out;
	}
	if (event.kind === "delta") {
		if (event.field !== "text") return [];
		const kind = state.kinds.get(event.partId);
		if (kind) {
			const out = routeText(state, event.partId, kind, event.delta);
			if (state.openPart === event.partId) state.openMessage = event.messageId;
			return out;
		}
		state.held.set(event.partId, (state.held.get(event.partId) ?? "") + event.delta);
		return [];
	}
	const out = frames();
	if (out.every(state.published ? (update) => apart(state, update) : isSideChannel)) return out;
	// The turn moved on (a tool, a boundary, a status): thinking is over, and
	// what never found its part is the answer after all.
	return [...closeThinking(state), ...releaseHeld(state), ...out];
}

/** One part → zero or more panel frames. A part upserts in place on the
 * wire (spec §7's text contract); folded here as its current, whole value —
 * a snapshot read and a live `part` event both call this the same way.
 * `clientMessageId` (the owning message's, when it is a user message) rides
 * onto the `user` frame — the key attachments will use once the attachment
 * store lands; the fold ignores it for now. So does the message's `command`
 * marker (PROTOCOL.md §7): the bubble renders "/name args" and folds the
 * expanded text beneath it. */
function partToUpdates(
	part: Part,
	clientMessageId?: string,
	command?: { name: string; arguments: string },
	imageUrl?: ToolImageUrl
): AgentStreamUpdate[] {
	switch (part.type) {
		case "text": {
			// Synthetic parts are backend-injected, never model text — except
			// the background-task result injection, which is the completion
			// half of a visible parent marker (parsed strictly, never shown
			// as prose). Anything else synthetic stays dropped.
			if (part.synthetic) {
				const shell = parseShellResult(part.text);
				if (shell) {
					return [
						backgroundTaskUpdate(shell.id, shell.state, {
							command: shell.command,
							text: shell.text,
							automatic: true,
						}),
					];
				}
				const parsed = parseBackgroundTaskXml(part.text);
				if (!parsed) return [];
				return [
					backgroundTaskUpdate(parsed.id, parsed.state, {
						summary: parsed.summary,
						text: parsed.text,
						automatic: true,
					}),
				];
			}
			if (!part.text) return [];
			return part.role === "user"
				? [
						{
							type: "user",
							text: part.text,
							...(clientMessageId ? { messageId: clientMessageId } : {}),
							...(command ? { command } : {}),
						},
					]
				: [{ type: MessageUpdateType.Stream, token: part.text, partId: part.id }];
		}
		case "tool": {
			const call = toolCallUpdate(part.callId, part.tool, part.input);
			if (part.status === "pending" || part.status === "running") return [call];
			if (part.status === "error")
				return [call, toolErrorUpdate(part.callId, part.error ?? "The call failed.")];
			const frames: AgentStreamUpdate[] = [
				call,
				toolResultUpdate(
					part.callId,
					part.tool,
					part.input,
					part.output,
					part.attachments,
					imageUrl,
					part.attachmentsOmitted,
					normalizePresented(part.presented, part.callId)
				),
			];
			// A background task's immediate output is the running half of
			// the same marker: the child keeps working after this turn ends.
			// Foreground tasks complete inline (state "completed" with no
			// background ask) and keep their existing tool rendering alone —
			// a marker there would double the subagent card.
			if (part.tool === "task") {
				const parsed = parseBackgroundTaskXml(part.output);
				const askedBackground = part.input?.["background"] === true;
				if (parsed && (parsed.state === "running" || askedBackground)) {
					frames.push(
						backgroundTaskUpdate(parsed.id, parsed.state, {
							callId: part.callId,
							summary: parsed.summary,
							text: parsed.text,
							followUp: isTaskFollowUp(part.input),
						})
					);
				}
			}
			return frames;
		}
		case "compaction": {
			const update: AgentCompactionUpdate = { type: "compaction", auto: part.auto };
			return [update];
		}
		// A reload finds the whole part: its thinking, closed, in the chat's
		// own think-tag wrapping (see `ThinkingState`).
		case "reasoning":
			return part.text ? [streamToken(THINK_OPEN + part.text + THINK_CLOSE)] : [];
		// file/subtask: the diff pane and the polled subagent roster are the
		// panel's surfaces for those, not the transcript fold.
		default:
			return [];
	}
}

export function permissionRequestToUpdate(
	request: PermissionRequest,
	child?: ChildContext
): MessageElicitationRequestUpdate {
	// The card payload lives in `#lib/utils/codeInboxCards.ts` (shared with the
	// Needs-you inbox) — this stays a thin wrap so the stream and the inbox
	// can never drift apart.
	return {
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Request,
		request: permissionToElicitation(withReviewNote(request), child),
	};
}

/**
 * An ask the reviewer sent to the user carries its reason (ADR 0107); one the reviewer is still
 * deciding is marked `reviewing`, so no card is drawn for it yet.
 */
export function withReviewNote(rawRequest: PermissionRequest): PermissionRequest {
	// A relay ask (ADR 0121) is drawn from Cerea's own record, never from what the asking
	// galopin wrote: its metadata and title are replaced here, in the one place every card, inbox
	// row and re-sent ask passes through.
	const request = isRelayAsk(rawRequest) ? relayRequest(rawRequest) : rawRequest;
	const note = reviewNoteFor(request.id);
	const withNote = note && !note.allowed ? { ...request, reviewNote: note.text } : request;
	return isAskHeld(request.id) ? { ...withNote, reviewing: true } : withNote;
}

export function permissionResolvedToUpdate(
	requestId: string,
	decision: string
): MessageElicitationResolvedUpdate {
	const note = reviewNoteFor(requestId);
	return {
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Resolved,
		elicitationId: requestId,
		action: decision === "reject" ? "decline" : "accept",
		resolution: "user",
		...(note?.allowed && decision !== "reject" ? { note: note.text } : {}),
	};
}

/** `question.asked` → the same elicitation mechanism, reusing chat's own
 * `ask_user_question` shape (the user-question tool design): each machine
 * `Question` normalizes to one `select` field — `AskQuestion.svelte` (the
 * card `source: "assistant"` already lifts to the composer for) walks
 * `fields` as a multi-step flow exactly as it does for chat's own tool.
 * `value` is the option's own label, not an index: opencode's reply body
 * wants the chosen labels back verbatim, and this is what
 * `AskQuestion.svelte`'s own submit already collects into `content[name]`.
 *
 * The card payload lives in `#lib/utils/codeInboxCards.ts` (shared with the
 * Needs-you inbox) — this stays a thin wrap so the stream and the inbox
 * can never drift apart. */
export function questionRequestedToUpdate(
	event: {
		requestId: string;
		questions: Question[];
	},
	child?: ChildContext
): MessageElicitationRequestUpdate {
	return {
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Request,
		request: questionToElicitation(event.requestId, event.questions, child),
	};
}

/** `question.resolved` closes that card. `answers` is carried into `content`
 * keyed the same way questionRequestedToUpdate named its fields (`q0`,
 * `q1`, …), so a reloaded transcript still shows what was chosen — the
 * same purpose `content` already serves for chat's own `ask_user_question`. */
export function questionResolvedToUpdate(event: {
	requestId: string;
	answers?: string[][];
	rejected?: true;
}): MessageElicitationResolvedUpdate {
	const content: Record<string, ElicitationValue> = {};
	event.answers?.forEach((answer, i) => (content[`q${i}`] = answer));
	return {
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Resolved,
		elicitationId: event.requestId,
		action: event.rejected ? "decline" : "accept",
		resolution: "user",
		...(event.answers ? { content } : {}),
	};
}

function todoKey(todos: Todo[]): string {
	return JSON.stringify(todos.map((t) => [t.content, t.status, t.priority ?? ""]));
}
/** Records `todos` as the last list this stream sent for the session and
 * says whether it repeats the previous one. Without a stream's state there
 * is nothing to compare against: every list is new. */
function rememberTodos(
	state: ThinkingState | undefined,
	sessionId: string,
	todos: Todo[]
): boolean {
	if (!state) return false;
	state.todos ??= new Map();
	const key = todoKey(todos);
	const same = state.todos.get(sessionId) === key;
	state.todos.set(sessionId, key);
	return same;
}

function todoToUpdate(todos: Todo[], sessionId = ""): MessagePlanUpdate {
	const version = nextPlanVersion(sessionId);
	return {
		type: MessageUpdateType.Plan,
		uuid: `agent-plan-${sessionId}`,
		goal: todos[0]?.content ?? "",
		version,
		steps: todos.map((todo) => ({
			step: todo.content,
			// `cancelled` is the agent dropping the item, not one still to do:
			// `skipped` is the vocabulary the card renders struck through.
			status:
				todo.status === "completed"
					? "completed"
					: todo.status === "in_progress"
						? "in_progress"
						: todo.status === "cancelled"
							? "skipped"
							: "pending",
			...(todo.priority ? { priority: todo.priority } : {}),
		})),
	};
}

function turnStateUpdate(
	state: MessageTurnStateUpdate["state"],
	reason?: string,
	retry?: RetryInfo
): MessageTurnStateUpdate {
	return {
		type: MessageUpdateType.TurnState,
		state,
		serverNow: Date.now(),
		...(reason ? { reason } : {}),
		...(retry ? { retry } : {}),
	};
}

/** The HTTP statuses an error event's `code` may carry (PROTOCOL.md §7) — an
 * ACP backend's JSON-RPC code is negative, a command failure has none, and
 * neither is a provider's answer. */
function isHttpStatus(code: string | undefined): boolean {
	if (!code) return false;
	const status = Number(code);
	return Number.isInteger(status) && status >= 400 && status <= 599;
}

/** A provider refusal's one-line fix, for the statuses that mean the account
 * or the key, not the request. */
const PROVIDER_CREDIT_HINT = " Check the provider's credit or key, or switch model.";

/** The reason a failed turn shows on itself (PROTOCOL.md §7): the provider's
 * own text, framed for a person, plus the one fix worth trying when the
 * provider answered with an auth/payment status. The stored error and the
 * error event are the model/provider's failures by construction, so both get
 * the framing; an empty message (an older galopin) stays empty, which is
 * today's look. */
export function providerRefusalReason(
	message: string | undefined,
	code?: string
): string | undefined {
	if (!message) return undefined;
	const hint = code === "401" || code === "402" || code === "403" ? PROVIDER_CREDIT_HINT : "";
	return `The model's provider refused the request: ${message}${hint}`;
}

/** A stored message's error as the failed turn shows it: framed as a provider refusal unless
 * the machine says it is not one. */
function messageErrorReason(message: { error?: string; errorVerbatim?: boolean }) {
	return message.errorVerbatim ? message.error : providerRefusalReason(message.error);
}

/** galopin's `error` code for a loop it stopped (the loop class's limit is `stop`): the turn was cancelled on
 * purpose, so it is read as finished, with this reason for the view's plain line. */
const LOOP_STOPPED_CODE = "loop_stopped";
/** A turn cut short by the end of the agent process: the `idle` that follows must not end it as done. */
const PROCESS_RESTARTED_CODE = "process_restarted";

/** One live `error` event's reason. A code that reads as an HTTP status marks
 * a provider refusal; anything else (a command that would not run, an ACP
 * failure) already says what happened and shows as it is. */
function errorEventReason(message: string | undefined, code?: string): string | undefined {
	if (!message) return undefined;
	if (isHttpStatus(code)) return providerRefusalReason(message, code);
	return message;
}

/** The reason an `error` event leaves in the caller's tracked `lastAssistantError`, so the `idle`
 * that follows ends the turn on the text the event itself showed, not as done. A later assistant
 * message without an error (a failure the turn went past), or the next `busy`, forgets it. */
export function trackedErrorReason(event: { message: string; code?: string }): string | undefined {
	if (event.code === LOOP_STOPPED_CODE) return LOOP_STOPPED_REASON;
	if (event.code === PROCESS_RESTARTED_CODE) return event.message;
	return errorEventReason(event.message, event.code);
}

/** `status` → turn state (spec §8): `busy`/`retry` are running, `idle` is
 * done unless the turn's last assistant message carries an error — that one
 * bit of context the caller supplies, since a bare `status` event does not
 * repeat it. */
function statusToTurnState(
	status: SessionStatus,
	lastAssistantError: string | undefined,
	detail?: string,
	retry?: RetryInfo
): MessageTurnStateUpdate {
	switch (status) {
		case "busy":
			return turnStateUpdate("running", detail);
		case "retry":
			// Still a running turn, but one waiting on the provider: the retry
			// facts ride along so the view can say so (an older galopin sends none).
			return turnStateUpdate("running", detail, retry);
		case "error":
			return turnStateUpdate("failed", detail ?? lastAssistantError);
		default:
			// The idle after a stopped loop ends the turn as done, with the same reason.
			if (lastAssistantError === LOOP_STOPPED_REASON) {
				return turnStateUpdate("done", LOOP_STOPPED_REASON);
			}
			return turnStateUpdate(lastAssistantError ? "failed" : "done", lastAssistantError);
	}
}

/** One live normalized event → zero or more panel frames. `lastAssistantError`
 * is the bridge's own tiny bit of tracked state (spec §8), consulted only for
 * a `status: "idle"` event. `resolveClientMessageId` is the same idea for a
 * user part's owning message — a `part` event carries only `messageId`, not
 * the message's `clientMessageId`, so the caller (which has already seen the
 * `message` event that named it) supplies the lookup.
 *
 * `child` marks an envelope that belongs to a subagent of the watched
 * session rather than the session itself: its approvals and questions
 * become the same labelled cards the parent renders (carrying the child's
 * session id, so the reply routes to the child's request), while
 * everything else — tokens, tool calls, turn states — stays out of the
 * parent's transcript and surfaces only as a `childActivity` side-channel
 * cue for the subagent card to re-sync on.
 *
 * `thinking` is the per-session memory `delta` routing needs (see
 * `ThinkingState`): the caller keeps one for the connection's lifetime. */
export function eventToUpdates(
	event: NormalizedEvent,
	lastAssistantError?: string,
	resolveClientMessageId?: (messageId: string) => string | undefined,
	child?: ChildContext,
	resolveCommand?: (messageId: string) => { name: string; arguments: string } | undefined,
	imageUrl?: ToolImageUrl,
	sessionId?: string,
	thinking: ThinkingState = newThinkingState()
): AgentStreamUpdate[] {
	// Not part of the turn: it leaves an open thinking block open.
	if (!child && event.kind === "background") {
		return [{ type: "backgroundWork", running: event.running, persistent: event.persistent }];
	}
	if (child) {
		switch (event.kind) {
			case "permission.asked":
				return [permissionRequestToUpdate(event.request, child)];
			case "permission.replied":
				return [permissionResolvedToUpdate(event.requestId, event.decision)];
			case "question.asked":
				return [
					questionRequestedToUpdate(
						{
							requestId: event.request.id,
							questions: event.request.questions,
						},
						child
					),
				];
			case "question.resolved":
				return [
					questionResolvedToUpdate({
						requestId: event.requestId,
						answers: event.answers,
						rejected: event.rejected,
					}),
				];
			default:
				return [{ type: "childActivity", childId: child.childId }];
		}
	}
	return applyThinking(thinking, event, () =>
		liveFrames(
			event,
			lastAssistantError,
			resolveClientMessageId,
			resolveCommand,
			imageUrl,
			sessionId,
			thinking
		)
	);
}

/** The watched session's own event → frames, before thinking is routed.
 * `stream` is the connection's own state (here: the last todo list sent). */
function liveFrames(
	event: NormalizedEvent,
	lastAssistantError: string | undefined,
	resolveClientMessageId: ((messageId: string) => string | undefined) | undefined,
	resolveCommand:
		((messageId: string) => { name: string; arguments: string } | undefined) | undefined,
	imageUrl: ToolImageUrl | undefined,
	sessionId: string | undefined,
	stream: ThinkingState
): AgentStreamUpdate[] {
	switch (event.kind) {
		case "message": {
			// A pure boundary marker (see `AgentMessageBoundaryUpdate`): the
			// message's own text/tool content still arrives as `part` events on
			// the same message, this only names it.
			const boundary: AgentMessageBoundaryUpdate = {
				type: "messageBoundary",
				role: event.message.role,
				messageId: event.message.id,
				...(event.message.role === "user" && event.message.sentBy
					? { sentBy: event.message.sentBy }
					: {}),
			};
			return [boundary];
		}
		case "part": {
			const clientMessageId =
				event.part.role === "user" ? resolveClientMessageId?.(event.part.messageId) : undefined;
			const command =
				event.part.role === "user" ? resolveCommand?.(event.part.messageId) : undefined;
			const updates = partToUpdates(event.part, clientMessageId, command, imageUrl);
			if (event.part.role === "user") {
				const emitted = (stream.userEmitted ??= new Set());
				if (updates.some((u) => u.type === "user")) {
					emitted.add(event.part.messageId);
				} else if (
					clientMessageId &&
					!emitted.has(event.part.messageId) &&
					(event.part.type === "file" || (event.part.type === "text" && !event.part.synthetic))
				) {
					emitted.add(event.part.messageId);
					return [
						{
							type: "user",
							text: "",
							messageId: clientMessageId,
							...(command ? { command } : {}),
						},
					];
				}
			}
			return updates;
		}
		case "delta":
			return []; // routed by part type in `applyThinking`, never here
		case "part.removed":
			return [];
		case "background":
			return []; // routed by `eventToUpdates`, never here
		case "status":
			return [statusToTurnState(event.status, lastAssistantError, event.detail, event.retry)];
		case "permission.asked":
			return [permissionRequestToUpdate(event.request)];
		case "permission.replied":
			return [permissionResolvedToUpdate(event.requestId, event.decision)];
		case "usage":
			return [usageToUpdate(event.usage)];
		case "session":
			return []; // metadata changed; the panel re-reads via its own poll.
		case "queue":
			return [{ type: "queued", queued: event.queued }];
		case "error":
			if (event.code === LOOP_STOPPED_CODE) return [turnStateUpdate("done", LOOP_STOPPED_REASON)];
			return [turnStateUpdate("failed", errorEventReason(event.message, event.code))];
		case "todo":
			// An unchanged list is not an update: no new card, no new version.
			return rememberTodos(stream, sessionId ?? "", event.todos)
				? []
				: [todoToUpdate(event.todos, sessionId)];
		case "question.asked":
			return [
				questionRequestedToUpdate({
					requestId: event.request.id,
					questions: event.request.questions,
				}),
			];
		case "question.resolved":
			return [
				questionResolvedToUpdate({
					requestId: event.requestId,
					answers: event.answers,
					rejected: event.rejected,
				}),
			];
		default:
			return [];
	}
}

/** opencode's own `question` tool result reads
 * `User has answered your questions: "<q1>"="<a, b>", "<q2>"="<c>". You can now…`,
 * answers joined with ", " and "Unanswered" for none. Split back into per-question
 * label lists, using the options to re-split a multi-pick (a label may itself hold
 * ", "); whatever is left over is the text the user typed. Null when the text is
 * not that shape, so a changed upstream wording degrades to no summary. */
export function answersFromQuestionOutput(
	questions: Question[],
	output: string | undefined
): string[][] | null {
	if (!output || questions.length === 0) return null;
	const answers: string[][] = [];
	let cursor = 0;
	for (let i = 0; i < questions.length; i++) {
		const opener = `"${questions[i].question}"="`;
		const start = output.indexOf(opener, cursor);
		if (start < 0) return null;
		const from = start + opener.length;
		const next = questions[i + 1];
		const end = next
			? output.indexOf(`", "${next.question}"="`, from)
			: output.lastIndexOf(`". You can now`);
		if (end < from) return null;
		const joined = output.slice(from, end);
		cursor = end;
		if (joined === "Unanswered") {
			answers.push([]);
			continue;
		}
		if (!questions[i].multiple) {
			answers.push([joined]);
			continue;
		}
		const labels = new Set(questions[i].options.map((o) => o.label));
		const picked: string[] = [];
		let pending: string[] = [];
		for (const piece of joined.split(", ")) {
			pending.push(piece);
			const candidate = pending.join(", ");
			if (labels.has(candidate)) {
				picked.push(candidate);
				pending = [];
			}
		}
		if (pending.length) picked.push(pending.join(", "));
		answers.push(picked);
	}
	return answers;
}

/** A completed `question` tool part, as a reload finds it: the live card came
 * from `question.asked`/`question.resolved`, which a snapshot does not replay,
 * so rebuild the answered card from the call's own input and result. Keyed by
 * the call id — the live card's opencode request id is not on the part — which
 * cannot collide with a live card because a snapshot only precedes live events
 * that come after the question was already answered. */
function answeredQuestionFromPart(part: Part): AgentStreamUpdate[] {
	if (part.type !== "tool" || part.tool !== "question" || part.status !== "completed") return [];
	const questions = Array.isArray(part.input?.questions)
		? (part.input.questions as Question[])
		: [];
	const answers = answersFromQuestionOutput(questions, part.output);
	if (!answers) return [];
	const requestId = `question-call:${part.callId}`;
	return [
		questionRequestedToUpdate({ requestId, questions }),
		questionResolvedToUpdate({ requestId, answers }),
	];
}

/** The reasoning part a snapshot leaves open: the last part of the last
 * message, when the session is busy, so the deltas that follow continue its
 * block. */
function trailingReasoning(transcript: Transcript, published = false): string | null {
	if (transcript.status !== "busy" && transcript.status !== "retry") return null;
	const messages = transcript.messages ?? [];
	// Published, the block goes on over what live does not end it for: a user's message after it,
	// and a part that has no text yet.
	const last = published
		? messages.findLast(({ message }) => message.role === "assistant")
		: messages.at(-1);
	const parts = last?.parts ?? [];
	// Unless it had ended when that message came: then it is a new turn's prompt, not a steer.
	if (published && last?.message.completedAt && last !== messages.at(-1)) return null;
	const part = published ? parts.findLast((p) => !("text" in p) || p.text) : parts.at(-1);
	return part?.type === "reasoning" && part.text ? part.id : null;
}

/** Seed live part routing from a transcript the client holds: each part's type,
 * so a delta for a part announced before it still routes, its text, so a later
 * replacement is seen as one, and the reasoning part whose block is open on the
 * client, if any. */
export function seedThinking(
	transcript: Transcript,
	state: ThinkingState,
	openPart: string | null
): void {
	state.userEmitted?.clear();
	for (const { message, parts } of transcript.messages ?? []) {
		if (
			message.role === "user" &&
			(parts ?? []).some((p) => p.type === "file" || (p.type === "text" && !p.synthetic))
		) {
			(state.userEmitted ??= new Set()).add(message.id);
		}
		for (const part of parts ?? []) {
			if (part.role === "user") continue;
			if (part.id === openPart) state.openMessage = message.id;
			if (part.type !== "reasoning" && !(part.type === "text" && !part.synthetic)) continue;
			state.kinds.set(part.id, part.type);
			if (part.text) state.routed.set(part.id, part.text);
		}
	}
	state.openPart = openPart;
}

/**
 * The session as a resuming client holds it, from the session as it is now and
 * every event between the client's cursor and it; null unless replaying those on
 * top is certain to show what a fresh load would (PROTOCOL.md §8). That is so
 * only for answer text and thinking, after what the client has: anything else
 * in the gap (a user's prompt, a tool or other part, a message announced again,
 * text that replaces text) takes a reset. `last` is the newest message the
 * client has and `open` the reasoning part whose block is open on it (empty:
 * none), both URI-encoded as its cursor carries them; the latter comes back as
 * `openPart`, and an unknown one takes a reset.
 */
export function transcriptAtCursor(
	current: Transcript,
	gap: NormalizedEvent[],
	last: string,
	open: string
): { transcript: Transcript; openPart: string | null } | null {
	const messages = current.messages ?? [];
	const count = messages.findIndex((m) => encodeURIComponent(m.message.id) === last) + 1;
	// Not on the newest page: more was missed than it holds, or it was removed.
	if (last ? count === 0 : current.hasMore) return null;
	const held = messages.slice(0, count);
	const has = new Set(held.map((m) => m.message.id));
	let openPart: string | null = null;
	if (open) {
		const part = held
			.flatMap(({ parts }) => parts ?? [])
			.find((p) => p.type === "reasoning" && encodeURIComponent(p.id) === open);
		if (!part) return null;
		openPart = part.id;
	}
	// Only the newest of them can still take more.
	const closed = new Set(held.slice(0, -1).map((m) => m.message.id));
	const arrived = new Set<string>();
	const announced = new Set<string>();
	const appended = new Map<string, string>();
	for (const event of gap) {
		if (event.kind === "message") {
			if (event.message.role === "user" || has.has(event.message.id)) return null;
			arrived.add(event.message.id);
		} else if (event.kind === "part") {
			const part = event.part;
			if (part.role === "user" || closed.has(part.messageId)) return null;
			if (part.type !== "reasoning" && !(part.type === "text" && !part.synthetic)) return null;
			// Text in a part's event is its first, or replaces what was there.
			if (part.text && (announced.has(part.id) || has.has(part.messageId))) return null;
			announced.add(part.id);
			arrived.add(part.messageId);
		} else if (event.kind === "delta") {
			if (event.role === "user" || closed.has(event.messageId)) return null;
			arrived.add(event.messageId);
			if (event.field === "text" && !announced.has(event.partId)) {
				appended.set(event.partId, (appended.get(event.partId) ?? "") + event.delta);
			}
		} else if (event.kind === "todo" || event.kind === "part.removed") {
			return null;
		}
	}
	if (messages.slice(count).some((m) => !arrived.has(m.message.id))) return null;
	// A delta for a part the client has: what it holds is the text without it.
	let found = 0;
	const atCursor = held.map(({ message, parts }) => ({
		message,
		parts: (parts ?? [])
			.filter((part) => !announced.has(part.id))
			.map((part) => {
				const tail = appended.get(part.id);
				if (tail === undefined || !("text" in part) || !part.text.endsWith(tail)) return part;
				found++;
				return { ...part, text: part.text.slice(0, part.text.length - tail.length) };
			}),
	}));
	if (found !== appended.size) return null;
	return { transcript: { ...current, messages: atCursor }, openPart };
}

/** A transcript's messages → the panel's message frames, in order — the one
 * per-message code path `snapshotToUpdates` and the history route (§6
 * `session.history`'s older pages) share, so a page renders exactly as the
 * same message would have in the snapshot. Nothing but the messages: no
 * permissions, questions, status, todos or usage — live state no older page
 * carries.
 *
 * `openPart`, when given, is a reasoning part still being written (the
 * caller leaves it open, so the deltas that follow continue its block);
 * older pages pass the default and render every part closed. */
export function transcriptMessagesToUpdates(
	transcript: Pick<Transcript, "messages">,
	imageUrl?: ToolImageUrl,
	openPart: string | null = null,
	/** Frames to emit right after the named message's parts (the task plan,
	 * after the message that last wrote it). */
	after?: { messageId: string; updates: AgentStreamUpdate[] },
	/** A message whose failure the caller ends with its own terminal frame
	 * (the snapshot's last turn), so none is emitted here and none doubles. */
	skipFailedFor?: string
): AgentStreamUpdate[] {
	const updates: AgentStreamUpdate[] = [];
	// The protocol types these lists as arrays, but a machine that omits an
	// empty one (Go's nil slices) must degrade to "nothing", not a 500.
	for (const { message, parts } of transcript.messages ?? []) {
		const clientMessageId = message.role === "user" ? message.clientMessageId : undefined;
		const command = message.role === "user" ? message.command : undefined;
		updates.push({
			type: "messageBoundary",
			role: message.role,
			messageId: message.id,
			...(message.role === "user" && message.sentBy ? { sentBy: message.sentBy } : {}),
		});
		const partUpdates: AgentStreamUpdate[] = [];
		for (const part of parts ?? []) {
			if (part.type === "reasoning" && part.id === openPart) {
				partUpdates.push(streamToken(THINK_OPEN + part.text));
				continue;
			}
			partUpdates.push(
				...partToUpdates(part, clientMessageId, command, imageUrl),
				...answeredQuestionFromPart(part)
			);
		}
		if (
			message.role === "user" &&
			clientMessageId &&
			!partUpdates.some((u) => u.type === "user") &&
			(parts ?? []).some((p) => p.type === "file" || (p.type === "text" && !p.synthetic))
		) {
			partUpdates.push({
				type: "user",
				text: "",
				messageId: clientMessageId,
				...(command ? { command } : {}),
			});
		}
		updates.push(...partUpdates);
		if (after && message.id === after.messageId) updates.push(...after.updates);
		// A failed turn ends on its own message: live, each turn's terminal
		// frame lands on the message it closes, so a replay says the same for
		// every failure, not only the last (or the older banners vanish on
		// reload). The provider's HTTP code is not stored with the message, so
		// the credit hint stays live-only.
		if (message.role === "assistant" && message.error && message.id !== skipFailedFor) {
			updates.push(turnStateUpdate("failed", messageErrorReason(message)));
		}
	}
	return updates;
}

/** A block of thinking closed and reopened with nothing between, made one. */
export function joinedThinking(updates: AgentStreamUpdate[]): AgentStreamUpdate[] {
	const out: AgentStreamUpdate[] = [];
	/** Where the block that just closed is, while only side-channel frames follow. */
	let closed: number | undefined;
	for (const update of updates) {
		const whole =
			update.type === MessageUpdateType.Stream && update.partId === undefined
				? update.token
				: undefined;
		const before = closed === undefined ? undefined : out[closed];
		if (whole?.startsWith(THINK_OPEN) && before?.type === MessageUpdateType.Stream) {
			const joined =
				before.token.slice(0, -THINK_CLOSE.length) + "\n\n" + whole.slice(THINK_OPEN.length);
			out[closed as number] = streamToken(joined);
			if (!joined.endsWith(THINK_CLOSE)) closed = undefined;
			continue;
		}
		if (whole?.startsWith(THINK_OPEN) && whole.endsWith(THINK_CLOSE)) closed = out.length;
		else if (!isSideChannel(update)) closed = undefined;
		out.push(update);
	}
	return out;
}

/** A whole snapshot (`session.sync`'s `Transcript`, or an offline read) →
 * the panel frames a fresh mount replays.
 *
 * `thinking`, when the caller goes on to tail the session live, is seeded
 * from it (`seedThinking`), and a reasoning part still being written is left
 * open, so the deltas that follow continue its block instead of starting a
 * second. */
export function snapshotToUpdates(
	transcript: Transcript,
	imageUrl?: ToolImageUrl,
	sessionId?: string,
	thinking?: ThinkingState,
	/** Thinking parts that follow one another are one block, as they are live. */
	joinThinking = false
): AgentStreamUpdate[] {
	const updates: AgentStreamUpdate[] = [];
	let lastAssistantError: string | undefined;
	if (thinking) {
		// What the snapshot below sends is every part's whole text, so that is
		// what the client holds for it.
		thinking.routed.clear();
		seedThinking(transcript, thinking, trailingReasoning(transcript, thinking.published));
	}
	const openPart = thinking?.openPart ?? null;
	// The task plan goes where it last changed: right after the message that
	// holds the last `todowrite` call, never at the end of the transcript
	// (galopin keeps the last list for the session's life, so an end-of-list
	// plan repainted an hours-old plan on the newest turn at every open). With
	// no `todowrite` among these messages (none at all, or only on an older page
	// the snapshot does not carry) nothing is emitted. The list is remembered
	// either way, so an identical live `todo` event is not a change.
	const todos = transcript.todos ?? [];
	let planAfter: { messageId: string; updates: AgentStreamUpdate[] } | undefined;
	if (todos.length) {
		rememberTodos(thinking, sessionId ?? "", todos);
		const last = [...(transcript.messages ?? [])]
			.reverse()
			.find(({ parts }) => (parts ?? []).some((p) => p.type === "tool" && p.tool === "todowrite"));
		if (last) {
			planAfter = {
				messageId: last.message.id,
				updates: [todoToUpdate(todos, sessionId)],
			};
		}
	}
	let lastAssistantId: string | undefined;
	for (const { message } of transcript.messages ?? []) {
		if (message.role === "assistant") {
			lastAssistantId = message.id;
			lastAssistantError = messageErrorReason(message);
		}
	}
	// The last assistant's ending is the snapshot's final frame below (it
	// follows the live status); every earlier failed turn closes in place.
	const history = transcriptMessagesToUpdates(
		transcript,
		imageUrl,
		openPart,
		planAfter,
		lastAssistantId
	);
	updates.push(...(joinThinking ? joinedThinking(history) : history));
	// The follow-ups the machine holds for the running turn, always, empty included: every
	// snapshot (a first connect, a reconnect, a reload) replaces what a client shows, so a
	// stale waiting entry never survives it. Part of the snapshot, so before historyDone.
	updates.push({ type: "queued", queued: transcript.queued ?? [] });
	for (const permission of transcript.permissions ?? []) {
		updates.push(permissionRequestToUpdate(permission));
	}
	// The turn may be waiting on a question: a snapshot does not replay
	// question.asked, so offer the ask again from the machine's pending list.
	for (const question of transcript.questions ?? []) {
		updates.push(
			questionRequestedToUpdate({ requestId: question.id, questions: question.questions })
		);
	}
	updates.push(
		statusToTurnState(transcript.status, lastAssistantError, undefined, transcript.retry)
	);
	// After history, never before it: a fresh mount's first paint should show
	// the transcript before the meter, same order a live turn would deliver
	// them in (the usage event trails the turn's own parts).
	if (transcript.usage) updates.push(usageToUpdate(transcript.usage));
	return updates;
}

/** The trailing assistant message's error, if any — what a caller holding a
 * live connection open past this snapshot should seed its own tracked
 * `lastAssistantError` with (spec §8), so a `status: "idle"` event arriving
 * later without a fresh `message` event still maps to the right terminal
 * state. Returned as the failed turn shows it (`providerRefusalReason`), the
 * same shape the fold's own tracking carries. */
export function lastAssistantErrorOf(transcript: Transcript): string | undefined {
	let lastAssistantError: string | undefined;
	const running = transcript.status === "busy" || transcript.status === "retry";
	for (const { message } of transcript.messages ?? []) {
		if (message.role === "assistant") lastAssistantError = messageErrorReason(message);
		// A prompt under a running turn: the failure above it was an earlier turn's.
		else if (running) lastAssistantError = undefined;
	}
	return lastAssistantError;
}

/** Every user message's `clientMessageId`, by message id — what a caller
 * holding a live connection open past this snapshot should seed its own
 * tracked lookup with, so a `part` event arriving later for a message this
 * snapshot already carried still resolves its `clientMessageId` (a `part`
 * event names only `messageId`, never the owning message's own fields). */
export function userMessageIdsOf(transcript: Transcript): Map<string, string> {
	const ids = new Map<string, string>();
	for (const { message } of transcript.messages ?? []) {
		if (message.role === "user" && message.clientMessageId) {
			ids.set(message.id, message.clientMessageId);
		}
	}
	return ids;
}

/** The snapshot's command markers, by message id — the seed for the same
 * live lookup `eventToUpdates` threads into user frames (PROTOCOL.md §7):
 * a marker rides the message, the panel's bubble renders from it. */
export function commandMarkersOf(
	transcript: Transcript
): Map<string, { name: string; arguments: string }> {
	const markers = new Map<string, { name: string; arguments: string }>();
	for (const { message } of transcript.messages ?? []) {
		if (message.role === "user" && message.command) {
			markers.set(message.id, message.command);
		}
	}
	return markers;
}

/** A replayed run of envelopes (`session.sync`'s `events` branch, when the
 * machine's ring buffer still holds the gap) → panel frames, threading
 * `lastAssistantError` and the user-message-id lookup across them the same
 * way a live tail would. Returns both tracked values too, so the caller can
 * keep tracking them for whatever arrives after.
 *
 * `childOf` names the subagent context for envelopes that belong to a
 * descendant of the watched session (matched on the envelope's own
 * session id): their approvals/questions fold as labelled cards and their
 * content folds to `childActivity`, never touching the parent's tracked
 * turn state. */
export function foldEnvelopeEvents(
	envelopes: Envelope[],
	initialLastAssistantError?: string,
	initialUserMessageIds?: Map<string, string>,
	childOf?: (sessionId: string) => ChildContext | undefined,
	initialCommandMarkers?: Map<string, { name: string; arguments: string }>,
	imageUrl?: ToolImageUrl,
	thinking: ThinkingState = newThinkingState()
): {
	updates: AgentStreamUpdate[];
	lastAssistantError: string | undefined;
	userMessageIds: Map<string, string>;
	commandMarkers: Map<string, { name: string; arguments: string }>;
} {
	let lastAssistantError = initialLastAssistantError;
	const userMessageIds = new Map(initialUserMessageIds ?? []);
	const commandMarkers = new Map(initialCommandMarkers ?? []);
	const updates: AgentStreamUpdate[] = [];
	for (const { sessionId, event } of envelopes) {
		const child = childOf?.(sessionId);
		if (!child && event.kind === "message") {
			if (event.message.role === "assistant") {
				lastAssistantError = messageErrorReason(event.message);
			} else if (event.message.clientMessageId) {
				userMessageIds.set(event.message.id, event.message.clientMessageId);
			}
			if (event.message.role === "user" && event.message.command) {
				commandMarkers.set(event.message.id, event.message.command);
			}
		}
		// A new turn forgets the last one's failure.
		if (!child && event.kind === "status" && event.status === "busy") {
			lastAssistantError = undefined;
		}
		// A failed turn's reason stays through the `idle` that follows the error event. When the
		// message already recorded it, its own framing is kept.
		if (!child && event.kind === "error") {
			const reason = trackedErrorReason(event);
			if (reason && !lastAssistantError?.includes(reason)) lastAssistantError = reason;
		}
		updates.push(
			...eventToUpdates(
				event,
				lastAssistantError,
				(messageId) => userMessageIds.get(messageId),
				child,
				(messageId) => commandMarkers.get(messageId),
				imageUrl,
				sessionId,
				thinking
			)
		);
	}
	return { updates, lastAssistantError, userMessageIds, commandMarkers };
}

/** A frame's identity for seam de-duplication (the SSE bridge, spec §8):
 * the same item never twice, keyed by wire identity rather than content
 * (R4's fix — a token equal to an earlier one, or a repeated user message
 * like "yes", must never be dropped). */
export function frameKey(update: AgentStreamUpdate): string | null {
	switch (update.type) {
		case MessageUpdateType.Tool:
			return `t:${update.uuid}:${update.subtype}`;
		case MessageUpdateType.Elicitation:
			return update.subtype === MessageElicitationUpdateType.Request
				? `q:${update.request.elicitationId}`
				: `r:${update.elicitationId}`;
		case MessageUpdateType.BackgroundTask:
			// One marker per child per state: a re-delivered running frame
			// (a snapshot replayed over a live tail) never doubles the card,
			// and the completion lands once. Keyed by wire identity (child
			// id, spawning call, state), never by the result text.
			return `b:${update.taskId}:${update.callId ?? ""}:${update.state}`;
		default:
			// Stream tokens, user echoes, plan snapshots and turn states are
			// never de-duplicated by content — identity for those is the
			// envelope's (epoch, seq), which the bridge's cursor already
			// guarantees delivers each exactly once.
			return null;
	}
}
