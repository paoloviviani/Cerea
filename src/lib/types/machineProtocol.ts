/**
 * The thin machine agent wire protocol (v1) — the one contract this file, the
 * Go agent (`galopin`, in this repository's `agent/`) and `reports/2026-09-24-thin-agent-protocol.md`
 * all implement. Source of truth is the report; this module is its TypeScript
 * half.
 *
 * JSON text frames over one WebSocket, `type` discriminates. Unknown frame
 * types and unknown event kinds are ignored by both sides (forward
 * compatibility); unknown ops answer `unsupported`. Everything here is plain
 * JSON — times are RFC 3339 strings, never Dates.
 */

import { z } from "zod";

// -- backend/policy, reported once in `hello` --------------------------------

export interface Backend {
	id: string;
	version: string;
	capabilities: {
		diff: boolean;
		children: boolean;
		usage: boolean;
		compact: boolean;
		images: boolean;
		files: boolean;
		worktrees: boolean;
		/** The user-question tool design: a native multiple-choice question
		 * mechanism (opencode: its built-in "question" tool). ACP reports
		 * false — it has no wire message for this. */
		questions: boolean;
		/** Roll a session back to before one of its user messages (session.revert). */
		revert?: boolean;
		/** Whether a revert also restores files (opencode: in a git repository). */
		revertFiles?: boolean;
		/** A per-session thinking effort (session.setEffort). */
		efforts?: boolean;
		/** Tool calls list their images on the part (`attachments`) and
		 * `session.attachment` serves the bytes (§6/§7). */
		toolImages?: boolean;
		/** galopin installed its agent-coordination tools into the backend
		 * (§6 "Agent tools"): `session_list`/`session_spawn`/`session_send`. */
		agentTools?: boolean;
		/** `session.grantCoordination` works on this machine (§6): the agent tools
		 * are installed and the session's rules are galopin's to compose. A
		 * galopin older than the op omits it, and answers the op `unsupported`. */
		coordinationGrant?: boolean;
		/** A `session.prompt` sent mid-turn is accepted and folded into the
		 * running turn (steering) rather than refused. Older machines omit
		 * it: read as false. */
		steer?: boolean;
		/** `session.unrevert` works (a rollback can be undone before the next prompt). Absent
		 * on an older machine, which had it with `revert`: read as true when `revert` is. */
		unrevert?: boolean;
		/** `session.fork` works: a native copy of the session up to a turn (Mistral Vibe). */
		fork?: boolean;
		/** A `session.prompt` sent mid-turn is held by the machine and sent when
		 * the turn ends (a backend without steering): `queue` events list what is
		 * waiting and `session.dequeue` withdraws one. Older machines omit it. */
		queue?: boolean;
		/** galopin installed the schedule tools (`schedule_list`, `_create`,
		 * `_update`, `_delete`), which reach Cerea as `call` frames (§5). */
		scheduleTools?: boolean;
		/** galopin installed `show_user` and lists the file a call showed on the tool
		 * part (`presented`, §7). Older machines omit it: Cerea shows no card. */
		showUser?: boolean;
		/** galopin installed `transcribe` and `extract_document` (§6 "Agent tools"): the agent
		 * sends a file of its workspace to this deployment's gateway and gets text back. They
		 * show as ordinary tool rows. Older machines omit it. */
		gatewayTools?: boolean;
		/** A session's older transcript can be paged (§6 `session.history`, and
		 * the `limit`/`hasMore`/`before` trim on `session.sync`'s snapshot).
		 * Older machines omit it: read as false — the whole snapshot arrives
		 * as before, and nothing pages. */
		historyPaging?: boolean;
	};
}

/** The coordination tools `session.grantCoordination` accepts (§6): the only
 * keys it takes, in the order Cerea lists them. */
export const COORDINATION_KEYS = [
	"session_list",
	"session_read",
	"session_send",
	"session_spawn",
] as const;
export type CoordinationKey = (typeof COORDINATION_KEYS)[number];

/** The eight permission classes of a machine's policy (ADR 0107). */
export const PERMISSION_CLASSES = [
	"edit",
	"command",
	"web",
	"outside",
	"secrets",
	"agents",
	"tools",
	"loop",
] as const;
export type PermissionClass = (typeof PERMISSION_CLASSES)[number];

export interface Policy {
	/** Retired. The machine still sends the constant "denied" for one
	 * release; nothing reads it. */
	autoAccept?: "allowed" | "denied";
	/** The machine's permission policy: `max` is the ceiling, `rules` the
	 * machine's own rules. None of it is writable over the link. */
	permission?: {
		max?: Record<string, string>;
		rules?: Record<string, string>;
	};
	// A machine that still sends `limits` (an older galopin) is ignored: ADR 0109, no machine limits.
	workspaceRoots: string[];
	allowFreeModels: boolean;
	/** The explorer's read access (§9): "read" (default) or "off" (--no-files). */
	files?: "read" | "off";
	/** The secret deny list in force (globs; "!" exempts). */
	fileDeny?: string[];
	/** Write access (§9): "allowed" or "denied" (default; --allow-file-write). */
	fileWrite?: "allowed" | "denied";
	/** The terminal veto (§9): "allowed" or "denied" (when absent; enroll writes "allowed" unless --no-terminal). */
	terminal?: "allowed" | "denied";
	/** `terminal.open` beyond this count answers `invalid` (default 8). */
	maxTerminals?: number;
	/** The agent-coordination tools' opt-out (§4): "denied" installs none of
	 * session_list/session_read/session_send/session_spawn. Older machines
	 * omit it: read as allowed. */
	agentTools?: "allowed" | "denied";
	/** The relayed-coordination veto (§4, ADR 0121): "denied" refuses every
	 * inbound `coord.*` request, `coord.list` included. Absent reads allowed;
	 * `agentTools: "denied"` implies denied. */
	relayedCoordination?: "allowed" | "denied";
	/** Whether opencode may run background subagents (task background:true):
	 * "allowed" (enroll's default) or "denied" (--no-background-subagents; also what an absent field means).
	 * Older machines omit it: read as denied. */
	backgroundSubagents?: "allowed" | "denied";
}

export type MachineMode = "agent" | "connectors";

/** A hello's mode: anything but "connectors" (absent, null, a mode this build does not know)
 * reads as an agent machine. */
export function machineMode(machine: Machine | undefined | null): MachineMode {
	return machine?.mode === "connectors" ? "connectors" : "agent";
}

/** hello.machine (§9): what this galopin build implements on this OS. */
export interface Machine {
	/** `"connectors"` for a connectors-only galopin (§10.2): no coding agent, only local MCP
	 * servers. Absent (an older galopin) reads as `"agent"`. */
	mode?: string | null;
	capabilities: {
		/** The machine has an `mcp.json` and answers the `mcp.*` ops (§10). */
		mcp?: boolean;
		files?: boolean;
		fileSearch?: boolean;
		fileWatch?: boolean;
		fileWrite?: boolean;
		/** `git.*` work (§9.3, ADR 0135): the small git panel. Absent reads false. */
		git?: boolean;
		/** `files.upload.*` work (§9.3): chunked upload of any file, up to 200 MiB. */
		fileUpload?: boolean;
		/** `files.download` works (§9.3): raw bytes of any file, in chunks. */
		fileDownload?: boolean;
		/** `files.delete` works (§9.3): removes one regular file against its revision (the change
		 * review's revert of a file the agent created). Absent: an older galopin. */
		fileDelete?: boolean;
		/** `files.zip.*` work (§9.3): a folder as a streamed zip. */
		folderDownload?: boolean;
		terminal?: boolean;
		/** `profiles.list` / `profiles.set` work (§6 "Delegate profiles"): the
		 * machine's delegate profiles, editable by its owner. A galopin older
		 * than the ops omits it, and answers both `unsupported`. */
		delegateProfiles?: boolean;
		/** This galopin sends `coord.*` machine calls and answers the `coord.*`
		 * requests (§5, §6, ADR 0121). Whether the owner allows it is the policy's
		 * `relayedCoordination`. Absent reads false: an older galopin, local only. */
		relayedCoordination?: boolean;
		/** `session.changes` works (§6): what the agent changed in one turn, from
		 * git snapshots. Absent (an older galopin): the review falls back to
		 * `session.diff`'s uncommitted changes, and says to update galopin. */
		sessionChanges?: boolean;
		/** The Auto map's `outside` class accepts the word `rules` (Secret rules, C175).
		 * Absent (an older galopin): it reads any word but `run` as `ask`, so Cerea sends
		 * `ask` for that row instead and the user answers every outside card. */
		secretRules?: boolean;
	};
}

