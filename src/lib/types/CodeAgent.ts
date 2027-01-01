import type { ObjectId } from "mongodb";
import type { AgentMessage } from "#lib/api/v3/agentTimeline.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { Message, MessageFile } from "#lib/types/Message.ts";
import type { GalopinUpgradeCapability, UpgradeRun } from "#lib/galopinUpgrade.ts";
import type { Backend, CredentialState, Machine, Policy } from "#lib/types/machineProtocol.ts";
import {
	type MessageBackgroundTaskUpdate,
	type MessageElicitationRequestUpdate,
	type MessageElicitationResolvedUpdate,
	type MessagePlanUpdate,
	type MessageStreamUpdate,
	type MessageToolCallUpdate,
	type MessageToolErrorUpdate,
	type MessageToolResultUpdate,
	type MessageTurnStateUpdate,
} from "#lib/types/MessageUpdate.ts";

/**
 * The `/code` surface: a remote-control panel for coding agents, NOT a chat
 * mode.
 *
 * This surface has no conversation; it is a top-level route that drives galopin (which
 * runs `opencode` or an ACP agent on the person's own machine) through the
 * Cerea server. The browser never talks to the machine directly.
 *
 * Persistence split, by design: the machine owns sessions and worktrees; Cerea
 * persists only pairing/device records (Mongo, `codeDevices`) and proxies
 * live agent state. Live state is a rendering concern, never mirrored into
 * Mongo — there is deliberately no second agent store.
 *
 * The update union below follows the discriminated-union style of
 * `MessageUpdate` (`#lib/types/MessageUpdate.ts`) but is agent-specific and
 * does NOT overload chat's union: these frames travel the agent SSE bridge
 * (`api/v2/code/agents/[id]/stream`), never the chat JSONL stream.
 */

/**
 * The agent SSE bridge carries the chat's own update shapes (`MessageUpdate`)
 * wherever a chat shape exists — stream tokens, tool call/result/error, plan,
 * elicitation request/resolution, turn state — so the transcript is folded by
 * the same machinery that renders a conversation. Two frames have no chat
 * counterpart and are agent-only:
 *
 * - `user`: the person's message, echoed back by the daemon. Chats author
 *   their user messages client-side, so chat's stream union has no such
 *   frame; an agent transcript is a replay of the daemon's log, and the log
 *   owns both sides.
 * - there is deliberately no diff frame: changed files live in the side
 *   pane, which fetches the daemon's checkout diff itself.
 *
 * Frames are plain JSON (no Dates), like everything else on this wire.
 */
export interface AgentUserMessageUpdate {
	type: "user";
	text: string;
	/** The machine's echo of `Message.clientMessageId` (spec): the id the
	 * person's attachments were uploaded under. */
	messageId?: string;
	/** Those attachments, as the store returns them (`findAttachments`),
	 * added by the bridge; the fold puts them on the user message. */
	files?: MessageFile[];
	/** The transcript marker on a message a slash command produced
	 * (PROTOCOL.md §7): the bubble renders "/name args" and the expanded
	 * template (this update's own `text`) folds beneath it. */
	command?: { name: string; arguments: string };
}

/** One slash command a machine lists (PROTOCOL.md §6 backend.commands) —
 * the exact shape the forwarder maps the machine's answer onto. A command
 * has a prompt's power once run; these fields are what the panel shows
 * instead of the template: where it comes from, whether it expands shell,
 * and the hash a first-run confirmation carries back. */
export interface CodeCommand {
	name: string;
	description?: string;
	source: "command" | "mcp" | "skill";
	origin?: "builtin" | "machine" | "project";
	hints: string[];
	agent?: string;
	model?: string;
	subtask?: boolean;
	shell?: boolean;
	shellSnippets?: string[];
	fileRefs?: string[];
	templateHash?: string;
}

