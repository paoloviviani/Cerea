import type { ToolCall, ToolResult, FileUndo } from "#lib/types/Tool.ts";
import type { PlanStep } from "#lib/types/Plan.ts";
import type { TurnStatus } from "#lib/types/TurnState.ts";
import type {
	ElicitationAction,
	ElicitationRequestPayload,
	ElicitationResolution,
	ElicitationValue,
} from "#lib/types/McpElicitation.ts";
import type { RunOutcome } from "#lib/utils/execution/protocol.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import type { AgentSessionCard } from "#lib/types/AgentSession.ts";
import type { TurnStats } from "#lib/types/TurnStats.ts";

/**
 * Live only, never stored: on an update read from the public API, the number of the logged event
 * it arrived with. What it draws is all from that event or earlier ones.
 */
export type MessageUpdate = AnyMessageUpdate & { eventNumber?: number };

type AnyMessageUpdate =
	| MessageStatusUpdate
	| MessageTitleUpdate
	| MessageToolUpdate
	| MessageStreamUpdate
	| MessageArtifactDraftUpdate
	| MessageToolDraftUpdate
	| MessageFileUpdate
	| MessageFinalAnswerUpdate
	| MessageReasoningUpdate
	| MessageRouterMetadataUpdate
	| MessageTurnStatsUpdate
	| MessageElicitationUpdate
	| MessagePlanUpdate
	| MessageSubAgentUpdate
	| MessageBrowseUpdate
	| MessageMemoryUpdate
	| MessageTurnStateUpdate
	| MessageBackgroundTaskUpdate
	| MessageCodeExecutionUpdate
	| MessageAgentSessionUpdate
	| MessageCompactionUpdate;

export enum MessageUpdateType {
	Status = "status",
	Title = "title",
	Tool = "tool",
	Stream = "stream",
	ArtifactDraft = "artifactDraft",
	ToolDraft = "toolDraft",
	File = "file",
	FinalAnswer = "finalAnswer",
	Reasoning = "reasoning",
	RouterMetadata = "routerMetadata",
	TurnStats = "turnStats",
	Elicitation = "elicitation",
	Plan = "plan",
	SubAgent = "subAgent",
	Browse = "browse",
	Memory = "memory",
	TurnState = "turnState",
	BackgroundTask = "backgroundTask",
	CodeExecution = "codeExecution",
	AgentSession = "agentSession",
	Compaction = "compaction",
}

/**
 * In-band turn lifecycle transition (see TurnState). Delivered on the same
 * channel as every other update so a subscriber learns about parks, resumes
 * and endings without a side channel, and replay reproduces the history.
 * Times are epoch milliseconds; `serverNow` is stamped at emission so the
 * client can correct clock skew and render true remaining time.
 */
export interface MessageTurnStateUpdate {
	type: MessageUpdateType.TurnState;
	state: TurnStatus;
	serverNow: number;
	/** Absolute deadline, present when state === "waiting". */
	until?: number;
	reason?: string;
	error?: string;
	/** A code session waiting to retry a failing model provider: attempt,
	 * the provider's message, epoch ms of the next try. */
	retry?: { attempt: number; message: string; next?: number };
}

// Status
export enum MessageUpdateStatus {
	Started = "started",
	Error = "error",
	Finished = "finished",
	KeepAlive = "keepAlive",
}
export interface MessageStatusUpdate {
	type: MessageUpdateType.Status;
	status: MessageUpdateStatus;
	message?: string;
	statusCode?: number;
}

// Everything else
export interface MessageTitleUpdate {
	type: MessageUpdateType.Title;
	title: string;
	/** Whether the model named the chat, or `title` is the trimmed-sentence fallback. */
	source?: "model" | "fallback";
	/** The model-asking attempts made so far, this one included. */
	attempts?: number;
}
export interface MessageStreamUpdate {
	type: MessageUpdateType.Stream;
	token: string;
	/** Length of the original token. Used for compressed/persisted stream markers where token is empty. */
	len?: number;
	/** Live only, never stored: the content from this offset on is replaced by `token`. */
	replaceFrom?: number;
	/** The backend part this token belongs to (the code agent's own streams):
	 * a later token of the same part keeps extending its text block even when a
	 * row (a permission card, a tool) arrived in between, so a row never splits
	 * a text part. */
	partId?: string;
}