export type CredentialState = "ok" | "expiring" | "expired";

// -- domain types (§6 result shapes) -----------------------------------------

export interface Workspace {
	id: string;
	name: string;
	path: string;
	createdAt: string;
	isGitRepo: boolean;
	worktreeOf?: string;
	branch?: string;
}

/** One `workspace.suggest` result: a directory autocomplete candidate. */
export interface Directory {
	path: string;
	name: string;
	isGitRepo: boolean;
}

export type SessionStatus = "idle" | "busy" | "retry" | "error";

export interface Usage {
	input: number;
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextUsed: number;
	contextMax: number | null;
}

/** The composer's selector: what a session does about a tool ask it has no
 * rule for. A new session starts on "ask". */
export type PermissionMode = "deny" | "ask" | "allow";

export const PERMISSION_MODES: readonly PermissionMode[] = ["deny", "ask", "allow"];

/**
 * What the composer and a project's agent profile offer (ADR 0109 amendment): Plan · Ask · Auto ·
 * Allow. Auto is the wire word `ask` plus the per-class map (`autoClasses`, PROTOCOL.md §6): the
 * map's presence makes the session Auto, and `permissionMode` stays "ask". Allow is `allow` with
 * no map: hands off apart from the machine's fixed floor.
 */
export type PermissionStep = "deny" | "ask" | "auto" | "allow";
export const PERMISSION_STEPS: readonly PermissionStep[] = ["deny", "ask", "auto", "allow"];

/** One class of an Auto session: `run` needs no card, `ask` raises one (Cerea routes it).
 * `rules` is Secret rules (C175) and exists for the `outside` class only: a card only when a
 * secret would leave the computer; every other request on that class runs. */
export type AutoClassWord = "run" | "ask" | "rules";
/** The per-class map Cerea sends with the word `ask` (`session.setPermissionMode`'s
 * `autoClasses`; its presence is Auto). Read back as `Session.autoClasses`. */
export type AutoClasses = Partial<Record<PermissionClass, AutoClassWord>>;

/** The wire word and map a step stands for; `auto` needs the user's map. */
export function stepToWire(
	step: PermissionStep,
	autoClasses: AutoClasses | undefined
): { mode: PermissionMode; autoClasses?: AutoClasses } {
	if (step === "auto") return { mode: "ask", ...(autoClasses ? { autoClasses } : {}) };
	return { mode: step };
}

/** The step a session reads as: `allow` with a map is Auto, without one Allow. */
export function stepOf(
	mode: PermissionMode | undefined | null,
	autoClasses: AutoClasses | undefined | null
): PermissionStep | null {
	if (!mode) return null;
	// The map's presence (even empty) is Auto; it is only ever sent with the word `ask`.
	if (mode === "ask" && autoClasses) return "auto";
	return mode;
}

export interface Session {
	id: string;
	workspaceId: string;
	backend: string;
	title: string;
	status: SessionStatus;
	pendingPermissions: number;
	modeId: string | null;
	modelId: string | null;
	/** The session's blanket permission setting (`session.setPermissionMode`).
	 * A child reports its root's. Absent on a machine that predates the
	 * selector: the panel then draws no selector at all. */
	permissionMode?: PermissionMode;
	/** The Auto map (ADR 0109): present, with `permissionMode: "ask"`, only on an Auto session. */
	autoClasses?: AutoClasses;
	/** An earlier Deny stuck in this session's stored rules (opencode keeps
	 * them forever): subagents started from here have their first turn
	 * refused. Absent on a machine that predates the verdict. */
	staleDeny?: boolean;
	/** A deny in the stored rules that the machine's ceiling no longer
	 * imposes (an earlier machine policy). Absent like staleDeny. */
	stalePolicy?: boolean;
	/** A subagent idle after a turn a Stop cut short: its work did not finish
	 * (background tasks are cancelled with their parent). Absent otherwise and
	 * on a machine that predates it, which then reads as finished. */
	cancelled?: boolean;
	parentId: string | null;
	/** For a child session (session.children): the parent's tool call that spawned it. */
	parentToolCallId?: string;
	/** The top-level ancestor (the session itself when it has no parent). */
	rootId?: string;
	/** A parent's subagents: direct children, those mid-turn, and descendants
	 * waiting on a permission reply. Absent when it spawned none. */
	childSummary?: { children: number; running: number; waiting: number };
	/** The thinking effort chosen for this session (session.setEffort). */
	effort?: string;
	/** A top-level session another session created with `session_spawn`
	 * (PROTOCOL.md §6/§7): the spawner and its title at that moment. Not a
	 * tree edge — `parentId` stays null. */
	spawnedBy?: {
		sessionId: string;
		title: string;
		/** Set when a session of ANOTHER computer started this one (ADR 0121): that
		 * computer's Cerea device id and name, and the hop of the first message. */
		computerId?: string;
		computer?: string;
		hop?: number;
	};
	createdAt: string;
	updatedAt: string;
	usage: Usage | null;
}

export interface Mode {
	id: string;
	label: string;
	description?: string;
}

export interface Model {
	id: string;
	label: string;
	providerId: string;
	isDefault?: boolean;
	contextWindow?: number;
	images?: boolean;
	reasoning?: boolean;
	/** The model's thinking-effort levels, low to high (opencode variants). */
	efforts?: string[];
}

export interface Attachment {
	type: "file";
	mime: string;
	filename: string;
	/** A data: URL for P0; later a Cerea attachment-store URL. */
	url: string;
}

export interface FileDiff {
	path: string;
	status: "added" | "modified" | "deleted";
	before: string;
	after: string;
	additions: number;
	deletions: number;
}

/** One file of a `session.changes` answer (§6). `before` and `after` are the whole text, or a
 * marker when the file is binary, large or redacted (the flags). Every field a newer or older
 * galopin might send null or leave out is nullish: the gateway nulls optional fields. */
export const sessionChangeSchema = z.object({
	path: z.string(),
	status: z.enum(["added", "modified", "deleted"]),
	before: z.string().nullish(),
	after: z.string().nullish(),
	additions: z.number().nullish(),
	deletions: z.number().nullish(),
	binary: z.boolean().nullish(),
	large: z.boolean().nullish(),
	redacted: z.boolean().nullish(),
});

export const sessionChangesResultSchema = z.object({
	source: z.enum(["git", "events", "uncommitted"]),
	scope: z.enum(["turn", "session", "workspace"]),
	since: z.number().nullish(),
	running: z.boolean().nullish(),
	files: z.array(sessionChangeSchema).nullish(),
	truncated: z.boolean().nullish(),
});