/**
 * The machine's process restarted mid-session (its `epoch` changed, spec
 * §7-§8): every seq before this point is gone, so the fold must discard the
 * whole transcript and rebuild from what follows — the frames right after a
 * `reset` are exactly the fresh epoch's own history. Travels the ordinary
 * `update` channel (never a separate SSE event type) so the client needs no
 * new plumbing beyond one more case in `consumeAgentUpdates`.
 */
export interface AgentResetUpdate {
	type: "reset";
}

/**
 * Context/usage, a side channel (M3): never touches the turn structure a
 * `user`/turn-state frame builds, folds independently of it, and re-converges
 * on the latest value rather than accumulating (a live `usage` event and the
 * snapshot's own `usage` both land here the same way). Field names are
 * Cerea's own, mapped from the machine's `Usage` shape in one place
 * (`machineTimeline.ts`) so an upstream rename there is a one-line fix.
 */
export interface AgentUsageUpdate {
	type: "usage";
	usage: {
		used?: number;
		max?: number;
		input?: number;
		output?: number;
		cacheRead?: number;
		reasoning?: number;
	};
}

/**
 * A compaction marker (M3), mapped from the machine's `compaction` part
 * (spec §7). `auto` distinguishes opencode's own context-overflow trigger
 * from a person's "Compact now" — undefined when the source is silent on it.
 */
export interface AgentCompactionUpdate {
	type: "compaction";
	auto?: boolean;
}

/**
 * The machine's own id for the wire message a turn's content is about to
 * carry (spec §7's `message` event / a snapshot's `Transcript.messages[].message.id`)
 * — a pure boundary marker, side-channel like `usage`/`compaction`: it opens
 * no turn and closes none. Its only consumer is `consumeAgentUpdates`, which
 * stamps the next message it opens/pushes with this id
 * (`Message.machineMessageId`) so a later action anchored on that message —
 * the fork handoff's "carry up to here" (parity plan §4.2(a)) — can name a
 * point in the machine's own transcript rather than the browser's locally
 * generated one.
 */
export interface AgentMessageBoundaryUpdate {
	type: "messageBoundary";
	role: "user" | "assistant";
	messageId: string;
	/** On a user message another session wrote (`session_send`): stamped
	 * onto the user `Message` the fold pushes next. */
	sentBy?: {
		sessionId: string;
		title: string;
		hop: number;
		/** Set when the sender is a session of another of the user's computers (ADR 0121). */
		computerId?: string;
		computer?: string;
	};
}

/**
 * A subagent did something the parent's transcript deliberately does NOT
 * fold in (its tokens, tool calls, status transitions — anything but its
 * approvals and questions, which become labelled cards instead). The
 * transcript ignores this frame; an expanded subagent card treats it as
 * the cue to re-sync the child's own timeline (throttled), so the child's
 * output streams live without ever merging into the parent's turns.
 */
export interface AgentChildActivityUpdate {
	type: "childActivity";
	childId: string;
}

/** The watched session's background command counts changed (both 0: none left). The transcript
 * ignores it; the view updates what it says is running. */
export interface AgentBackgroundWorkUpdate {
	type: "backgroundWork";
	running: number;
	persistent: number;
}

/**
 * The bridge-internal end of a connection's history replay: everything
 * before it on that connection is the snapshot (`session.sync`) plus the
 * frames buffered while it was in flight, everything after it is the live
 * tail. The view gates its first paint on it (a loading state while the
 * history folds, then one render landed at the newest message), so a long
 * transcript never renders progressively from the top. Like `reset`, it
 * travels the ordinary `update` channel and is Cerea's own — no machine
 * ever sends it, and it is not part of PROTOCOL.md.
 */
export interface AgentHistoryDoneUpdate {
	type: "historyDone";
}

/**
 * The bridge-internal paging facts of the history replay it just delivered
 * (§6 session.sync's `limit`): `hasMore` says whether older messages exist
 * behind the snapshot the view has folded, and `before` is the cursor the
 * next page continues from (the snapshot's oldest message id — the view
 * reads the same id off its own oldest message, which mirrors it). Emitted
 * only when the machine trimmed, so an older galopin yields neither marker
 * nor paging. Like `historyDone`, it is Cerea's own — no machine ever sends
 * it, and it is not part of PROTOCOL.md.
 */