/**
 * Live preview of an `artifact` tool call while its arguments stream in.
 * Ephemeral by design: it never touches `message.content` — the executed
 * call's canonical `<artifact>` block (a Stream update) is the only thing
 * that persists into the transcript. The panel shows the latest draft per
 * tool call as a streaming block until that canonical block replaces it; an
 * `update` draft (no content) renders as an "Editing…" placeholder, and a
 * draft with no fields yet renders as "Writing…".
 */
export interface MessageArtifactDraftUpdate {
	type: MessageUpdateType.ArtifactDraft;
	/** Provider-issued tool_call id, so newer drafts replace older ones. */
	toolCallId: string;
	command?: string;
	identifier?: string;
	artifactType?: string;
	title?: string;
	content: string;
	/**
	 * True once the `content` string's closing quote has streamed in — the
	 * tool-call arguments are complete, so the draft's content is the artifact's
	 * final content even though the call has not executed yet. Absent on drafts
	 * from before this field existed (treated as incomplete).
	 */
	contentComplete?: boolean;
}

/**
 * Live progress of a tool call whose arguments are still streaming in (a model
 * writing a whole file into one call). Ephemeral like an artifact draft: a newer
 * one replaces the older from the same call, it is never logged, and it is
 * dropped when the call runs, fails or the answer ends.
 */
export interface MessageToolDraftUpdate {
	type: MessageUpdateType.ToolDraft;
	/** `index-N`: the call's position in its round. */
	toolCallId: string;
	name: string;
	/** Argument bytes received so far. */
	bytes: number;
}

// Tool updates (for MCP and function calling)
export enum MessageToolUpdateType {
	Call = "call",
	Result = "result",
	Error = "error",
	ETA = "eta",
	Progress = "progress",
}

interface MessageToolUpdateBase<TSubtype extends MessageToolUpdateType> {
	type: MessageUpdateType.Tool;
	subtype: TSubtype;
	uuid: string;
}

export interface MessageToolCallUpdate extends MessageToolUpdateBase<MessageToolUpdateType.Call> {
	call: ToolCall;
	/**
	 * The call went to one of Cerea's own tools, not a connector's of the same name: only then
	 * may the card word it as Cerea's. Absent on calls stored before this field existed.
	 */
	builtin?: true;
	/**
	 * Reasoning that led to this round of calls (set on the round's first call
	 * update). Lets history replay re-attach reasoning to the right assistant
	 * message; absent on messages persisted before this field existed.
	 */
	reasoning?: string;
	/**
	 * Visible text the model streamed before this round's tool calls (set on
	 * the round's first call update), e.g. "Let me check that." Lets history
	 * replay keep the preamble on its own round's assistant message instead of
	 * moving it after the tool results; absent on messages persisted before
	 * this field existed.
	 */
	content?: string;
	/**
	 * Original provider-issued tool_call id and raw JSON arguments string, as
	 * sent by the model (set on every Call update; argumentsRaw only when it
	 * validates as JSON — a malformed string is never persisted here, since
	 * replaying invalid JSON in a historical tool call could get the whole
	 * continuation rejected by providers that validate the field). Replay
	 * uses argumentsRaw when present for byte-accurate arguments instead of
	 * reserializing the sanitized primitive parameters; the emitted
	 * tool_call_id is always the
	 * normalized one regardless (see toToolCallId in prepareFiles.ts), so
	 * originalId is captured for future fidelity but not replayed as-is.
	 * Absent on messages persisted before this field existed, or if the
	 * provider's response omitted an id.
	 */
	originalId?: string;
	argumentsRaw?: string;
	/**
	 * The call ran without an approval card because its connector marks the tool read-only
	 * (Ask mode). Shown on the tool row so the user can see why it was not asked.
	 */
	readOnlyNoAsk?: true;
	/**
	 * Set when a code run made this call through its `tools` module (ADR 0141): the uuid of the
	 * `execute_code` call that made it. The call is part of the run, not of the model's own turn:
	 * the page shows it folded under the run, and a replay to the model leaves it out (the model
	 * sees what the run printed, never the calls behind it).
	 */
	parentUuid?: string;
}