export interface Todo {
	id: string;
	content: string;
	status: "pending" | "in_progress" | "completed" | "cancelled";
	priority?: string;
}

export interface Message {
	id: string;
	role: "user" | "assistant";
	parentId?: string;
	createdAt: string;
	modeId?: string;
	modelId?: string;
	completedAt?: string;
	error?: string;
	/** Echoed back on the user message the machine creates from a
	 * `session.prompt` call — always present on a message this deployment
	 * originated, since `session.prompt` always carries one (minted
	 * server-side when the browser's request omits it). The key later
	 * attachments (images/files) key off, once the attachment store lands. */
	clientMessageId?: string;
	/** The transcript marker on the user message a `session.command`
	 * produced (PROTOCOL.md §7): the panel renders "/name args" as the
	 * bubble and folds the expanded template beneath it. Never the expanded
	 * text itself — that travels as the message's own content. */
	/** Another session wrote this user message with `session_send`
	 * (PROTOCOL.md §7): the sender, its title at that moment, and the
	 * message's hop count (1..3). The bubble is the sender's, not the
	 * person's. */
	sentBy?: {
		sessionId: string;
		title: string;
		hop: number;
		/** Set when the sender is a session of ANOTHER computer of the owner (ADR 0121):
		 * Cerea's device id and name for it. The bubble is labelled from these alone. */
		computerId?: string;
		computer?: string;
	};
	command?: { name: string; arguments: string };
}

/** One listed slash command (PROTOCOL.md §6 backend.commands). A command
 * has a prompt's power once run; these fields exist so the panel can show
 * what a run would do without ever carrying the template — the shell
 * snippets and file refs are what a person must see. */
export interface Command {
	name: string;
	description?: string;
	source: "command" | "mcp" | "skill";
	/** builtin (opencode's own init/review), project (this repo's — code
	 * the person may never have reviewed), machine (user-level or config),
	 * or absent when the backend cannot say (ACP). */
	origin?: "builtin" | "machine" | "project";
	hints: string[];
	/** The command's own `agent:` frontmatter — the escalation gate's input
	 * on the machine; informational here. */
	agent?: string;
	/** The command's own `model:` frontmatter, "provider/model". */
	model?: string;
	subtask?: boolean;
	/** true = the template expands a `` !`…` `` snippet; false = provably
	 * not; absent = unknown (an MCP prompt, an ACP command) — the machine's
	 * commandShell policy refuses unknown and true alike while denied. */
	shell?: boolean;
	shellSnippets?: string[];
	fileRefs?: string[];
	/** sha256 of the template: what a first-run confirmation carries back,
	 * and what answers 409 when the template changed since. */
	templateHash?: string;
}

/** One image a tool call produced (§7). No bytes; `sha256` is the lowercase
 * hex digest of the decoded image, computed on the machine. */
/** What a `show_user` call showed (§7 "Presented files"). */
export interface ToolPresented {
	path: string;
	kind: string;
	title?: string;
	note?: string;
	mime?: string;
	size: number;
	revision: string;
}

export interface ToolAttachment {
	sha256: string;
	mime: string;
	size: number;
	filename?: string;
}

export type Part =
	| ({ id: string; messageId: string; role: string; type: "text" } & {
			text: string;
			synthetic?: boolean;
	  })
	| ({ id: string; messageId: string; role: string; type: "reasoning" } & { text: string })
	| ({ id: string; messageId: string; role: string; type: "tool" } & {
			callId: string;
			tool: string;
			status: "pending" | "running" | "completed" | "error";
			title?: string;
			input: Record<string, unknown>;
			output?: string;
			error?: string;
			/** Images the call produced, by reference (§7): the bytes are
			 * fetched with `session.attachment` by sha256. */
			attachments?: ToolAttachment[];
			/** Images the call produced that `attachments` does not list (over
			 * the per-call cap, over 8 MiB, or not a raster type). */
			attachmentsOmitted?: number;
			/** The file a completed `show_user` call showed the user (capability
			 * `showUser`, §7): named, never carried. Cerea validates it. */
			presented?: ToolPresented;
	  })
	| ({ id: string; messageId: string; role: string; type: "file" } & {
			mime: string;
			filename?: string;
			url?: string;
	  })
	| ({ id: string; messageId: string; role: string; type: "subtask" } & {
			sessionId?: string;
			description?: string;
			agent?: string;
	  })
	| ({ id: string; messageId: string; role: string; type: "compaction" } & { auto: boolean });

/** One choice offered for a Question (opencode's own QuestionOption). */
export interface QuestionOption {
	label: string;
	description?: string;
}

/** One question of a (possibly multi-question) ask — opencode's own
 * built-in "question" tool, verified live against 1.18.31. */
export interface Question {
	question: string;
	header?: string;
	options: QuestionOption[];
	multiple?: boolean;
	/** opencode's own flag, on unless false: its tool description tells the
	 * model a "Type your own answer" choice is added automatically. */
	custom?: boolean;
}

export interface PermissionRequest {
	id: string;
	sessionId: string;
	tool: string;
	title: string;
	patterns: string[];
	metadata: Record<string, unknown>;
	callId?: string;
	messageId?: string;
	always: string[];
	/** The permission class the machine put this ask in (ADR 0107); absent on
	 * a machine older than classes. */
	class?: PermissionClass;
	/** Set by the machine alone (never from agent metadata): a bash command provably a plain read
	 * inside the workspace (ADR 0107 amendment). Null on the wire from a gateway is the same as absent. */
	readOnly?: boolean | null;
	/** Set by the machine alone (C73): the call carries the value of this key from this local file.
	 * Names only, never the value. Null on the wire from a gateway is the same as absent. */
	secretKey?: string | null;
	secretFile?: string | null;
	/** Added by Cerea, never sent by a machine: why the reviewer sent this ask to the user (ADR 0107). */
	reviewNote?: string;
	/** Added by Cerea, never sent by a machine: the reviewer is still deciding, so this is not yet the user's to answer. */
	reviewing?: boolean;
}

/**
 * One waiting tool approval with the session context the Needs-you inbox
 * renders and deep-links it from (`permissions.pending`, PROTOCOL.md §6).
 * `sessionId` owns the ask (a subagent's own id when it asked); `rootId`
 * names its top-level ancestor for display.
 */
export interface PendingPermission {
	sessionId: string;
	workspaceId: string;
	sessionTitle: string;
	rootId?: string;
	request: PermissionRequest;
}

/** The same, for a waiting question-tool ask. */
export interface PendingQuestion {
	sessionId: string;
	workspaceId: string;
	sessionTitle: string;
	rootId?: string;
	request: { id: string; questions: Question[]; callId?: string };
}

export interface PermissionsPendingResult {
	permissions: PendingPermission[];
	questions: PendingQuestion[];
}

// -- permission.rules / permission.saved.remove / session.setPermissionMode --
//
// The panel's reach into a session's permissions is exactly three ops:
//  - `permission.rules`: a READ of what is in force: the rule list, the
//    session's mode, its exceptions and the machine's ceiling;
//  - `session.setPermissionMode {sessionId, mode}`: the blanket Deny / Ask /
//    Allow for the session, until changed. A subagent has none of its own
//    (it follows its root; the machine answers `invalid`);
//  - `permission.saved.remove {sessionId, id}`: forget one exception, so that
//    command asks again (tighten-only).
// An exception is what the card's "Always allow" leaves behind: one command or
// pattern allowed for this session, on top of the blanket. There is no op that
// writes the ceiling, the machine's own rules or policy.
//
// Parsing is lenient (unknown keys dropped, a malformed entry skipped, two
// spellings of the exception fields read) because the frame is untrusted
// input and the agent half and this file are written separately.