export interface AgentHistoryMetaUpdate {
	type: "historyMeta";
	hasMore: boolean;
	before?: string;
}

/**
 * Side channel: the follow-ups the machine is holding until the running turn ends
 * (capability `queue`), the whole list each time; an empty list means none waiting.
 * `id` is the clientMessageId the message was sent with.
 */
export interface AgentQueuedUpdate {
	type: "queued";
	queued: Array<{ id: string; text: string; files?: number }>;
}

/**
 * Made by the page from `/api/v3`'s messages (`code/agentTimeline.ts`), never sent over a wire:
 * messages as they now are, to add or to put in the place of the ones with the same id.
 */
export interface AgentTranscriptUpdate {
	type: "transcript";
	messages: Array<{
		message: Message;
		/** The message it follows, when it is new; absent for the first. */
		after?: string;
		/** Of a user message: the id it was sent with. */
		messageId?: string;
	}>;
	/** Approvals and questions asked or settled by this change. */
	asks?: Array<MessageElicitationRequestUpdate | MessageElicitationResolvedUpdate>;
	/** The turn's state was told: whatever waited for the first sign of it can stop. */
	turn?: boolean;
}

/** A sentence to show while the stream cannot be had; none once it is back. */
export interface AgentStreamNoticeUpdate {
	type: "streamNotice";
	message?: string;
}

/** The computer will not open the session: it is open in a terminal (ADR 0180 item 18). The
 * stream ends with it. */
export interface AgentOpenElsewhereUpdate {
	type: "openElsewhere";
	message: string;
}

export type AgentStreamUpdate =
	| AgentTranscriptUpdate
	| AgentOpenElsewhereUpdate
	| AgentStreamNoticeUpdate
	| AgentUserMessageUpdate
	| AgentResetUpdate
	| AgentUsageUpdate
	| AgentQueuedUpdate
	| AgentCompactionUpdate
	| AgentMessageBoundaryUpdate
	| AgentChildActivityUpdate
	| AgentBackgroundWorkUpdate
	| AgentHistoryDoneUpdate
	| AgentHistoryMetaUpdate
	| MessageStreamUpdate
	| MessageToolCallUpdate
	| MessageToolResultUpdate
	| MessageToolErrorUpdate
	| MessageBackgroundTaskUpdate
	| MessagePlanUpdate
	| MessageElicitationRequestUpdate
	| MessageElicitationResolvedUpdate
	| MessageTurnStateUpdate;

export type CodeTurnState = "idle" | "running" | "waiting-permission" | "done" | "error";

/**
 * One subagent a turn spawned (the provider's Task tool), as the daemon's
 * roster reports it — the polled list is the authority for its title, status
 * and subtitle. `toolCallId` is the parent transcript's Task tool call, and
 * is what anchors the subagent's card there; a subagent spawned without a
 * tool call carries `null` and has no anchor, so the panel does not render
 * it rather than guessing a position.
 *
 * Plain JSON only (no Dates): it crosses the forwarder's superjson wire as
 * the daemon reported it.
 */
export interface CodeSubagent {
	id: string;
	parentAgentId: string;
	parentSubagentId?: string | null;
	provider: string;
	title: string | null;
	description: string | null;
	status: CodeSubagentStatus;
	createdAt: string;
	updatedAt: string;
	toolCallId: string | null;
	cwd?: string | null;
	subtitle?: string | null;
}

export type CodeSubagentStatus = "running" | "completed" | "failed" | "canceled";

/** What has been read of a sub-agent's transcript, kept between refreshes: older pages do not
 * change. */
export interface SubagentPages {
	items?: AgentMessage[];
	/** Set while there is more above `items`: the `before` for it. */
	before?: string;
}