export interface MessageToolResultUpdate extends MessageToolUpdateBase<MessageToolUpdateType.Result> {
	result: ToolResult;
}

export interface MessageToolErrorUpdate extends MessageToolUpdateBase<MessageToolUpdateType.Error> {
	message: string;
}

export interface MessageToolEtaUpdate extends MessageToolUpdateBase<MessageToolUpdateType.ETA> {
	eta: number;
}

export interface MessageToolProgressUpdate extends MessageToolUpdateBase<MessageToolUpdateType.Progress> {
	progress: number;
	total?: number;
	message?: string;
}

export type MessageToolUpdate =
	| MessageToolCallUpdate
	| MessageToolResultUpdate
	| MessageToolErrorUpdate
	| MessageToolEtaUpdate
	| MessageToolProgressUpdate;

export enum MessageReasoningUpdateType {
	Stream = "stream",
	Status = "status",
}

export type MessageReasoningUpdate = MessageReasoningStreamUpdate | MessageReasoningStatusUpdate;

export interface MessageReasoningStreamUpdate {
	type: MessageUpdateType.Reasoning;
	subtype: MessageReasoningUpdateType.Stream;
	token: string;
}
export interface MessageReasoningStatusUpdate {
	type: MessageUpdateType.Reasoning;
	subtype: MessageReasoningUpdateType.Status;
	status: string;
}

export interface MessageFileUpdate {
	type: MessageUpdateType.File;
	name: string;
	sha: string;
	mime: string;
	/** Set when a privacy rule withheld the file: it is listed, and no tool may read it. */
	withheld?: { rule: string; pipeline?: string };
}
export interface MessageFinalAnswerUpdate {
	type: MessageUpdateType.FinalAnswer;
	text: string;
	interrupted: boolean;
}
export interface MessageRouterMetadataUpdate {
	type: MessageUpdateType.RouterMetadata;
	route: string;
	model: string;
	/** The upstream provider the gateway reported (a free-form header, not a closed set). */
	provider?: string;
}

/**
 * The numbers for the turn so far, cumulative over its model calls: each one
 * replaces the last. Folded into `Message.stats`, never kept in `updates`.
 */
export interface MessageTurnStatsUpdate {
	type: MessageUpdateType.TurnStats;
	stats: TurnStats;
}

export enum MessageElicitationUpdateType {
	Request = "request",
	Resolved = "resolved",
}

export enum MessageCodeExecutionUpdateType {
	Request = "request",
	Resolved = "resolved",
	/**
	 * Files a code block or an artifact cell produced, persisted like a tool
	 * run's (see `MessageCodeExecutionOutputsUpdate`).
	 */
	Outputs = "outputs",
}

export interface MessageCodeExecutionRequestUpdate {
	type: MessageUpdateType.CodeExecution;
	subtype: MessageCodeExecutionUpdateType.Request;
	/** uuid of the parked call row the browser answers against. */
	executionId: string;
	/** The code the browser's ExecutionSession runs. */
	code: string;
	/**
	 * uuid of the `execute_code` tool call this request belongs to, so the
	 * chat shows one card for the run instead of a tool row plus a card.
	 * Absent on messages stored before it was recorded.
	 */
	toolUuid?: string;
	/** Epoch ms of the sweeper's backstop deadline; shown like a 2026-era prompt (no countdown). */
	expiresAt?: number;
	/**
	 * `server`: the code runs in a sandbox on the server (ADR 0115), so the page shows the card
	 * and waits for the resolved update instead of running the code in its own Pyodide.
	 */
	runner?: "server";
}