/** One opencode rule, in evaluation order (the last matching rule wins).
 * `source` says whose it is. Seen on the wire: "opencode" (its defaults, the
 * config file, the agent's config), "machine" (the machine's own rules),
 * "cerea" (the session's mode block and its exceptions), "floor" (the
 * agent-level floor) and "ceiling" (the cap, last). Absent on a machine that
 * does not say: such a rule is shown plainly and never as overridden. */
export interface PermissionRule {
	permission: string;
	pattern: string;
	action: "allow" | "deny" | "ask";
	source?: string;
}

/** One exception: a command or pattern the person allowed for this session
 * with "Always allow". `patterns` are what it covers (for bash, the command
 * text). `removable: false` means the machine will not withdraw this one
 * through the link. Carried on the wire as `savedApprovals`. */
export interface SavedApproval {
	id: string;
	permission: string;
	patterns: string[];
	sessionId?: string;
	removable?: boolean;
	grantedAt?: string;
}

export interface PermissionRulesResult {
	/** The agent whose rules these are, when the machine says. */
	agent?: string;
	/** The session's blanket setting, when the machine says. */
	mode?: PermissionMode;
	rules: PermissionRule[];
	/** The session's exceptions. */
	savedApprovals: SavedApproval[];
	/** The ceiling: permission key -> the most it may ever be. A key absent
	 * is uncapped. Empty on a machine that does not report one. */
	ceiling: Record<string, "ask" | "deny">;
	/** The session's coordination grant, when the machine says (a grant the
	 * dialog shows as the two switches; absent on a galopin that predates
	 * the op — which then shows no line rather than an empty one). */
	coordination?: CoordinationKey[];
	/** The machine's safe external directories, in the form a person reads
	 * (home-relative entries shortened). Optional: a galopin older than the
	 * field omits it, and the external_directory row then says nothing about
	 * them. */
	safeDirs?: string[];
}

const permissionRuleSchema = z.object({
	permission: z.string(),
	pattern: z.string(),
	action: z.enum(["allow", "deny", "ask"]),
	source: z.string().optional(),
});

const savedApprovalSchema = z.object({
	id: z.string(),
	// The machine names the tool `action` and the covered resource `resource`
	// (PROTOCOL.md); `permission`/`patterns` is the panel's own spelling.
	permission: z.string().optional(),
	action: z.string().optional(),
	patterns: z.array(z.string()).optional(),
	resource: z.string().optional(),
	sessionId: z.string().optional(),
	removable: z.boolean().optional(),
	grantedAt: z.string().optional(),
});

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "deny" || value === "ask" || value === "allow";
}

/** Parse a `permission.rules` answer, keeping every well-formed entry and
 * dropping the rest: a line that shows fewer rules than exist is better than
 * no line, and an entry we cannot read is never guessed at. */
export function parsePermissionRules(raw: unknown): PermissionRulesResult {
	const object = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
	const ceiling: PermissionRulesResult["ceiling"] = {};
	if (object.ceiling && typeof object.ceiling === "object" && !Array.isArray(object.ceiling)) {
		for (const [key, value] of Object.entries(object.ceiling)) {
			if (value === "ask" || value === "deny") ceiling[key] = value;
		}
	}
	return {
		...(typeof object.agent === "string" ? { agent: object.agent } : {}),
		...(isPermissionMode(object.mode) ? { mode: object.mode } : {}),
		...(Array.isArray(object.coordination)
			? {
					coordination: (object.coordination as unknown[]).filter((key): key is CoordinationKey =>
						(COORDINATION_KEYS as readonly string[]).includes(String(key))
					),
				}
			: {}),
		rules: items(object.rules).flatMap((item) => {
			const parsed = permissionRuleSchema.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		}),
		// Absent stays absent: a galopin older than the field says nothing about
		// safe directories, which is not the same as a machine that has none.
		...(Array.isArray(object.safeDirs)
			? {
					safeDirs: (object.safeDirs as unknown[]).filter(
						(item): item is string => typeof item === "string"
					),
				}
			: {}),
		savedApprovals: items(object.savedApprovals).flatMap((item) => {
			const parsed = savedApprovalSchema.safeParse(item);
			if (!parsed.success) return [];
			const { id, permission, action, patterns, resource, sessionId, removable, grantedAt } =
				parsed.data;
			const name = permission ?? action;
			if (name === undefined) return [];
			return [
				{
					id,
					permission: name,
					patterns: patterns ?? (resource !== undefined ? [resource] : []),
					...(sessionId !== undefined ? { sessionId } : {}),
					...(removable !== undefined ? { removable } : {}),
					...(grantedAt !== undefined ? { grantedAt } : {}),
				},
			];
		}),
		ceiling,
	};
}

export interface Transcript {
	messages: Array<{ message: Message; parts: Part[] }>;
	permissions: PermissionRequest[];
	/** Unanswered question-tool asks; a machine older than this field omits it. */
	questions?: Array<{ id: string; questions: Question[]; callId?: string }>;
	/** Follow-ups the machine holds for the running turn (capability `queue`); absent when none. */
	queued?: QueuedPrompt[];
	status: SessionStatus;
	/** Why a `retry` status waits (PROTOCOL.md §7); a machine older than this omits it. */
	retry?: RetryInfo;
	usage: Usage | null;
	todos: Todo[];
	/** History paging (§6): when session.sync carried a `limit`, the
	 * snapshot holds only the newest limit messages, and `hasMore` says
	 * whether older ones exist behind the page — `before` naming the page's
	 * oldest message, the cursor session.history continues from. Absent
	 * when no limit was asked (an older galopin, or an unlimited sync). */
	hasMore?: boolean;
	before?: string;
}

// -- normalized events (§7) --------------------------------------------------

export type NormalizedEvent =
	| { kind: "message"; message: Message }
	| { kind: "part"; part: Part }
	| { kind: "delta"; messageId: string; partId: string; role: string; field: "text"; delta: string }
	| { kind: "part.removed"; messageId: string; partId: string }
	| { kind: "status"; status: SessionStatus; detail?: string; retry?: RetryInfo }
	| { kind: "permission.asked"; request: PermissionRequest }
	| { kind: "permission.replied"; requestId: string; decision: string; by: "user" | "auto" }
	| { kind: "usage"; usage: Usage }
	| { kind: "session"; session: Session }
	| { kind: "error"; message: string; code?: string }
	| { kind: "todo"; todos: Todo[] }
	| { kind: "question.asked"; request: { id: string; questions: Question[]; callId?: string } }
	| { kind: "question.resolved"; requestId: string; answers?: string[][]; rejected?: true }
	| { kind: "queue"; queued: QueuedPrompt[] };

/** A follow-up the machine is holding until the running turn ends (§6 capability `queue`);
 * `id` is the `clientMessageId` the prompt was sent with, what `session.dequeue` takes. */
export interface QueuedPrompt {
	id: string;
	text: string;
	files?: number;
}

/** Every `NormalizedEvent` kind, as a runtime list. The type below it fails to compile when
 * a kind joins the union without joining the list, which is what keeps the shared protocol
 * fixtures (`agent/protocol-fixtures`) honest: each kind needs one. */