/**
 * What the transcript's subagent card renders from, at the Task tool call it
 * anchors. Built by the view (`AgentView`) when it merges the polled roster
 * with the transcript's task calls; the card and `ChatMessage` see only this.
 *
 * `subagent` is null while the call is still running and the poll has not
 * named it yet — the anchor is then the call itself (opencode names the spawn
 * tool `task`), the title falls back to the call's own description, and the
 * status reads running. Once the poll has paired a descriptor, it rules.
 */
export interface CodeSubagentAnchor {
	subagent: CodeSubagent | null;
	/** The task call's own description, the title until the roster names it. */
	fallbackTitle: string;
	/**
	 * Fetch the subagent's own transcript, as agent frames for the chat's
	 * fold. Null while `subagent` is — without an id there is nothing to
	 * fetch, so the card offers no expansion yet.
	 */
	load: ((held: SubagentPages) => Promise<AgentStreamUpdate[]>) | null;
}

/**
 * One of the backend's modes — its own permission vocabulary (opencode:
 * plan, build, …), listed live so the panel never hardcodes a set that
 * would drift from what the machine enforces. `Mode` in the protocol.
 */
export interface CodeProviderMode {
	id: string;
	label: string;
	description?: string;
}

/** One of the daemon's provider models (`AgentModelDefinition`, trimmed). */
export interface CodeProviderModel {
	id: string;
	label: string;
	description?: string;
	isDefault?: boolean;
	/** The model takes images: the composer's image picker is offered only
	 * when the session's own model affirms it (the machine's `Model.images`).
	 * Absent means unknown or not multimodal, and reads as false. */
	images?: boolean;
	/** Thinking-effort levels, low to high; absent when the model takes none. */
	efforts?: string[];
}

export interface CodeFileChange {
	path: string;
	/** Unified presentation: the before and after the diff viewer aligns. */
	oldText: string;
	newText: string;
	status?: "added" | "modified" | "deleted";
	/** Set when the text is a marker, not the file: nothing to diff or revert. */
	binary?: boolean;
	large?: boolean;
	redacted?: boolean;
}

/**
 * What the agent changed (`GET v1/agents/{id}/changes`, PROTOCOL.md §6
 * `session.changes`). `source` says where the files came from, and the
 * review says so: "git" (snapshots around the turn), "events" (the engine's
 * own edit record, whole session, a workspace outside git) or "uncommitted"
 * (against the last commit: a turn the machine did not see, or an older
 * galopin, `legacy`).
 */
export interface CodeChanges {
	source: "git" | "events" | "uncommitted";
	scope: "turn" | "session" | "workspace";
	/** When the compared snapshot was taken (unix ms), for "since …". */
	since?: number;
	running: boolean;
	files: CodeFileChange[];
	truncated?: boolean;
	/** galopin on this computer has no `session.changes`: update it for per-turn review. */
	legacy?: boolean;
}

/**
 * A paired machine: somebody's own box, running `galopin`, dialled in
 * over the machine link (`reports/2026-09-24-thin-agent-protocol.md`).
 *
 * Nothing here can reach a machine — the row names it and records what it last
 * reported about itself (and keeps its sealed token, `signIn`, to end its
 * sign-in on removal); the only thing that can actually reach it is a live socket in the in-process registry (`#lib/server/code/machines.ts`),
 * which a Mongo dump cannot hold. Revoking is real: the socket is closed
 * (4403) and a `machineId` marked `revoked` is refused at the next connect,
 * unlike the old daemon capability tuple this replaces.
 */
export type CodeDeviceStatus = "pending" | "paired" | "revoked";