/**
 * The run outcome the browser posted back, persisted for replay. `outcome`
 * never carries file bytes or sandbox paths: the worker filesystem dies with
 * the page load, so a path replayed from here would be a dead reference — the
 * live run's own files still show through the session-only RunsStore →
 * RunOutput → FileCard path while the tab holds them.
 *
 * `files`, when present, is the durable side: deliverables the browser
 * uploaded to the server-side output store (kept for the retention period, per-user, access
 * controlled like a message attachment — see
 * `#lib/server/execution/deliverables.ts`). A download card on replay, on
 * reload, or from another device renders from these references, addressed by
 * conversation + sha256, never from `outcome`.
 */
export interface MessageCodeExecutionResolvedUpdate {
	type: MessageUpdateType.CodeExecution;
	subtype: MessageCodeExecutionUpdateType.Resolved;
	executionId: string;
	outcome: RunOutcome;
	files?: PersistedDeliverableRef[];
}

/**
 * The persisted output files of a run the browser started on its own — an
 * auto-running or manually run chat code block, or an artifact cell — as
 * opposed to an `execute_code` tool run, whose files ride on its `Resolved`
 * update. One record per settled run, appended to the assistant message the
 * code belongs to, so every produced file is retained and shown the same way
 * however it was produced: same store, same caps and TTL, same file artifact.
 */
export interface MessageCodeExecutionOutputsUpdate {
	type: MessageUpdateType.CodeExecution;
	subtype: MessageCodeExecutionUpdateType.Outputs;
	/** The run's key (`chatRunKey` / `artifactRunKey`), so a replayed block finds its own files. */
	runKey: string;
	files: PersistedDeliverableRef[];
}

export type MessageCodeExecutionUpdate =
	| MessageCodeExecutionRequestUpdate
	| MessageCodeExecutionResolvedUpdate
	| MessageCodeExecutionOutputsUpdate;

export type MessageElicitationUpdate =
	MessageElicitationRequestUpdate | MessageElicitationResolvedUpdate;

export interface MessageElicitationRequestUpdate {
	type: MessageUpdateType.Elicitation;
	subtype: MessageElicitationUpdateType.Request;
	request: ElicitationRequestPayload;
	/**
	 * Epoch ms. Only a 2025-era prompt has one — it blocks a live request. A 2026-era
	 * prompt is answered out of band and never expires, so the UI shows no countdown.
	 */
	expiresAt?: number;
	/** Only set when exactly one call was in flight; MCP does not link the two. */
	toolUuid?: string;
}

/** Always emitted, even when nobody answered, so replay never shows a form still waiting. */
export interface MessageElicitationResolvedUpdate {
	type: MessageUpdateType.Elicitation;
	subtype: MessageElicitationUpdateType.Resolved;
	elicitationId: string;
	action: ElicitationAction;
	resolution: ElicitationResolution;
	/** Set when the reviewer answered: "Auto-allowed by the approval model" (ADR 0107). */
	note?: string;
	/** What was submitted, so a reloaded transcript can still show the answers. */
	content?: Record<string, ElicitationValue>;
}

/**
 * Snapshot of the plan after an `update_plan` call. Plain JSON only (no Date):
 * it travels the JSONL stream and is persisted verbatim in `Message.updates`.
 * The authoritative current state lives on `Conversation.plan`.
 */
export interface MessagePlanUpdate {
	type: MessageUpdateType.Plan;
	/** uuid of the update_plan tool call that produced this state. */
	uuid: string;
	goal: string;
	steps: PlanStep[];
	/** Model-authored one-line changelog for this update. */
	explanation?: string;
	version: number;
}

/**
 * `background`: the user moved it to a background task; it carries on there (ADR 0143).
 * `waiting`: it paused on a call the person has to approve, and the turn is parked on that card (ADR 0147).
 */
export type SubAgentStatus = "running" | "waiting" | "done" | "failed" | "stopped" | "background";