export const NORMALIZED_EVENT_KINDS = [
	"message",
	"part",
	"delta",
	"part.removed",
	"status",
	"permission.asked",
	"permission.replied",
	"usage",
	"session",
	"error",
	"todo",
	"question.asked",
	"question.resolved",
	"queue",
] as const satisfies readonly NormalizedEvent["kind"][];
export type EventKindsAreComplete = AssertNever<
	Exclude<NormalizedEvent["kind"], (typeof NORMALIZED_EVENT_KINDS)[number]>
>;
type AssertNever<T extends never> = T;

export interface Envelope {
	sessionId: string;
	epoch: string;
	seq: number;
	/** The top-level ancestor of `sessionId` (itself for a top-level
	 * session) — what lets a root's watchers receive a subagent's
	 * envelopes mid-turn. Absent from machines that predate the field;
	 * those fall back to matching `sessionId` (see `machines.ts`). */
	rootSessionId?: string;
	event: NormalizedEvent;
}

// -- operations (§6) ----------------------------------------------------------

/** Every op name a Cerea→machine `req` frame may carry. A runtime list, so the
 * shared protocol fixtures (`agent/protocol-fixtures`) can check that none lacks one. */
export const OP_NAMES = [
	"workspace.list",
	"workspace.suggest",
	"workspace.create",
	"workspace.rename",
	"workspace.archive",
	"session.list",
	"session.get",
	"session.create",
	"session.prompt",
	"session.cancel",
	"session.dequeue",
	"session.fork",
	"session.rename",
	"session.archive",
	"session.delete",
	"session.setMode",
	"session.setModel",
	"session.setPermissionMode",
	"session.grantCoordination",
	"permission.reply",
	"permission.rules",
	"permission.saved.remove",
	"question.reply",
	"permissions.pending",
	"session.sync",
	"session.history",
	"session.diff",
	"session.changes",
	"session.children",
	"session.compact",
	"session.attachment",
	"session.revert",
	"files.list",
	"files.stat",
	"files.read",
	"files.status",
	"files.find",
	"files.grep",
	"files.watch",
	"files.unwatch",
	"git.status",
	"git.diff",
	"git.stage",
	"git.unstage",
	"git.commit",
	"git.branch",
	"files.write",
	"files.delete",
	"files.upload.begin",
	"files.upload.chunk",
	"files.upload.commit",
	"files.upload.abort",
	"files.zip.begin",
	"files.zip.read",
	"files.zip.abort",
	"files.download",
	"session.setEffort",
	"session.unrevert",
	"backend.modes",
	"backend.models",
	"backend.commands",
	"profiles.list",
	"profiles.set",
	"machine.upgrade",
	"session.command",
	"terminal.list",
	"terminal.open",
	"terminal.attach",
	"terminal.detach",
	"terminal.resize",
	"terminal.rename",
	"terminal.close",
	"mcp.list",
	"mcp.open",
	"mcp.close",
	"mcp.login",
	"mcp.loginComplete",
	"coord.list",
	"coord.read",
	"coord.send",
	"coord.spawn",
] as const;
export type OpName = (typeof OP_NAMES)[number];

// -- local MCP connectors (§10) ------------------------------------------------

export const MCP_SERVER_STATES = ["ready", "disabled", "invalid", "needs-login"] as const;
export type McpServerState = (typeof MCP_SERVER_STATES)[number];
export const MCP_CLOSED_REASONS = ["exited", "crashed", "idle", "closed", "config"] as const;
export type McpClosedReason = (typeof MCP_CLOSED_REASONS)[number];

/** One entry of `mcp.list` (§10.3). */
export interface McpServer {
	name: string;
	transport: "stdio" | "http" | "sse";
	description?: string | null;
	state: McpServerState;
	detail?: string | null;
	allowedTools?: string[] | null;
	openChannels?: number | null;
}

// Every optional field is nullish: Go marshals an unset pointer or nil slice as null.
// An unknown state or transport is carried as a string and read as invalid by the
// consumer, so a newer galopin's extra state never drops the whole list.
const mcpServerSchema = z.object({
	name: z.string(),
	transport: z.string(),
	description: z.string().nullish(),
	state: z.string(),
	detail: z.string().nullish(),
	allowedTools: z.array(z.string()).nullish(),
	openChannels: z.number().nullish(),
});
export const mcpListResultSchema = z.object({ servers: z.array(mcpServerSchema).nullish() });
export const mcpOpenResultSchema = z.object({ channelId: z.string().min(1) });
export const mcpLoginResultSchema = z.object({ authorizationUrl: z.string().min(1) });

/** Parse `mcp.list`'s result into well-formed servers (unknown states read as invalid). */
export function parseMcpList(raw: unknown): McpServer[] {
	const parsed = mcpListResultSchema.safeParse(raw);
	if (!parsed.success) return [];
	return (parsed.data.servers ?? []).map((s) => ({
		...s,
		transport: s.transport === "http" || s.transport === "sse" ? s.transport : "stdio",
		state: (MCP_SERVER_STATES as readonly string[]).includes(s.state)
			? (s.state as McpServerState)
			: "invalid",
	}));
}

/** The `mcp` frame, both directions (§10.3): a JSON-RPC message for a channel, or (M→C) the
 * channel's end. */
export interface McpFrame {
	type: "mcp";
	channelId: string;
	message?: unknown;
	closed?: { reason: McpClosedReason; detail?: string | null };
}

export const mcpFrameSchema = z.object({
	type: z.literal("mcp"),
	channelId: z.string().min(1).max(256),
	message: z.unknown().optional(),
	closed: z.object({ reason: z.string(), detail: z.string().nullish() }).nullish(),
});

export const ERROR_CODES = [
	"not_found",
	"invalid",
	"forbidden",
	"unavailable",
	"backend",
	"unsupported",
	"conflict",
	"too_large",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export class OpError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
		/** The error's optional `details` (§5): `files.write`'s `conflict`
		 * carries `{revision}`, what is on disk now. */
		readonly details?: Record<string, unknown>
	) {
		super(message);
		this.name = "OpError";
	}
}

/** Per-op default deadlines (§3): 15s, except `session.sync` at 20s and
 * `session.command` at none — the machine accepts the run at once and the
 * turn streams as events; the op itself never blocks, so its deadline is
 * the generic one. */
export function opDeadlineMs(op: OpName): number {
	if (op === "session.sync") return 20_000;
	// Relayed coordination (ADR 0121): a list is bounded at 5 s, the rest at 20 s.
	if (op === "coord.list") return 5_000;
	// machine.upgrade answers once the installer has fetched itself and detached.
	if (op === "machine.upgrade") return 60_000;
	// A search runs 5 s machine-side (§9.3); Cerea gives it 10 s.
	if (op === "files.find" || op === "files.grep") return 10_000;
	// A commit runs the repository's hooks, which galopin stops after 120 s (§9.3).
	if (op === "git.commit") return 130_000;
	if (op === "coord.read" || op === "coord.send" || op === "coord.spawn") return 20_000;
	return 15_000;
}

export type SyncResult =
	| { epoch: string; seq: number; events: Envelope[] }
	| { epoch: string; seq: number; snapshot: Transcript };

/** `session.history`'s answer (§6): the page's messages oldest first —
 * whole messages, so a tool call and its result are never split — whether
 * still older messages exist behind it, and the cursor the next request
 * names (the page's oldest message id; empty when the page is empty). */
export interface HistoryPage {
	messages: Array<{ message: Message; parts: Part[] }>;
	hasMore: boolean;
	before?: string;
}

// -- frames -------------------------------------------------------------------