export interface CodeDevice {
	_id: ObjectId;
	/** The task holding this machine's browser (ADR 0116, ADR 0144): free when absent or past `until`. */
	browserLease?: { holder: string; until: Date };
	/** "Allow on this site for this chat" allowances, by conversation id (`browser/kept.ts`). */
	browserScopes?: Record<string, { since: Date; at: Date; keys: string[] }>;
	/** This user's default computer for Open browser (one per user, set from Connectors; `browser/machineChoice.ts`). */
	browserDefault?: boolean;
	/** When `browserDefault` was set: if several are ever set, the latest wins. */
	browserDefaultAt?: Date;
	/** Agent-schedule creates in flight on this machine (`server/code/deviceScheduleSlots.ts`). */
	scheduleClaims?: { count: number; movedAt: Date };
	userId: OwnerKey;
	/** Set on the machine of a cloud environment (ADR 0130): it was paired by Cerea itself, at enrolment. */
	cloudEnvironmentId?: ObjectId;
	/** The machine's own generated id (`X-Pystino-Machine-Id`); stable across
	 * reconnects, but a fresh one for every re-enroll. Unique per user. */
	machineId: string;
	name: string;
	status: CodeDeviceStatus;
	/** The OIDC subject the machine's bearer carried when it first connected
	 * (or last reconnected) — recorded for audit, never used for ownership:
	 * ownership is `userId`, decided once at connect time by `machineAuth.ts`. */
	sub: string;
	/** The issuer that minted the bearer, trailing-slash normalized. */
	iss: string;
	/** The backends `hello` reported (opencode, later others). */
	backends: Backend[];
	/** galopin's own version (`hello.agent.version`): the Cerea release it was built from, or
	 * "0.1.0" for a build from before that. Absent until the machine's next hello. */
	agentVersion?: string;
	/** `hello.agent.os`: the system it runs on. Absent until the machine's next hello. */
	agentOs?: string;
	/** `hello.agent.container`: galopin runs in a Docker/Podman container, upgraded by pulling the image. */
	agentContainer?: boolean;
	/** `hello.agent.upgrade`: whether this galopin can upgrade itself when Cerea asks; absent
	 * from a galopin that predates it. */
	agentUpgrade?: GalopinUpgradeCapability;
	/** `hello.agent.runMode`: how galopin is kept running ("service" | "terminal" | "mac_app" |
	 * "docker"); absent from a galopin that predates it. */
	agentRunMode?: string;
	/** The upgrade the owner last started from Cerea, and how it went (`galopinUpgrade.ts`). */
	upgradeRun?: UpgradeRun;
	/** What this galopin build implements (`hello.machine`: files, terminal…);
	 * absent for a machine that predates it. */
	machine?: Machine;
	/** The machine's own policy (`hello`), shown so the UI can explain a
	 * refusal — the panel cannot override it; it is the machine's veto. */
	policy: Policy;
	/** The gateway/enrollment credential's last reported health. */
	credentialState: CredentialState;
	lastSeenAt?: Date;
	createdAt: Date;
	updatedAt: Date;
	pairedAt?: Date;
	/** How the row came to be paired. `hello`: a connectors machine paired itself at its first hello
	 * and nobody looked at it, so its shared folders and browser start off in the chat. `extension`: a
	 * browser connected with the Cerea extension, which starts on (one connected before this value
	 * existed says `hello`). A row
	 * without the field was paired by a human act before this existed and counts as human-paired. */
	pairedVia?: "hello" | "extension" | "app" | "approve" | "cloud" | "code";
	/** The issuer this device last enrolled against (ADR 0093 §4.7, §12),
	 * recorded on every successful machine auth. A device whose enrolledIssuer
	 * no longer matches the configured issuer shows "re-enroll". */
	enrolledIssuer?: string;
	/** Set when a gateway refusal, an account disable/merge or a newer
	 * `sessions_valid_after` closes this device's live links (§4.7, §9.1).
	 * A revoked device needs a fresh `galopin enroll`. */
	revokedAt?: Date;
	revokedReason?: "account_disabled" | "account_merged";
	/** The machine's MCP servers as `mcp.list` last answered (PROTOCOL.md §10), kept so the
	 * Local connectors tab and the MCP panel can still name them, as unavailable, while the
	 * machine is offline. Names and states only: nothing from `mcp.json` beyond what
	 * `mcp.list` carries, never a command, env or header. */
	mcpServers?: Array<{
		name: string;
		transport: "stdio" | "http" | "sse";
		description?: string | null;
		state: "ready" | "disabled" | "invalid" | "needs-login";
		detail?: string | null;
		allowedTools?: string[] | null;
	}>;
	mcpServersAt?: Date;
	/** "Never auto review requests" (ADR 0107): set by the owner, read by the review service. */
	neverReview?: boolean;
	/** The owner switched coding agents off for this computer (`code/agentUse.ts`): it stays paired
	 * as connectors-only, whatever mode its hello says, until they switch them on again. */
	agentsOffAt?: Date;
	/** The last token this computer presented, sealed (`secretBox`), so removing it can end its
	 * sign-in at the identity provider (`code/endSignIn.ts`). Server only: no view carries it.
	 * `endBy` is set by the removal: the end is retried until then, not before `nextTry`, with
	 * `tries` counting the unanswered requests. */
	signIn?: {
		sealed: string;
		hint: "access_token" | "refresh_token";
		at: Date;
		endBy?: Date;
		nextTry?: Date;
		tries?: number;
	};
	/** On a removed computer: SHA-256 of the last tokens it presented, which are refused. */
	refusedTokenHashes?: string[];
}