/** One tool call a sub-agent made, as the card's step list shows it. */
export interface SubAgentStep {
	/** The tool's name, as the sub-agent called it. */
	tool: string;
	/** What it did, short and readable ("searching ...", "reading ..."). */
	label: string;
	outcome: "running" | "ok" | "error" | "refused";
	/** The call replaced a file of the user's computer that can be put back. */
	undo?: FileUndo;
}

/**
 * The state of one sub-agent (`delegate` or `research`), re-sent whole as it
 * works: a later update with the same `uuid` replaces the earlier one, in the
 * stored message and in a live view alike, so a run of 25 steps stores one
 * record. The answer itself is the delegate call's ordinary Tool result; this
 * carries what the card shows around it. Plain JSON only (no Date): it travels
 * the JSONL stream and is persisted in `Message.updates`.
 */
export interface MessageSubAgentUpdate {
	type: MessageUpdateType.SubAgent;
	/** uuid of the delegate/research tool call that started this sub-agent. */
	uuid: string;
	title: string;
	/** The model the sub-agent runs on. */
	model: string;
	/** Set for the research preset. */
	preset?: "research";
	status: SubAgentStatus;
	/** What it is doing right now, for the live status line. */
	activity?: string;
	steps: SubAgentStep[];
}

export type BrowseStatus = "running" | "waiting" | "done" | "failed" | "stopped";

/** One action the browsing sub-agent took, as the card's step list shows it. */
export interface BrowseStep {
	id: number;
	/** What it did, in a few words: "Click 'Search'". */
	action: string;
	/** The title of the page it ran on. */
	page?: string;
	state: "running" | "ok" | "error" | "refused" | "denied";
	/** A short outcome: "clicked", "refused by you". */
	note?: string;
}

/**
 * The state of one `browse` call (ADR 0116), re-sent whole as the sub-agent works: a later update
 * with the same `uuid` replaces the earlier one, in the stored message and in a live view alike.
 * The result itself is the call's ordinary Tool result; this carries what the card shows around
 * it. A pending approval is its own elicitation card, right after this one. Plain JSON only.
 */
export interface MessageBrowseUpdate {
	type: MessageUpdateType.Browse;
	/** uuid of the `browse` tool call. */
	uuid: string;
	goal: string;
	/** The model the sub-agent runs on. */
	model: string;
	/** The agent sees screenshots of the page (its model takes images); false: the page as text only. */
	vision?: boolean;
	status: BrowseStatus;
	/** Where the browser is: this desktop app's own (ADR 0122), or one of the user's computers. */
	where?: { kind: "window" } | { kind: "computer"; name: string };
	activity?: string;
	/** Set while the loop waits for the user: the sentence they are asked about. */
	waitingOn?: string;
	/** The user took the browser over: the task waits for them to hand it back. */
	driving?: boolean;
	steps: BrowseStep[];
	/** The page the browser ended on. */
	finalUrl?: string;
	stoppedReason?: string;
	/**
	 * What the runtime said went wrong (`StopDetail`: `window_gone`, `too_large`, `unreachable`,
	 * `incompatible`, ...). The card chooses its plain sentence from this, never from `where`.
	 */
	stopDetail?: string;
	/**
	 * The runtime's own words for why an approval was refused, verbatim: the card shows it instead
	 * of the plain reason, because it is the one thing that can say what went wrong so a user can
	 * act on it.
	 */
	stopNote?: string;
	/** The title of the page left open for the user when the task ended. */
	leftOpen?: string;
	/** The task continued on a page the previous task left open, and that page had changed. */
	pageChanged?: boolean;
}

/**
 * A `remember` or `forget` call that changed what is stored about the person.
 *
 * Emitted so the write is **visible where it happened**. Memory is the one
 * tool here that edits something outside the conversation and outlives it,
 * and it is deliberately not behind the approval gate (ADR 0075) — a card
 * asking permission for every fact would train people to click through, and
 * the call has no external reach and costs nothing. Showing the write
 * afterwards, with a way to undo it, is the safeguard instead of asking
 * first.
 *
 * `memoryId` is what makes the undo possible: it is the row to delete for a
 * `remembered`. A `forgot` carries no id — the row is gone — so undoing one
 * re-creates the fact from `text`, which is why the text is carried in full
 * rather than referenced.
 *
 * Plain JSON only (no Date): it travels the JSONL stream and is persisted
 * verbatim in `Message.updates`.
 */