/** M→C, the first frame on every connection. */
export interface HelloFrame {
	type: "hello";
	protocol: number;
	agent: {
		version: string;
		os: string;
		arch: string;
		hostname: string;
		container?: boolean;
		/** How galopin is kept running there: "service", "terminal", "mac_app" or "docker". */
		runMode?: string | null;
		/** Whether this galopin can upgrade itself when Cerea asks (§6 `machine.upgrade`). */
		upgrade?: { inPlace: boolean; reason: string } | null;
	};
	backends: Backend[];
	machine?: Machine;
	policy: Policy;
	credential: { state: CredentialState };
}

/** C→M, answering `hello`. */
export interface WelcomeFrame {
	type: "welcome";
	deviceId: string;
	status: "pending" | "paired";
	/** What this Cerea answers beyond the ops it sends: `machineCalls` lists
	 * the `call` op families (§5) it serves. Absent on an older Cerea. */
	features?: { machineCalls: string[] };
}

/** C→M, sent once the browser confirms a pending machine. */
export interface StatusFrame {
	type: "status";
	status: "paired";
}

/** C→M, one outstanding operation. */
export interface ReqFrame {
	type: "req";
	id: string;
	op: OpName;
	args: unknown;
}

/** M→C, answering a `req` by id. */
export type ResFrame =
	| { type: "res"; id: string; ok: true; result: unknown }
	| {
			type: "res";
			id: string;
			ok: false;
			error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
	  };

/** M→C, pushed for every session of the machine. */
export interface EventFrame {
	type: "event";
	sessionId: string;
	epoch: string;
	seq: number;
	/** The top-level ancestor of `sessionId` (itself for a top-level
	 * session). Optional for forward compatibility: older machines omit
	 * it and Cerea falls back to `sessionId`. */
	rootSessionId?: string;
	event: NormalizedEvent;
}

/** M→C, a request the machine makes of Cerea on behalf of one of its
 * sessions (§5): Cerea acts as the device's owner and answers `callres`. */
export interface CallFrame {
	type: "call";
	id: string;
	op: string;
	sessionId: string;
	rootSessionId: string;
	caller: CallCaller;
	args: Record<string, unknown>;
}

/** The calling session's facts as galopin knows them (its root's selector). */
export interface CallCaller {
	workspaceId: string;
	permissionMode: PermissionMode;
	coordination: CoordinationKey[];
}

export const CALL_ERROR_CODES = [
	"invalid",
	"forbidden",
	"not_found",
	"limit",
	"unavailable",
	"unsupported",
] as const;
export type CallErrorCode = (typeof CALL_ERROR_CODES)[number];

/** C→M, answering a `call` by id. */
export type CallResFrame =
	| { type: "callres"; id: string; ok: true; result: unknown }
	| { type: "callres"; id: string; ok: false; error: { code: CallErrorCode; message: string } };

/** M→C, the gateway/enrollment credential's health. */
export interface CredentialFrame {
	type: "credential";
	state: CredentialState;
	detail?: string;
}

/** M→C, token renewal. */
export interface AuthFrame {
	type: "auth";
	token: string;
}

export type MachineToCereaFrame =
	| HelloFrame
	| ResFrame
	| EventFrame
	| CredentialFrame
	| AuthFrame
	| NoticeFrame
	| CallFrame
	| McpFrame;

/** The `type` of every frame in each direction (§5), as runtime lists for the shared
 * protocol fixtures; each is checked against its union at compile time. */
export const MACHINE_TO_CEREA_FRAME_TYPES = [
	"hello",
	"res",
	"event",
	"credential",
	"auth",
	"notice",
	"call",
	"mcp",
] as const satisfies readonly MachineToCereaFrame["type"][];
export type MachineFramesAreComplete = AssertNever<
	Exclude<MachineToCereaFrame["type"], (typeof MACHINE_TO_CEREA_FRAME_TYPES)[number]>
>;
export const CEREA_TO_MACHINE_FRAME_TYPES = [
	"welcome",
	"status",
	"req",
	"callres",
	"mcp",
] as const satisfies readonly (
	WelcomeFrame | StatusFrame | ReqFrame | CallResFrame | McpFrame
)["type"][];
export type CereaFramesAreComplete = AssertNever<
	Exclude<
		(WelcomeFrame | StatusFrame | ReqFrame | CallResFrame | McpFrame)["type"],
		(typeof CEREA_TO_MACHINE_FRAME_TYPES)[number]
	>
>;

/** The `call` op families' ops Cerea answers (§5 Machine calls); `machineCalls.ts` keys its
 * handler table by this type, so an op cannot be added to one without the other. */
export const MACHINE_CALL_OPS = [
	"schedule.context",
	"schedule.list",
	"schedule.create",
	"schedule.update",
	"schedule.delete",
	"connector.list",
	"connector.call",
	"browser.key",
	"coord.list",
	"coord.resolve",
	"coord.read",
	"coord.send",
	"coord.spawn",
] as const;
export type MachineCallOp = (typeof MACHINE_CALL_OPS)[number];

// -- zod parsing for frames arriving from the machine ------------------------
//
// The machine is authenticated (§3) but its frames are still untrusted input
// off a socket; a malformed frame is dropped or closes the connection with
// 4000, never a thrown 500 deep in a handler.

const backendSchema = z.object({
	id: z.string(),
	version: z.string(),
	capabilities: z.object({
		diff: z.boolean(),
		children: z.boolean(),
		usage: z.boolean(),
		compact: z.boolean(),
		images: z.boolean(),
		files: z.boolean(),
		worktrees: z.boolean(),
		questions: z.boolean(),
		toolImages: z.boolean().optional(),
		agentTools: z.boolean().optional(),
		coordinationGrant: z.boolean().optional(),
		steer: z.boolean().optional(),
		queue: z.boolean().optional(),
		unrevert: z.boolean().optional(),
		fork: z.boolean().optional(),
		scheduleTools: z.boolean().optional(),
		showUser: z.boolean().optional(),
		gatewayTools: z.boolean().optional(),
		historyPaging: z.boolean().optional(),
	}),
});

const policySchema = z.object({
	autoAccept: z.enum(["allowed", "denied"]).optional(),
	permission: z
		.object({
			max: z.record(z.string(), z.string()).optional(),
			rules: z.record(z.string(), z.string()).optional(),
		})
		.optional(),
	// `limits` (an older galopin still sends it) is not read: ADR 0109, no machine limits.
	workspaceRoots: z.array(z.string()),
	allowFreeModels: z.boolean(),
	files: z.enum(["read", "off"]).optional(),
	fileDeny: z.array(z.string()).optional(),
	fileWrite: z.enum(["allowed", "denied"]).optional(),
	terminal: z.enum(["allowed", "denied"]).optional(),
	maxTerminals: z.number().optional(),
	agentTools: z.enum(["allowed", "denied"]).optional(),
	relayedCoordination: z.enum(["allowed", "denied"]).optional(),
	backgroundSubagents: z.enum(["allowed", "denied"]).optional(),
});

const machineSchema = z.object({
	mode: z.string().nullish(),
	// A capability this build does not know is carried through untouched
	// (`delegateProfiles` among the known ones: absent reads false).
	capabilities: z.record(z.string(), z.boolean()),
});