/** A working directory the daemon serves agents from. Lives on the daemon. */
export interface CodeWorkspace {
	id: string;
	name: string;
	path: string;
	isGitRepo: boolean;
	/** Set when this workspace is a `git worktree` of another workspace. */
	worktreeOf?: string;
	branch?: string;
}

/** One `workspace.suggest` result: a directory autocomplete candidate for
 * the "Add workspace" dialog's path input. */
export interface CodeDirectory {
	path: string;
	name: string;
	isGitRepo: boolean;
	/** A folder outside the computer's allowed ones that leads to one of them:
	 * choosing it continues inside it. Absent from older galopin. */
	leadsToRoot?: boolean;
}

/**
 * The fork handoff's own title convention (parity plan §4.2(a)): no lineage
 * label exists on this wire, so a forked session's header ("Forked from
 * ‹title›") is read straight off its own title rather than a fetched
 * link — deliberately a title-based convention, not a protocol field.
 */
export const HANDOFF_TITLE_PREFIX = "Fork: ";

/** Titles a forked session may start with: today's, and the one sessions
 * forked before the rename ("Handoff" became "Fork") still carry. */
const FORK_TITLE_PREFIXES = [HANDOFF_TITLE_PREFIX, "Handoff: "];

/** The source session's title a forked session's own title names, or null. */
export function forkedFromTitle(title: string | undefined | null): string | null {
	if (!title) return null;
	const prefix = FORK_TITLE_PREFIXES.find((p) => title.startsWith(p));
	return prefix ? title.slice(prefix.length) : null;
}

/**
 * A session a schedule started is titled "<schedule name> · <YYYY-MM-DD HH:mm>"
 * (`code/scheduleAgentExecutor.ts`). No field on the wire says so, and none is
 * needed for a marker: the tree draws a clock on a title with that tail. A
 * renamed session loses it, which is the right way round.
 */
const SCHEDULED_TITLE = / · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

export function isScheduledTitle(title: string | undefined | null): boolean {
	return Boolean(title && SCHEDULED_TITLE.test(title));
}