export interface MessageMemoryUpdate {
	type: MessageUpdateType.Memory;
	/** uuid of the remember/forget tool call that produced this. */
	uuid: string;
	/**
	 * `file_added` and `file_replaced` are the knowledge-file tools (`add_knowledge_file`,
	 * `replace_knowledge_file`): `text` is the file's name, `documentId` the stored row, `scope`
	 * where it went (the project's files, or a knowledge base: `knowledgeBaseId` and its name),
	 * and the card offers Remove (added) or only Open (replaced: the old text is gone).
	 */
	action: "remembered" | "forgot" | "file_added" | "file_replaced";
	/** The fact, as stored or as removed; the file's name for the file actions. */
	text: string;
	/** The project file, present for `file_added` and `file_replaced`. */
	documentId?: string;
	/** The stored row, present only for `remembered`. */
	memoryId?: string;
	/**
	 * Present when the write was to a project's shared notes
	 * (`remember_for_project` / `forget_for_project`) rather than the person's
	 * own: names the list so the card's undo calls the project's route.
	 */
	scope?: "project" | "knowledge_base";
	projectId?: string;
	/** For `scope: "knowledge_base"`: the base the file went to, for the card and its Remove. */
	knowledgeBaseId?: string;
	knowledgeBaseName?: string;
	/** What a file came from, for the card: a file or artifact name, or a site. */
	source?: string;
}

/**
 * A background subagent's lifecycle marker (opencode 1.18.32 task
 * background:true, behind OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS).
 *
 * The task tool returns immediately with state "running" while the child
 * keeps working after its parent turn ends; opencode later injects a
 * synthetic `<task>` message with state "completed" or "error" carrying the
 * result. Both fold here — never as model text — so the parent shows one
 * visible marker per background child: running, then completed or failed.
 *
 * `taskId` is the child session id (the `<task id>` / tool metadata); `callId`
 * is the parent's task tool call that spawned it, when known (a synthetic
 * result names only the child, so it carries no call). `followUp` means the
 * call resumed that child with `task_id` rather than spawning it; `automatic`
 * means the frame came from opencode's own synthetic injection rather than a
 * model-authored tool result. Plain JSON only: it travels the agent SSE
 * bridge and is persisted verbatim in `Message.updates`.
 */
export interface MessageBackgroundTaskUpdate {
	type: MessageUpdateType.BackgroundTask;
	/** The child session id, or the background command's shell id. */
	taskId: string;
	/** Set on a background command's result: the command that ran. */
	command?: string;
	/** The parent's task tool call, when the frame is anchored on one. */
	callId?: string;
	/** `cancelled` is a command's only. */
	state: "running" | "completed" | "error" | "cancelled";
	/** The `<summary>` line opencode composed ("Background task started…"). */
	summary?: string;
	/** The result text (completed/error), or the guidance text (running). */
	text?: string;
	/** The call carried `task_id`: a follow-up to this child, not a spawn. */
	followUp?: boolean;
	/** From opencode's synthetic injection, not from a tool result. */
	automatic?: boolean;
}

/**
 * A coding-agent session the turn started or prompted (ADR 0106): the
 * conversation keeps a card for it. Emitted by `agent_start` / `agent_send`.
 */
export interface MessageAgentSessionUpdate extends AgentSessionCard {
	type: MessageUpdateType.AgentSession;
}

/**
 * Earlier messages are being summarised for the model before this answer (the user still sees them
 * all). At the start of the answer that triggered it; a later one replaces the earlier in place.
 */
export interface MessageCompactionUpdate {
	type: MessageUpdateType.Compaction;
	status: "running" | "done" | "failed";
	/** The summary, when `status` is "done". */
	summary?: string;
}