export const helloFrameSchema: z.ZodType<HelloFrame> = z.object({
	type: z.literal("hello"),
	protocol: z.number(),
	agent: z.object({
		// A version is a short string; the bound keeps one hello from storing a long value.
		version: z.string().max(64),
		os: z.string(),
		arch: z.string(),
		hostname: z.string(),
		container: z.boolean().optional(),
		runMode: z.string().max(32).nullish(),
		upgrade: z.object({ inPlace: z.boolean(), reason: z.string().max(32) }).nullish(),
	}),
	backends: z.array(backendSchema),
	machine: machineSchema.optional(),
	policy: policySchema,
	credential: z.object({ state: z.enum(["ok", "expiring", "expired"]) }),
});

// Not annotated `z.ZodType<ResFrame>`: zod infers an object's `unknown`-typed
// field as optional (it accepts `undefined`), which the strict `ResFrame`
// union (`result: unknown`, always present) then rejects on assignment.
// `parseMachineFrame` below casts through the runtime check instead.
export const resFrameSchema = z.union([
	z.object({ type: z.literal("res"), id: z.string(), ok: z.literal(true), result: z.unknown() }),
	z.object({
		type: z.literal("res"),
		id: z.string(),
		ok: z.literal(false),
		error: z.object({
			code: z.enum(ERROR_CODES),
			message: z.string(),
			details: z.record(z.string(), z.unknown()).optional(),
		}),
	}),
]);

const normalizedEventSchema: z.ZodType<NormalizedEvent> = z.any();

export const eventFrameSchema: z.ZodType<EventFrame> = z.object({
	type: z.literal("event"),
	sessionId: z.string(),
	epoch: z.string(),
	seq: z.number(),
	event: normalizedEventSchema,
});

export const callFrameSchema: z.ZodType<CallFrame> = z.object({
	type: z.literal("call"),
	id: z.string().min(1).max(128),
	op: z.string().min(1).max(64),
	sessionId: z.string().min(1).max(256),
	rootSessionId: z.string().min(1).max(256),
	caller: z.object({
		workspaceId: z.string().max(256),
		permissionMode: z.enum(["deny", "ask", "allow"]),
		coordination: z.array(z.enum(COORDINATION_KEYS)).max(COORDINATION_KEYS.length),
	}),
	args: z.record(z.string(), z.unknown()),
});

export const credentialFrameSchema: z.ZodType<CredentialFrame> = z.object({
	type: z.literal("credential"),
	state: z.enum(["ok", "expiring", "expired"]),
	detail: z.string().optional(),
});

export const authFrameSchema: z.ZodType<AuthFrame> = z.object({
	type: z.literal("auth"),
	token: z.string(),
});

// `Notice` and `NoticeFrame` are not annotated `z.ZodType<...>`: the
// `terminal.state` case's `terminal` (a full `Terminal`) is validated only
// loosely here (any object) rather than field-by-field — this frame is
// machine-level and lossy by design (§9.5), and a receiver that gets a
// malformed one is meant to fall back to re-querying `terminal.list`, not to
// have the whole frame dropped over one unexpected field.
const noticeSchema = z.union([
	z.object({
		kind: z.literal("files.changed"),
		paths: z.array(z.string()),
		overflow: z.boolean().optional(),
	}),
	z.object({
		kind: z.literal("terminal.exit"),
		exitCode: z.number().optional(),
		signal: z.string().optional(),
	}),
	z.object({ kind: z.literal("terminal.title"), title: z.string() }),
	z.object({ kind: z.literal("terminal.state"), terminal: z.record(z.string(), z.unknown()) }),
]);

export const noticeFrameSchema = z.object({
	type: z.literal("notice"),
	scope: z.object({ workspaceId: z.string().optional(), terminalId: z.string().optional() }),
	event: noticeSchema,
});

/** Parse one machine→Cerea frame; `null` for anything unrecognized (dropped,
 * never thrown — forward compatibility per the spec). */
export function parseMachineFrame(raw: unknown): MachineToCereaFrame | null {
	if (typeof raw !== "object" || raw === null || !("type" in raw)) return null;
	// Each case checks `raw` against its schema, then returns `raw` itself, not
	// `.data`: the cast is safe by that check, and zod would strip fields a newer
	// machine sends that this build does not know yet.
	switch ((raw as { type: unknown }).type) {
		case "hello":
			return helloFrameSchema.safeParse(raw).success ? (raw as unknown as HelloFrame) : null;
		case "res":
			return resFrameSchema.safeParse(raw).success ? (raw as unknown as ResFrame) : null;
		case "event":
			return eventFrameSchema.safeParse(raw).success ? (raw as unknown as EventFrame) : null;
		case "credential":
			return credentialFrameSchema.safeParse(raw).success
				? (raw as unknown as CredentialFrame)
				: null;
		case "auth":
			return authFrameSchema.safeParse(raw).success ? (raw as unknown as AuthFrame) : null;
		case "notice":
			return noticeFrameSchema.safeParse(raw).success ? (raw as unknown as NoticeFrame) : null;
		case "call": {
			const parsed = callFrameSchema.safeParse(raw);
			return parsed.success ? parsed.data : null;
		}
		case "mcp": {
			const parsed = mcpFrameSchema.safeParse(raw);
			if (!parsed.success) return null;
			return raw as unknown as McpFrame;
		}
		default:
			return null;
	}
}

/** WS subprotocol and endpoint path from the spec's §3. */
export const MACHINE_PROTOCOL = "pystino-machine.v1";
export const MACHINE_PATH = "/api/v2/code/machine";

/** The browser-facing terminal WebSocket (§9.6, ADR 0090 §5): a single-use
 * ticket in the query string, redeemed at the upgrade. */
export const TERMINAL_PATH = "/api/v2/code/terminal";

// -- machine powers: files (§9.3) --------------------------------------------

export interface FileEntry {
	name: string;
	path: string;
	type: "file" | "dir" | "symlink" | "other";
	size: number;
	mtime: string;
	revision?: string;
	hidden: boolean;
	ignored: boolean;
	redacted: boolean;
	symlink?: { target: string; escapes: boolean; dangling: boolean };
}

export interface FilesListResult {
	path: string;
	entries: FileEntry[];
	truncated: boolean;
}

export interface FilesReadResult {
	path: string;
	revision: string;
	size: number;
	offset: number;
	length: number;
	eof: boolean;
	kind: "text" | "binary" | "image";
	mime: string;
	encoding: "utf-8" | "base64" | "none";
	content?: string;
}

export interface FilesStatusResult {
	isGitRepo: boolean;
	branch?: string;
	head?: string;
	entries: Array<{ path: string; x: string; y: string; origPath?: string }>;
	truncated: boolean;
}

/** files.find (§9.3, ADR 0135): workspace-relative paths, best match first. */
export interface FilesFindResult {
	paths: string[];
	truncated: boolean;
}

/** One matching line of files.grep: 1-based line and column, `text` at most 512 characters. */
export interface GrepMatch {
	path: string;
	line: number;
	column: number;
	text: string;
}

export interface FilesGrepResult {
	matches: GrepMatch[];
	truncated: boolean;
	engine: "git" | "walk" | "rg";
}

/** files.watch (§9.3): a 60 s lease, renewed by calling again with the id. */
export interface FilesWatchResult {
	watchId: string;
	ttlSeconds: number;
}

/** git.status (§9.3, ADR 0135): files.status's shape for a work tree, denied files left out. */
export interface GitStatusResult {
	branch: string;
	head?: string;
	detached: boolean;
	entries: Array<{ path: string; x: string; y: string; origPath?: string }>;
	truncated: boolean;
}

/** git.diff: the two sides of one file as text, for a side-by-side view. */
export interface GitDiffResult {
	path: string;
	base: string;
	current: string;
	staged: boolean;
	binary: boolean;
	newFile: boolean;
	deleted: boolean;
	baseName: "index" | "HEAD";
}