/** A coding session on a device. Lives on the daemon; never mirrored here. */
export interface CodeAgentSession {
	id: string;
	workspaceId: string;
	title: string;
	/** opencode-first; the daemon may run others later, so this stays a string. */
	provider: string;
	state: CodeTurnState;
	updatedAt: string;
	/**
	 * The machine's live session config, as the snapshot reports it: the mode
	 * is the backend's permission vocabulary (plan, build, …) switched by the
	 * composer's pill, and the model the provider runs. Both are `null`
	 * until the machine has reported them — an agent that never answered
	 * shows pills that carry no claim.
	 */
	modeId: string | null;
	modelId: string | null;
	/** The thinking effort chosen for this session, null for the model's default. */
	effort?: string | null;
	/** The session's blanket Deny / Ask / Allow, as the machine reports it (a
	 * subagent reports its root's). Absent on a machine that predates the
	 * selector: the composer then draws none. */
	permissionMode?: "deny" | "ask" | "allow";
	/** ADR 0109: the per-class map; present (with `permissionMode: "ask"`) only on an Auto session. */
	autoClasses?: import("#lib/types/machineProtocol.ts").AutoClasses;
	/** An earlier Deny stuck in this session's stored rules: subagents
	 * started from here have their first turn refused (start a new session
	 * to use subagents). Absent on a machine that predates the verdict. */
	staleDeny?: boolean;
	/** A deny in the stored rules that the machine's ceiling no longer
	 * imposes (an earlier machine policy). Absent like staleDeny. */
	stalePolicy?: boolean;
	/** A subagent whose last turn a Stop cut short (a background task cancelled
	 * with its parent): the row says cancelled, not finished. Absent on a
	 * machine that predates it. */
	cancelled?: boolean;
	/** The session this one was spawned from, when it is a subagent. */
	parentId?: string | null;
	/** Its top-level ancestor (itself when it has no parent). */
	rootId?: string;
	/** A parent's subagents: direct children, those running, and descendants
	 * waiting on a permission reply. Absent when it spawned none. */
	childSummary?: { children: number; running: number; waiting: number };
	/** Its own commands left running in the background: waited for, and left running on purpose.
	 * Absent when there are none. */
	background?: { running: number; persistent: number };
	/** The session that created this one with `session_spawn`, when it did:
	 * a top-level row that says where it came from, not a subagent. */
	spawnedBy?: { sessionId: string; title: string; computerId?: string };
}

/** One audited /code action (ADR 0090): who did what, where, never content. */
export interface CodeAuditEntry {
	_id: ObjectId;
	userId: OwnerKey;
	/** Absent on a row about the user and no computer (`coord.switch`). */
	deviceId?: ObjectId;
	/** e.g. "files.raw", "files.refused", "terminal.open", "terminal.attach",
	 * "terminal.close", "terminal.refused", "terminal.ticket_failed". */
	action: string;
	workspaceId?: string;
	path?: string;
	bytes?: number;
	/** A terminal action's target — never its content or keystrokes. */
	terminalId?: string;
	/** A permission action's session and the exception it touched (ids only). */
	sessionId?: string;
	/** The app sign-in that did it, for the actions that record one. */
	appSignInId?: string;
	approvalId?: string;
	/** The blanket a `permission.mode` set: deny, ask or allow. */
	mode?: string;
	/** A command's name (`code.command`), a schedule's, or the default
	 * profile's (`profiles.set`) — never content. */
	name?: string;
	/** Who made the call: "agent" (a session), "local-agent" (the user's own agent), ... */
	origin?: string;
	/** How many rules a `permission.rules.set` carried — only on rows written
	 * before that action was retired. */
	count?: number;
	/** "removed" or "refused" for a permission action; "ok" or the refusal
	 * code for an agent's `schedule.*` call. */
	outcome?: string;
	/** The schedule an agent's `schedule.*` call touched. */
	scheduleId?: string;
	/** The chat conversation a session was started, prompted or stopped from (`agent.start`,
	 * `agent.send`, `agent.stop`, `agent.delete`; ADR 0106). */
	conversationId?: string;
	/** A relayed `coord.*` call's target (ADR 0121): ids only, never a name, text or title. */
	targetDeviceId?: string;
	targetWorkspaceId?: string;
	targetSessionId?: string;
	/** The hop the call carried, and the id that joins the caller's, Cerea's and the target's lines. */
	hop?: number;
	relayId?: string;
	/** Who answered a relayed call's approval (`coord.approval`): never the computer. */
	approver?: "user" | "rule" | "reviewer";
	ip?: string;
	userAgent?: string;
	at: Date;
}