export interface GitBranchResult {
	current: string;
	detached: boolean;
	branches: Array<{ name: string; current: boolean }>;
}

export interface GitCommitResult {
	commit: string;
	summary: string;
	/** What the repository's hooks printed, when they printed anything. */
	output?: string;
}

// -- machine powers: terminal (§9.2, §9.3) ------------------------------------

export type TerminalState = "running" | "exited";

export interface Terminal {
	id: string;
	workspaceId: string;
	title: string;
	cwd: string;
	shell: string;
	cols: number;
	rows: number;
	pid: number;
	createdAt: string;
	state: TerminalState;
	exitCode?: number;
	signal?: string;
	/** Bytes produced so far — the ring's absolute offset space. */
	offset: number;
	viewers: number;
}

export interface TerminalAttachResult {
	terminal: Terminal;
	from: number;
	reset: boolean;
	/** Base64. Present only when `reset`: the tracked modes to replay before
	 * the stream (alternate screen, bracketed paste, cursor, app-cursor). */
	prelude?: string;
}

/** A machine-level, lossy notice (§7.1/§9.5): no epoch or seq, no replay. */
export type Notice =
	| { kind: "files.changed"; paths: string[]; overflow?: boolean }
	| { kind: "terminal.exit"; exitCode?: number; signal?: string }
	| { kind: "terminal.title"; title: string }
	| { kind: "terminal.state"; terminal: Terminal };

/** M→C, machine-level and lossy (§9.5): `scope.workspaceId` for `files.*`,
 * `scope.terminalId` for `terminal.*`. */
export interface NoticeFrame {
	type: "notice";
	scope: { workspaceId?: string; terminalId?: string };
	event: Notice;
}

// -- binary terminal-stream frames (§9.2) -------------------------------------
//
// Sent only on a channel Cerea opened with `terminal.attach`, so a peer that
// never attaches never receives one. Mirrors galopin's own codec exactly
// (agent/internal/link/binary.go) — the two are the same wire contract, and
// this is the one place either half of Cerea (the live machine link, or a
// test's fake machine) builds or parses that wire form.
//
//   byte 0        kind   0x01 term.output (M→C) · 0x02 term.input (C→M) · 0x03 term.ack (C→M)
//   byte 1        L      channel id length, 1..32
//   bytes 2..L+1  channel id, ASCII [A-Za-z0-9_-]
//   next 8 bytes  u64 big-endian offset
//   rest          payload

export const BIN_TERM_OUTPUT = 0x01;
export const BIN_TERM_INPUT = 0x02;
export const BIN_TERM_ACK = 0x03;

export const MAX_CHANNEL_ID_LEN = 32;
export const MAX_OUTPUT_FRAME_PAYLOAD = 32 * 1024;
export const MAX_INPUT_FRAME_PAYLOAD = 16 * 1024;

export interface BinaryFrame {
	kind: number;
	channel: string;
	/** u64 offset. Kept as `number`: terminal byte counts never approach
	 * 2^53, and every caller here already works in `number` (Terminal.offset,
	 * the ring). */
	offset: number;
	payload: Buffer;
}

/** Renders a `BinaryFrame` as wire bytes. Throws on a channel id outside
 * 1..32 bytes — a caller bug, never untrusted input (the channel id is
 * always one Cerea itself minted). */
export function encodeBinaryFrame(frame: BinaryFrame): Buffer {
	const channelBytes = Buffer.from(frame.channel, "ascii");
	if (channelBytes.length < 1 || channelBytes.length > MAX_CHANNEL_ID_LEN) {
		throw new Error(`binary frame: channel id length out of range: got ${channelBytes.length}`);
	}
	const buf = Buffer.alloc(2 + channelBytes.length + 8 + frame.payload.length);
	buf.writeUInt8(frame.kind, 0);
	buf.writeUInt8(channelBytes.length, 1);
	channelBytes.copy(buf, 2);
	buf.writeBigUInt64BE(BigInt(frame.offset), 2 + channelBytes.length);
	frame.payload.copy(buf, 2 + channelBytes.length + 8);
	return buf;
}

/** Parses wire bytes off the socket — always untrusted (even an
 * authenticated machine's own bytes are attacker-reachable if it is
 * compromised, and this parser must never throw or hang on garbage).
 * Returns `null` for anything short or malformed, mirroring galopin's own
 * decoder, which is fuzzed. */
export function decodeBinaryFrame(raw: Buffer): BinaryFrame | null {
	if (raw.length < 2) return null;
	const kind = raw.readUInt8(0);
	const channelLen = raw.readUInt8(1);
	if (channelLen < 1 || channelLen > MAX_CHANNEL_ID_LEN) return null;
	if (raw.length < 2 + channelLen + 8) return null;
	const channel = raw.toString("ascii", 2, 2 + channelLen);
	if (!/^[A-Za-z0-9_-]+$/.test(channel)) return null;
	const offset = raw.readBigUInt64BE(2 + channelLen);
	const payload = raw.subarray(2 + channelLen + 8);
	// Offsets never legitimately reach 2^53; a value beyond it is either
	// malformed or an implausible 8 EiB stream, either way rejected rather
	// than silently truncated by Number().
	if (offset > BigInt(Number.MAX_SAFE_INTEGER)) return null;
	return { kind, channel, offset: Number(offset), payload: Buffer.from(payload) };
}

/** The model provider is refusing or failing and the backend is waiting to try
 * again (PROTOCOL.md §7): `message` is the provider's own text, `next` the
 * epoch milliseconds of the next try when known. */
export interface RetryInfo {
	attempt: number;
	message: string;
	next?: number;
}

// -- profiles.list / profiles.set (§6 "Delegate profiles") --------------------

/** A machine's delegate profiles: a name and a model each, and at most one
 * default. */
export interface DelegateProfiles {
	default: string | null;
	profiles: Array<{ name: string; model: string }>;
}

/** The most profiles a machine keeps, and the shape a name must have: the
 * machine enforces both, the panel only mirrors them to say so early. */
export const MAX_DELEGATE_PROFILES = 32;
export const DELEGATE_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const delegateProfilesSchema = z.object({
	// Optional fields arrive as null from some peers: every one is `.nullish()`.
	default: z.string().nullish(),
	profiles: z.record(z.string(), z.object({ model: z.string().nullish() })).nullish(),
});

/** Parse a `profiles.list` / `profiles.set` answer: profiles sorted by name,
 * an entry with no model dropped (the machine never stores one), a default
 * that names nothing dropped. Anything that is not an object reads as empty. */
export function parseDelegateProfiles(raw: unknown): DelegateProfiles {
	const parsed = delegateProfilesSchema.safeParse(raw);
	if (!parsed.success) return { default: null, profiles: [] };
	const profiles = Object.entries(parsed.data.profiles ?? {})
		.filter(([, p]) => typeof p.model === "string" && p.model !== "")
		.map(([name, p]) => ({ name, model: p.model as string }))
		.sort((a, b) => a.name.localeCompare(b.name));
	const def = parsed.data.default ?? null;
	return { default: def !== null && profiles.some((p) => p.name === def) ? def : null, profiles };
}

/** The wire body of `profiles.set` for an edited list. */
export function delegateProfilesBody(set: DelegateProfiles): {
	default: string | null;
	profiles: Record<string, { model: string }>;
} {
	return {
		default: set.default,
		profiles: Object.fromEntries(set.profiles.map((p) => [p.name, { model: p.model }])),
	};
}
