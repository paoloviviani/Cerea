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
import type { CoordinationKey } from "./machineProtocolConstants.ts";
import {
	COORDINATION_KEYS,
	PERMISSION_CLASSES,
	PERMISSION_MODES,
	PERMISSION_STEPS,
	BIN_TERM_ACK,
	BIN_TERM_INPUT,
	BIN_TERM_OUTPUT,
	DELEGATE_PROFILE_NAME,
	BROWSER_PATH,
	BROWSER_PIPE_VERSION,
	BROWSER_PROTOCOL_VERSION,
	MAX_BROWSER_MESSAGE_BYTES,
	MACHINE_PATH,
	MACHINE_PROTOCOL,
	MAX_CHANNEL_ID_LEN,
	MAX_DELEGATE_PROFILES,
	MAX_INPUT_FRAME_PAYLOAD,
	MAX_OUTPUT_FRAME_PAYLOAD,
	TERMINAL_PATH,
	machineMode,
	stepOf,
	stepToWire,
} from "./machineProtocolConstants.ts";
export {
	COORDINATION_KEYS,
	PERMISSION_CLASSES,
	PERMISSION_MODES,
	PERMISSION_STEPS,
	BIN_TERM_ACK,
	BIN_TERM_INPUT,
	BIN_TERM_OUTPUT,
	DELEGATE_PROFILE_NAME,
	BROWSER_PATH,
	BROWSER_PIPE_VERSION,
	BROWSER_PROTOCOL_VERSION,
	MAX_BROWSER_MESSAGE_BYTES,
	MACHINE_PATH,
	MACHINE_PROTOCOL,
	MAX_CHANNEL_ID_LEN,
	MAX_DELEGATE_PROFILES,
	MAX_INPUT_FRAME_PAYLOAD,
	MAX_OUTPUT_FRAME_PAYLOAD,
	TERMINAL_PATH,
	machineMode,
	stepOf,
	stepToWire,
};
export type {
	CoordinationKey,
	MachineMode,
	PermissionClass,
	PermissionStep,
} from "./machineProtocolConstants.ts";

// -- backend/policy, reported once in `hello` --------------------------------

// -- domain types (§6 result shapes) -----------------------------------------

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

export const permissionRuleSchema = z.object({
	permission: z.string(),
	pattern: z.string(),
	action: z.enum(["allow", "deny", "ask"]),
	source: z.string().optional(),
});

export const savedApprovalSchema = z.object({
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

// -- normalized events (§7) --------------------------------------------------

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
	"background",
] as const satisfies readonly NormalizedEvent["kind"][];
export type EventKindsAreComplete = AssertNever<
	Exclude<NormalizedEvent["kind"], (typeof NORMALIZED_EVENT_KINDS)[number]>
>;
type AssertNever<T extends never> = T;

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
	"session.revertPreview",
	"browser.stage",
	"browser.stageShared",
	"browser.unstage",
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
	"files.push",
	"files.pull",
	"session.setEffort",
	"session.unrevert",
	"backend.modes",
	"backend.models",
	"backend.commands",
	"profiles.list",
	"profiles.set",
	"agents.list",
	"agents.setDefault",
	"agents.setSetup",
	"agents.tools",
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
 * channel's end. `closed.reason` is read as a string, so a newer galopin's extra reason never
 * drops the frame; `McpFrame` narrows it to the reasons this build knows. */
export const mcpFrameSchema = z.object({
	type: z.literal("mcp"),
	channelId: z.string().min(1).max(256),
	message: z.unknown().optional(),
	closed: z.object({ reason: z.string(), detail: z.string().nullish() }).nullish(),
});
export type McpFrame = Omit<z.infer<typeof mcpFrameSchema>, "closed"> & {
	closed?: { reason: McpClosedReason; detail?: string | null };
};

export const ERROR_CODES = [
	"not_found",
	"invalid",
	"forbidden",
	"unavailable",
	"backend",
	"unsupported",
	"conflict",
	"too_large",
	/** The session is open in a terminal (ADR 0180 item 18): `data: {force, agent}`. */
	"open_elsewhere",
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
	// Read again at its source (`refresh`), which can be slow.
	if (op === "backend.models") return 60_000;
	// A rollback and its preview may load the session and wait for the engine.
	if (op === "session.revert" || op === "session.revertPreview") return 60_000;
	// machine.upgrade answers once the installer has fetched itself and detached.
	if (op === "machine.upgrade") return 60_000;
	// A search runs 5 s machine-side (§9.3); Cerea gives it 10 s.
	if (op === "files.find" || op === "files.grep") return 10_000;
	// A transfer streams up to 50 MiB over HTTPS to Cerea's origin (§9.3, ADR 0152).
	if (op === "files.push" || op === "files.pull") return 300_000;
	// A commit runs the repository's hooks, which galopin stops after 120 s (§9.3).
	if (op === "git.commit") return 130_000;
	if (op === "coord.read" || op === "coord.send" || op === "coord.spawn") return 20_000;
	return 15_000;
}

// -- frames -------------------------------------------------------------------

export const CALL_ERROR_CODES = [
	"invalid",
	"forbidden",
	"not_found",
	"limit",
	"unavailable",
	"unsupported",
] as const;
export type CallErrorCode = (typeof CALL_ERROR_CODES)[number];

export type MachineToCereaFrame =
	| HelloFrame
	| ResFrame
	| EventFrame
	| CredentialFrame
	| AuthFrame
	| NoticeFrame
	| CallFrame
	| McpFrame
	| ConnectFrame
	| BrowserFrame
	| PingFrame;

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
	"connect",
	"browser",
	"ping",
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
	"connected",
	"browser",
	"pong",
] as const satisfies readonly (
	| WelcomeFrame
	| StatusFrame
	| ReqFrame
	| CallResFrame
	| McpFrame
	| ConnectedFrame
	| BrowserFrame
	| PongFrame
)["type"][];
export type CereaFramesAreComplete = AssertNever<
	Exclude<
		(
			| WelcomeFrame
			| StatusFrame
			| ReqFrame
			| CallResFrame
			| McpFrame
			| ConnectedFrame
			| BrowserFrame
			| PongFrame
		)["type"],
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
	"schedule.again",
	"connector.list",
	"connector.call",
	"tools.token",
	"coord.list",
	"coord.resolve",
	"coord.read",
	"coord.send",
	"coord.spawn",
] as const;
export type MachineCallOp = (typeof MACHINE_CALL_OPS)[number];

// -- the schemas: the source of every wire shape (ADR 0165) ------------------
//
// Each shape below is a zod schema, and its TypeScript type is `z.infer` of it. The schemas
// are also emitted as JSON Schema (`npm run protocol-schema` → `agent/protocol-schema/`), and
// galopin's conformance test checks its Go structs against that file. A protocol field is
// added here first. A schema says what a receiver may rely on: a field an older galopin (or a
// gateway that nulls what is unset) can leave out is optional here even when current galopin
// always sends it. Where Go and a schema differ on purpose, the conformance test's
// `protoSchemaAllowed` says why. Receivers stay lenient at runtime (`parseMachineFrame`): zod
// strips what it does not know and a newer machine's extra field is never an error.

/** Every named shape, by the id it has in the emitted schema (`$defs`). */
export const protocolRegistry = z.registry<{ id: string }>();

function def<T extends z.ZodType>(id: string, schema: T): T {
	protocolRegistry.add(schema, { id });
	return schema;
}

export const permissionModeSchema = z.enum(["deny", "ask", "allow"]);
export const permissionClassSchema = z.enum(PERMISSION_CLASSES);
export const autoClassWordSchema = z.enum(["run", "ask", "rules"]);
export const autoClassesSchema = z.partialRecord(permissionClassSchema, autoClassWordSchema);
export const sessionStatusSchema = z.enum(["idle", "busy", "retry", "error"]);
export const credentialStateSchema = z.enum(["ok", "expiring", "expired"]);
export const errorCodeSchema = z.enum(ERROR_CODES);
export const callErrorCodeSchema = z.enum(CALL_ERROR_CODES);
export const terminalStateSchema = z.enum(["running", "exited"]);

export type PermissionMode = z.infer<typeof permissionModeSchema>;
export type AutoClassWord = z.infer<typeof autoClassWordSchema>;
export type AutoClasses = z.infer<typeof autoClassesSchema>;
export type SessionStatus = z.infer<typeof sessionStatusSchema>;
export type CredentialState = z.infer<typeof credentialStateSchema>;
export type TerminalState = z.infer<typeof terminalStateSchema>;

/** hello.backends[]: a backend and what it can do. The first eight capabilities are always
 * sent; every other one is absent on a galopin older than it, and absent reads false. */
export const backendSchema = def(
	"Backend",
	z.object({
		id: z.string(),
		version: z.string(),
		/** Which agent it is (`opencode`, `vibe`, `goose`, `claude`): absent on an older galopin. Read as a
		 * string, so that an agent a newer galopin adds never drops the whole hello. */
		engine: z.string().optional(),
		capabilities: z.object({
			diff: z.boolean(),
			children: z.boolean(),
			usage: z.boolean(),
			compact: z.boolean(),
			images: z.boolean(),
			files: z.boolean(),
			worktrees: z.boolean(),
			/** The user-question tool design: a native multiple-choice question mechanism
			 * (opencode: its built-in "question" tool). ACP reports false. */
			questions: z.boolean(),
			/** Roll a session back to before one of its user messages (session.revert). */
			revert: z.boolean().optional(),
			/** Whether a revert also restores files (opencode: in a git repository). */
			revertFiles: z.boolean().optional(),
			/** `session.revertPreview` names the files a revert would restore. */
			revertPreview: z.boolean().optional(),
			/** A per-session thinking effort (session.setEffort). */
			efforts: z.boolean().optional(),
			/** false: Plan cannot be guaranteed for this agent, so it is not offered. */
			plan: z.boolean().optional(),
			/** Tool calls list their images on the part (`attachments`) and `session.attachment`
			 * serves the bytes (§6/§7). */
			toolImages: z.boolean().optional(),
			/** galopin installed its agent-coordination tools into the backend (§6 "Agent
			 * tools"): `session_list`/`session_spawn`/`session_send`. */
			agentTools: z.boolean().optional(),
			/** `session.grantCoordination` works on this machine (§6). */
			coordinationGrant: z.boolean().optional(),
			/** A `session.prompt` sent mid-turn is accepted and folded into the running turn
			 * (steering) rather than refused. */
			steer: z.boolean().optional(),
			/** `session.unrevert` works. Absent on an older machine, which had it with `revert`:
			 * read as true when `revert` is. */
			unrevert: z.boolean().optional(),
			/** `session.fork` works: a native copy of the session up to a turn (Mistral Vibe). */
			fork: z.boolean().optional(),
			/** A `session.prompt` sent mid-turn is held by the machine and sent when the turn
			 * ends: `queue` events list what is waiting and `session.dequeue` withdraws one. */
			queue: z.boolean().optional(),
			/** galopin installed the schedule tools, which reach Cerea as `call` frames (§5). */
			scheduleTools: z.boolean().optional(),
			/** `schedule_again` is among them: a scheduled run can plan one more check. */
			scheduleAgain: z.boolean().optional(),
			/** galopin installed `show_user` and lists the file a call showed on the tool part
			 * (`presented`, §7). */
			showUser: z.boolean().optional(),
			/** galopin installed `transcribe` and `extract_document` (§6 "Agent tools"). */
			gatewayTools: z.boolean().optional(),
			/** A session's older transcript can be paged (§6 `session.history`). */
			historyPaging: z.boolean().optional(),
		}),
	})
);
export type Backend = z.infer<typeof backendSchema>;

/** hello.policy: the machine owner's say over what Cerea may do there. */
export const policySchema = def(
	"Policy",
	z.object({
		/** Retired. The machine still sends the constant "denied" for one release; nothing reads it. */
		autoAccept: z.enum(["allowed", "denied"]).optional(),
		/** The machine's permission policy: `max` is the ceiling, `rules` the machine's own
		 * rules. None of it is writable over the link. */
		permission: z
			.object({
				max: z.record(z.string(), z.string()).optional(),
				rules: z.record(z.string(), z.string()).optional(),
			})
			.optional(),
		// `limits` (an older galopin still sends it) is not read: ADR 0109, no machine limits.
		workspaceRoots: z.array(z.string()),
		allowFreeModels: z.boolean(),
		/** The computer was paired with "Force Pystino models" off (ADR 0180).
		 * `allowFreeModels` is what holds now: paired so and allowed by Cerea. */
		ownModelsPaired: z.boolean().optional(),
		/** The explorer's read access (§9): "read", or "off" from a connectors-only computer or an
		 * older galopin with it turned off. */
		files: z.enum(["read", "off"]).optional(),
		/** The secret deny list in force (globs; "!" exempts). */
		fileDeny: z.array(z.string()).optional(),
		/** Write access (§9): "allowed", or "denied" from a connectors-only computer or an older
		 * galopin with saving turned off. */
		fileWrite: z.enum(["allowed", "denied"]).optional(),
		/** The terminal veto (§9): "allowed" or "denied" (when absent; enroll writes "allowed",
		 * `policy set --no-terminal` "denied"). */
		terminal: z.enum(["allowed", "denied"]).optional(),
		/** `terminal.open` beyond this count answers `invalid` (default 8). */
		maxTerminals: z.number().optional(),
		/** The agent-coordination tools' opt-out (§4): "denied" installs none of
		 * session_list/session_read/session_send/session_spawn. Older machines omit it: read as allowed. */
		agentTools: z.enum(["allowed", "denied"]).optional(),
		/** The relayed-coordination veto (§4, ADR 0121): "denied" refuses every inbound
		 * `coord.*` request, `coord.list` included. Absent reads allowed; `agentTools:
		 * "denied"` implies denied. */
		relayedCoordination: z.enum(["allowed", "denied"]).optional(),
		/** Whether opencode may run background subagents (task background:true): "allowed"
		 * (enroll's default) or "denied" (`policy set --no-background-subagents`; also what an absent field means). */
		backgroundSubagents: z.enum(["allowed", "denied"]).optional(),
	})
);
export type Policy = z.infer<typeof policySchema>;

/** hello.machine (§9): what this galopin build implements on this OS. A capability this
 * build does not know is carried through untouched (`delegateProfiles` among the known
 * ones: absent reads false). */
const machineCapabilitiesSchema = z.object({
	/** The machine has an `mcp.json` and answers the `mcp.*` ops (§10). */
	mcp: z.boolean().optional(),
	files: z.boolean().optional(),
	fileSearch: z.boolean().optional(),
	fileWatch: z.boolean().optional(),
	/** `browser.stage` / `browser.unstage` work (§10.7): a conversation file written to a
	 * private folder of the browser state, for a browser tool that takes a path. */
	browserStage: z.boolean().optional(),
	fileWrite: z.boolean().optional(),
	/** `git.*` work (§9.3, ADR 0135): the small git panel. Absent reads false. */
	git: z.boolean().optional(),
	/** `files.upload.*` work (§9.3): chunked upload of any file, up to 200 MiB. */
	fileUpload: z.boolean().optional(),
	/** `files.download` works (§9.3): raw bytes of any file, in chunks. */
	fileDownload: z.boolean().optional(),
	/** `files.delete` works (§9.3): removes one regular file against its revision. */
	fileDelete: z.boolean().optional(),
	/** `files.push` / `files.pull` work (§9.3, ADR 0152): a file moves to or from Cerea
	 * over HTTPS with a ticket, not as base64 on the link. */
	fileTransfer: z.boolean().optional(),
	/** `cerea-files`' `write_file` takes `encoding: "base64"` and saves a file of any type
	 * (§10.8). Absent reads false: that galopin would save base64 as text. */
	sharedFileSave: z.boolean().optional(),
	/** `files.zip.*` work (§9.3): a folder as a streamed zip. */
	folderDownload: z.boolean().optional(),
	terminal: z.boolean().optional(),
	/** `profiles.list` / `profiles.set` work (§6 "Delegate profiles"). */
	delegateProfiles: z.boolean().optional(),
	/** `agents.list` / `agents.setDefault` work, a profile can name an agent, and
	 * `session.create` and `backend.*` honour `backend` (§6). */
	agents: z.boolean().optional(),
	/** `agents.setSetup` and `agents.tools` work (§6). */
	agentSetup: z.boolean().optional(),
	/** `backend.models` takes `refresh`, and reads an old list again by itself (§6). */
	modelRefresh: z.boolean().optional(),
	/** A turn on a session open in a terminal is refused `open_elsewhere` (§6). */
	openElsewhere: z.boolean().optional(),
	/** This galopin sends `coord.*` machine calls and answers the `coord.*` requests
	 * (§5, §6, ADR 0121). Whether the owner allows it is the policy's `relayedCoordination`. */
	relayedCoordination: z.boolean().optional(),
	/** Takes Cerea's `rule` reply to a relayed call's card when its own state agrees, and words a
	 * relayed message as allowed by the user or their permissions (§11). Without it on both
	 * computers every relayed call is a card. */
	relayedByRule: z.boolean().optional(),
	/** `session.changes` works (§6): what the agent changed in one turn, from git snapshots. */
	sessionChanges: z.boolean().optional(),
	/** The Auto map's `outside` class accepts the word `rules` (Secret rules, C175). */
	secretRules: z.boolean().optional(),
	/** Takes Cerea's `rule` reply to an outside-access card that Secret rules would have run, after
	 * checking it itself. Without it such a card is the user's when there is no approval model. */
	outsideByRule: z.boolean().optional(),
	/** galopin calls a session's Cerea connectors on the run's own MCP endpoint, with a token from
	 * the `tools.token` call (§5, ADR 0166). Absent reads false: `connector.call`. */
	runTools: z.boolean().optional(),
	/** The Cerea browser extension (§10.9): this computer is a browser, its pipe carries
	 * Playwright's debugger traffic. Accepted only on the browser endpoint. */
	browserPipe: z.boolean().optional(),
});

export const machineSchema = def(
	"Machine",
	z.object({
		/** `"connectors"` for a connectors-only galopin (§10.2): no coding agent, only local MCP
		 * servers. Absent (an older galopin) reads as `"agent"`. */
		mode: z.string().nullish(),
		capabilities: machineCapabilitiesSchema.catchall(z.boolean()),
	})
);
/** The type leaves out the index signature the schema adds for capabilities this build does not know. */
export type Machine = Omit<z.infer<typeof machineSchema>, "capabilities"> & {
	capabilities: z.infer<typeof machineCapabilitiesSchema>;
};

// -- domain types (§6 result shapes) -----------------------------------------

export const workspaceSchema = def(
	"Workspace",
	z.object({
		id: z.string(),
		name: z.string(),
		path: z.string(),
		createdAt: z.string(),
		isGitRepo: z.boolean(),
		worktreeOf: z.string().optional(),
		branch: z.string().optional(),
	})
);
export type Workspace = z.infer<typeof workspaceSchema>;

/** One `workspace.suggest` result: a directory autocomplete candidate. */
export const directorySchema = def(
	"Directory",
	z.object({
		path: z.string(),
		name: z.string(),
		isGitRepo: z.boolean(),
		/** A folder outside the allowed ones that is on the way to one: not one to add. */
		leadsToRoot: z.boolean().optional(),
	})
);
export type Directory = z.infer<typeof directorySchema>;

export const usageSchema = def(
	"Usage",
	z.object({
		input: z.number(),
		output: z.number(),
		reasoning: z.number(),
		cacheRead: z.number(),
		cacheWrite: z.number(),
		cost: z.number(),
		contextUsed: z.number(),
		/** The model's context size; null or absent when it published no limit (Go leaves the field
		 * out then). */
		contextMax: z.number().nullish(),
	})
);
export type Usage = z.infer<typeof usageSchema>;

/** A parent's subagents: direct children, those mid-turn, and descendants waiting on a
 * permission reply. */
const childSummarySchema = z.object({
	children: z.number(),
	running: z.number(),
	waiting: z.number(),
});

/** A session's own commands left running in the background: `running` ones are waited for,
 * `persistent` ones were left running on purpose (or are too old to wait for). */
const backgroundSchema = z.object({
	running: z.number(),
	persistent: z.number(),
});

export const sessionSchema = def(
	"Session",
	z.object({
		id: z.string(),
		workspaceId: z.string(),
		backend: z.string(),
		title: z.string(),
		status: sessionStatusSchema,
		pendingPermissions: z.number(),
		modeId: z.string().nullable(),
		modelId: z.string().nullable(),
		/** The session's blanket permission setting (`session.setPermissionMode`). A child reports
		 * its root's. Absent on a machine that predates the selector. */
		permissionMode: permissionModeSchema.optional(),
		/** The Auto map (ADR 0109): present, with `permissionMode: "ask"`, only on an Auto session. */
		autoClasses: autoClassesSchema.optional(),
		/** An earlier Deny stuck in this session's stored rules (opencode keeps them forever):
		 * subagents started from here have their first turn refused. */
		staleDeny: z.boolean().optional(),
		/** A deny in the stored rules that the machine's ceiling no longer imposes. */
		stalePolicy: z.boolean().optional(),
		/** A subagent idle after a turn a Stop cut short: its work did not finish. */
		cancelled: z.boolean().optional(),
		parentId: z.string().nullable(),
		/** For a child session (session.children): the parent's tool call that spawned it. */
		parentToolCallId: z.string().optional(),
		/** The top-level ancestor (the session itself when it has no parent). */
		rootId: z.string().optional(),
		childSummary: childSummarySchema.optional(),
		/** Omitted when both counts are 0, and by a machine that predates it. */
		background: backgroundSchema.optional(),
		/** The thinking effort chosen for this session (session.setEffort). */
		effort: z.string().optional(),
		/** A top-level session another session created with `session_spawn` (PROTOCOL.md §6/§7):
		 * the spawner and its title at that moment. Not a tree edge — `parentId` stays null. */
		spawnedBy: z
			.object({
				sessionId: z.string(),
				title: z.string(),
				/** Set when a session of ANOTHER computer started this one (ADR 0121): that computer's
				 * Cerea device id and name, and the hop of the first message. */
				computerId: z.string().optional(),
				computer: z.string().optional(),
				hop: z.number().optional(),
			})
			.optional(),
		createdAt: z.string(),
		updatedAt: z.string(),
		usage: usageSchema.nullable(),
	})
);
export type Session = z.infer<typeof sessionSchema>;

export const modeSchema = def(
	"Mode",
	z.object({ id: z.string(), label: z.string(), description: z.string().optional() })
);
export type Mode = z.infer<typeof modeSchema>;

export const modelSchema = def(
	"Model",
	z.object({
		id: z.string(),
		label: z.string(),
		providerId: z.string(),
		isDefault: z.boolean().optional(),
		contextWindow: z.number().optional(),
		images: z.boolean().optional(),
		reasoning: z.boolean().optional(),
		/** The model's thinking-effort levels, low to high (opencode variants). */
		efforts: z.array(z.string()).optional(),
	})
);
export type Model = z.infer<typeof modelSchema>;

/** A prompt's non-text input. */
export const attachmentSchema = def(
	"Attachment",
	z.object({
		type: z.literal("file"),
		mime: z.string(),
		filename: z.string(),
		/** A data: URL for P0; later a Cerea attachment-store URL. */
		url: z.string(),
	})
);
export type Attachment = z.infer<typeof attachmentSchema>;

export const fileDiffSchema = def(
	"FileDiff",
	z.object({
		path: z.string(),
		status: z.enum(["added", "modified", "deleted"]),
		before: z.string(),
		after: z.string(),
		additions: z.number(),
		deletions: z.number(),
	})
);
export type FileDiff = z.infer<typeof fileDiffSchema>;

export const todoSchema = def(
	"Todo",
	z.object({
		id: z.string(),
		content: z.string(),
		status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
		priority: z.string().optional(),
	})
);
export type Todo = z.infer<typeof todoSchema>;

export const messageSchema = def(
	"Message",
	z.object({
		id: z.string(),
		role: z.enum(["user", "assistant"]),
		parentId: z.string().optional(),
		createdAt: z.string(),
		modeId: z.string().optional(),
		modelId: z.string().optional(),
		completedAt: z.string().optional(),
		error: z.string().optional(),
		/** `error` says what happened as it is, not a provider's refusal to frame as one. */
		errorVerbatim: z.boolean().optional(),
		/** Echoed back on the user message the machine creates from a `session.prompt` call. The
		 * key later attachments (images/files) key off. */
		clientMessageId: z.string().optional(),
		/** Another session wrote this user message with `session_send` (PROTOCOL.md §7): the
		 * sender, its title at that moment, and the message's hop count (1..3). The bubble is
		 * the sender's, not the person's. */
		sentBy: z
			.object({
				sessionId: z.string(),
				title: z.string(),
				hop: z.number(),
				/** Set when the sender is a session of ANOTHER computer of the owner (ADR 0121):
				 * Cerea's device id and name for it. The bubble is labelled from these alone. */
				computerId: z.string().optional(),
				computer: z.string().optional(),
			})
			.optional(),
		/** The transcript marker on the user message a `session.command` produced (PROTOCOL.md
		 * §7): the panel renders "/name args" as the bubble and folds the expanded template
		 * beneath it. */
		command: z.object({ name: z.string(), arguments: z.string() }).optional(),
	})
);
export type Message = z.infer<typeof messageSchema>;

/** One listed slash command (PROTOCOL.md §6 backend.commands). A command has a prompt's
 * power once run; these fields exist so the panel can show what a run would do without
 * ever carrying the template — the shell snippets and file refs are what a person must see. */
export const commandSchema = def(
	"Command",
	z.object({
		name: z.string(),
		description: z.string().optional(),
		source: z.enum(["command", "mcp", "skill"]),
		/** builtin (opencode's own init/review), project (this repo's — code the person may never
		 * have reviewed), machine (user-level or config), or null when the backend cannot say (ACP; a gateway
		 * also nulls an absent field). */
		origin: z.enum(["builtin", "machine", "project"]).nullish(),
		hints: z.array(z.string()),
		/** The command's own `agent:` frontmatter — the escalation gate's input on the machine. */
		agent: z.string().optional(),
		/** The command's own `model:` frontmatter, "provider/model". */
		model: z.string().optional(),
		subtask: z.boolean().optional(),
		/** true = the template expands a `` !`…` `` snippet; false = provably not; null (or absent) =
		 * unknown (an MCP prompt, an ACP command). */
		shell: z.boolean().nullish(),
		shellSnippets: z.array(z.string()).optional(),
		fileRefs: z.array(z.string()).optional(),
		/** sha256 of the template: what a first-run confirmation carries back, and what answers
		 * 409 when the template changed since. */
		templateHash: z.string().optional(),
	})
);
/** `origin` and `shell` may arrive as null (the schema says so); the type keeps them optional, as
 * the panel's code reads them (`toCommand` in the code API drops a null `shell`). */
export type Command = Omit<z.infer<typeof commandSchema>, "origin" | "shell"> & {
	origin?: "builtin" | "machine" | "project";
	shell?: boolean;
};

/** What a `show_user` call showed (§7 "Presented files"). */
export const toolPresentedSchema = def(
	"ToolPresented",
	z.object({
		path: z.string(),
		kind: z.string(),
		title: z.string().optional(),
		note: z.string().optional(),
		mime: z.string().optional(),
		size: z.number(),
		revision: z.string(),
	})
);
export type ToolPresented = z.infer<typeof toolPresentedSchema>;

/** One image a tool call produced (§7). No bytes; `sha256` is the lowercase hex digest of the
 * decoded image, computed on the machine. */
export const toolAttachmentSchema = def(
	"ToolAttachment",
	z.object({
		sha256: z.string(),
		mime: z.string(),
		size: z.number(),
		filename: z.string().optional(),
	})
);
export type ToolAttachment = z.infer<typeof toolAttachmentSchema>;

const partBase = { id: z.string(), messageId: z.string(), role: z.string() };

export const partSchema = def(
	"Part",
	z.discriminatedUnion("type", [
		z.object({
			...partBase,
			type: z.literal("text"),
			text: z.string(),
			synthetic: z.boolean().optional(),
		}),
		z.object({ ...partBase, type: z.literal("reasoning"), text: z.string() }),
		z.object({
			...partBase,
			type: z.literal("tool"),
			callId: z.string(),
			tool: z.string(),
			status: z.enum(["pending", "running", "completed", "error"]),
			title: z.string().optional(),
			input: z.record(z.string(), z.unknown()),
			output: z.string().optional(),
			error: z.string().optional(),
			/** Images the call produced, by reference (§7): the bytes are fetched with
			 * `session.attachment` by sha256. */
			attachments: z.array(toolAttachmentSchema).optional(),
			/** Images the call produced that `attachments` does not list (over the per-call cap,
			 * over 8 MiB, or not a raster type). */
			attachmentsOmitted: z.number().optional(),
			/** The file a completed `show_user` call showed the user (capability `showUser`, §7):
			 * named, never carried. Cerea validates it. */
			presented: toolPresentedSchema.optional(),
		}),
		z.object({
			...partBase,
			type: z.literal("file"),
			mime: z.string(),
			filename: z.string().optional(),
			url: z.string().optional(),
		}),
		z.object({
			...partBase,
			type: z.literal("subtask"),
			sessionId: z.string().optional(),
			description: z.string().optional(),
			agent: z.string().optional(),
		}),
		z.object({ ...partBase, type: z.literal("compaction"), auto: z.boolean() }),
	])
);
export type Part = z.infer<typeof partSchema>;

/** One choice offered for a Question (opencode's own QuestionOption). */
export const questionOptionSchema = def(
	"QuestionOption",
	z.object({ label: z.string(), description: z.string().optional() })
);
export type QuestionOption = z.infer<typeof questionOptionSchema>;

/** One question of a (possibly multi-question) ask — opencode's own built-in "question" tool,
 * verified live against 1.18.31. */
export const questionSchema = def(
	"Question",
	z.object({
		question: z.string(),
		header: z.string().optional(),
		options: z.array(questionOptionSchema),
		multiple: z.boolean().optional(),
		/** opencode's own flag, on unless false: its tool description tells the model a "Type your
		 * own answer" choice is added automatically. */
		custom: z.boolean().optional(),
	})
);
export type Question = z.infer<typeof questionSchema>;

/** One pending question-tool ask, as `question.asked` carries it. */
export const questionRequestSchema = def(
	"QuestionRequest",
	z.object({ id: z.string(), questions: z.array(questionSchema), callId: z.string().optional() })
);

/** What the machine sends of one pending tool ask (§6/§7). */
export const permissionRequestWireSchema = def(
	"PermissionRequest",
	z.object({
		id: z.string(),
		sessionId: z.string(),
		tool: z.string(),
		title: z.string(),
		patterns: z.array(z.string()),
		metadata: z.record(z.string(), z.unknown()),
		callId: z.string().optional(),
		messageId: z.string().optional(),
		always: z.array(z.string()),
		/** The permission class the machine put this ask in (ADR 0107); absent on a machine
		 * older than classes. */
		class: permissionClassSchema.optional(),
		/** Set by the machine alone (never from agent metadata): a bash command provably a plain
		 * read inside the workspace (ADR 0107 amendment). Null on the wire from a gateway is the
		 * same as absent. */
		readOnly: z.boolean().nullish(),
		/** Set by the machine alone: the command only reads, but lists names outside the
		 * workspace. Never set with readOnly, so an older Cerea keeps it an ordinary ask. */
		outsideListing: z.boolean().nullish(),
		/** Set by the machine alone (C73): the call carries the value of this key from this local
		 * file. Names only, never the value. Null from a gateway is the same as absent. */
		secretKey: z.string().nullish(),
		secretFile: z.string().nullish(),
	})
);
export type PermissionRequest = z.infer<typeof permissionRequestWireSchema> & {
	/** Added by Cerea, never sent by a machine: why the reviewer sent this ask to the user (ADR 0107). */
	reviewNote?: string;
	/** Added by Cerea, never sent by a machine: the reviewer is still deciding, so this is not
	 * yet the user's to answer. */
	reviewing?: boolean;
};

/** One waiting tool approval with the session context the Needs-you inbox renders and
 * deep-links it from (`permissions.pending`, PROTOCOL.md §6). `sessionId` owns the ask (a
 * subagent's own id when it asked); `rootId` names its top-level ancestor for display. */
export const pendingPermissionSchema = def(
	"PendingPermission",
	z.object({
		sessionId: z.string(),
		workspaceId: z.string(),
		sessionTitle: z.string(),
		rootId: z.string().optional(),
		request: permissionRequestWireSchema,
	})
);
export type PendingPermission = z.infer<typeof pendingPermissionSchema>;

/** The same, for a waiting question-tool ask. */
export const pendingQuestionSchema = def(
	"PendingQuestion",
	z.object({
		sessionId: z.string(),
		workspaceId: z.string(),
		sessionTitle: z.string(),
		rootId: z.string().optional(),
		request: questionRequestSchema,
	})
);
export type PendingQuestion = z.infer<typeof pendingQuestionSchema>;

export const permissionsPendingResultSchema = def(
	"PermissionsPendingResult",
	z.object({
		permissions: z.array(pendingPermissionSchema),
		questions: z.array(pendingQuestionSchema),
		/** False when not every folder could be listed: an ask missing here is not known to be gone. */
		complete: z.boolean().optional(),
	})
);
export type PermissionsPendingResult = z.infer<typeof permissionsPendingResultSchema>;

/** A follow-up the machine is holding until the running turn ends (§6 capability `queue`);
 * `id` is the `clientMessageId` the prompt was sent with, what `session.dequeue` takes. */
export const queuedPromptSchema = def(
	"QueuedPrompt",
	z.object({ id: z.string(), text: z.string(), files: z.number().optional() })
);
export type QueuedPrompt = z.infer<typeof queuedPromptSchema>;

/** The model provider is refusing or failing and the backend is waiting to try again
 * (PROTOCOL.md §7): `message` is the provider's own text, `next` the epoch milliseconds of
 * the next try when known. */
export const retryInfoSchema = def(
	"RetryInfo",
	z.object({ attempt: z.number(), message: z.string(), next: z.number().optional() })
);
export type RetryInfo = z.infer<typeof retryInfoSchema>;

/** A message with its parts, as a snapshot and a history page shape it. */
export const transcriptEntrySchema = def(
	"TranscriptEntry",
	z.object({ message: messageSchema, parts: z.array(partSchema) })
);

export const transcriptSchema = def(
	"Transcript",
	z.object({
		messages: z.array(transcriptEntrySchema),
		permissions: z.array(permissionRequestWireSchema),
		/** Unanswered question-tool asks; a machine older than this field omits it. */
		questions: z.array(questionRequestSchema).optional(),
		/** Follow-ups the machine holds for the running turn (capability `queue`); absent when none. */
		queued: z.array(queuedPromptSchema).optional(),
		status: sessionStatusSchema,
		/** Why a `retry` status waits (PROTOCOL.md §7); a machine older than this omits it. */
		retry: retryInfoSchema.optional(),
		usage: usageSchema.nullable(),
		todos: z.array(todoSchema),
		/** History paging (§6): when session.sync carried a `limit`, the snapshot holds only the
		 * newest limit messages, and `hasMore` says whether older ones exist behind the page —
		 * `before` naming the page's oldest message, the cursor session.history continues from.
		 * Absent when no limit was asked (an older galopin, or an unlimited sync). */
		hasMore: z.boolean().optional(),
		before: z.string().optional(),
	})
);
export type Transcript = z.infer<typeof transcriptSchema>;

// -- normalized events (§7) --------------------------------------------------

export const normalizedEventSchema = def(
	"NormalizedEvent",
	z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("message"), message: messageSchema }),
		z.object({ kind: z.literal("part"), part: partSchema }),
		z.object({
			kind: z.literal("delta"),
			messageId: z.string(),
			partId: z.string(),
			role: z.string(),
			field: z.literal("text"),
			delta: z.string(),
		}),
		z.object({ kind: z.literal("part.removed"), messageId: z.string(), partId: z.string() }),
		z.object({
			kind: z.literal("status"),
			status: sessionStatusSchema,
			detail: z.string().optional(),
			retry: retryInfoSchema.optional(),
		}),
		z.object({ kind: z.literal("permission.asked"), request: permissionRequestWireSchema }),
		z.object({
			kind: z.literal("permission.replied"),
			requestId: z.string(),
			decision: z.string(),
			by: z.enum(["user", "auto"]),
		}),
		z.object({ kind: z.literal("usage"), usage: usageSchema }),
		z.object({ kind: z.literal("session"), session: sessionSchema }),
		z.object({ kind: z.literal("error"), message: z.string(), code: z.string().optional() }),
		z.object({ kind: z.literal("todo"), todos: z.array(todoSchema) }),
		z.object({ kind: z.literal("question.asked"), request: questionRequestSchema }),
		z.object({
			kind: z.literal("question.resolved"),
			requestId: z.string(),
			answers: z.array(z.array(z.string())).optional(),
			rejected: z.literal(true).optional(),
		}),
		z.object({ kind: z.literal("queue"), queued: z.array(queuedPromptSchema) }),
		/** The session's background command counts changed (both 0: none left). Snapshots do not
		 * carry it. */
		z.object({ kind: z.literal("background"), running: z.number(), persistent: z.number() }),
	])
);
export type NormalizedEvent = z.infer<typeof normalizedEventSchema>;

export const envelopeSchema = def(
	"Envelope",
	z.object({
		sessionId: z.string(),
		epoch: z.string(),
		seq: z.number(),
		/** The top-level ancestor of `sessionId` (itself for a top-level session) — what lets a
		 * root's watchers receive a subagent's envelopes mid-turn. Absent from machines that
		 * predate the field; those fall back to matching `sessionId` (see `machines.ts`). */
		rootSessionId: z.string().nullish(),
		event: normalizedEventSchema,
	})
);
export type Envelope = z.infer<typeof envelopeSchema>;

/** `session.sync`'s answer: the events after `afterSeq`, or a whole snapshot. */
export const syncResultSchema = def(
	"SyncResult",
	z.union([
		z.object({ epoch: z.string(), seq: z.number(), events: z.array(envelopeSchema) }),
		z.object({ epoch: z.string(), seq: z.number(), snapshot: transcriptSchema }),
	])
);
export type SyncResult = z.infer<typeof syncResultSchema>;

/** `session.history`'s answer (§6): the page's messages oldest first — whole messages, so a
 * tool call and its result are never split — whether still older messages exist behind it,
 * and the cursor the next request names (the page's oldest message id; empty when the page
 * is empty). */
export const historyPageSchema = def(
	"HistoryPage",
	z.object({
		messages: z.array(transcriptEntrySchema),
		hasMore: z.boolean(),
		before: z.string().optional(),
	})
);
export type HistoryPage = z.infer<typeof historyPageSchema>;

// -- machine powers: files (§9.3), git, terminal ------------------------------

export const fileEntrySchema = def(
	"FileEntry",
	z.object({
		name: z.string(),
		path: z.string(),
		type: z.enum(["file", "dir", "symlink", "other"]),
		size: z.number(),
		mtime: z.string(),
		revision: z.string().optional(),
		hidden: z.boolean(),
		ignored: z.boolean(),
		redacted: z.boolean(),
		symlink: z
			.object({ target: z.string(), escapes: z.boolean(), dangling: z.boolean() })
			.optional(),
	})
);
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const filesListResultSchema = def(
	"FilesListResult",
	z.object({ path: z.string(), entries: z.array(fileEntrySchema), truncated: z.boolean() })
);
export type FilesListResult = z.infer<typeof filesListResultSchema>;

export const filesReadResultSchema = def(
	"FilesReadResult",
	z.object({
		path: z.string(),
		revision: z.string(),
		size: z.number(),
		offset: z.number(),
		length: z.number(),
		eof: z.boolean(),
		kind: z.enum(["text", "binary", "image"]),
		mime: z.string(),
		encoding: z.enum(["utf-8", "base64", "none"]),
		content: z.string().optional(),
	})
);
export type FilesReadResult = z.infer<typeof filesReadResultSchema>;

const statusEntrySchema = z.object({
	path: z.string(),
	x: z.string(),
	y: z.string(),
	origPath: z.string().optional(),
});

export const filesStatusResultSchema = def(
	"FilesStatusResult",
	z.object({
		isGitRepo: z.boolean(),
		branch: z.string().optional(),
		head: z.string().optional(),
		entries: z.array(statusEntrySchema),
		truncated: z.boolean(),
	})
);
export type FilesStatusResult = z.infer<typeof filesStatusResultSchema>;

/** files.find (§9.3, ADR 0135): workspace-relative paths, best match first. */
export const filesFindResultSchema = def(
	"FilesFindResult",
	z.object({ paths: z.array(z.string()), truncated: z.boolean() })
);
export type FilesFindResult = z.infer<typeof filesFindResultSchema>;

/** One matching line of files.grep: 1-based line and column, `text` at most 512 characters. */
export const grepMatchSchema = def(
	"GrepMatch",
	z.object({ path: z.string(), line: z.number(), column: z.number(), text: z.string() })
);
export type GrepMatch = z.infer<typeof grepMatchSchema>;

export const filesGrepResultSchema = def(
	"FilesGrepResult",
	z.object({
		matches: z.array(grepMatchSchema),
		truncated: z.boolean(),
		engine: z.enum(["git", "walk", "rg"]),
	})
);
export type FilesGrepResult = z.infer<typeof filesGrepResultSchema>;

/** files.watch (§9.3): a 60 s lease, renewed by calling again with the id. */
export const filesWatchResultSchema = def(
	"FilesWatchResult",
	z.object({ watchId: z.string(), ttlSeconds: z.number() })
);
export type FilesWatchResult = z.infer<typeof filesWatchResultSchema>;

/** git.status (§9.3, ADR 0135): files.status's shape for a work tree, denied files left out. */
export const gitStatusResultSchema = def(
	"GitStatusResult",
	z.object({
		branch: z.string(),
		head: z.string().optional(),
		detached: z.boolean(),
		entries: z.array(statusEntrySchema),
		truncated: z.boolean(),
	})
);
export type GitStatusResult = z.infer<typeof gitStatusResultSchema>;

/** git.diff: the two sides of one file as text, for a side-by-side view. */
export const gitDiffResultSchema = def(
	"GitDiffResult",
	z.object({
		path: z.string(),
		base: z.string(),
		current: z.string(),
		staged: z.boolean(),
		binary: z.boolean(),
		newFile: z.boolean(),
		deleted: z.boolean(),
		baseName: z.enum(["index", "HEAD"]),
	})
);
export type GitDiffResult = z.infer<typeof gitDiffResultSchema>;

export const gitBranchResultSchema = def(
	"GitBranchResult",
	z.object({
		current: z.string(),
		detached: z.boolean(),
		branches: z.array(z.object({ name: z.string(), current: z.boolean() })),
	})
);
export type GitBranchResult = z.infer<typeof gitBranchResultSchema>;

export const gitCommitResultSchema = def(
	"GitCommitResult",
	z.object({
		commit: z.string(),
		summary: z.string(),
		/** What the repository's hooks printed, when they printed anything. */
		output: z.string().optional(),
	})
);
export type GitCommitResult = z.infer<typeof gitCommitResultSchema>;

export const terminalSchema = def(
	"Terminal",
	z.object({
		id: z.string(),
		workspaceId: z.string(),
		title: z.string(),
		cwd: z.string(),
		shell: z.string(),
		cols: z.number(),
		rows: z.number(),
		pid: z.number(),
		createdAt: z.string(),
		state: terminalStateSchema,
		exitCode: z.number().optional(),
		signal: z.string().optional(),
		/** Bytes produced so far — the ring's absolute offset space. */
		offset: z.number(),
		viewers: z.number(),
	})
);
export type Terminal = z.infer<typeof terminalSchema>;

export const terminalAttachResultSchema = def(
	"TerminalAttachResult",
	z.object({
		terminal: terminalSchema,
		from: z.number(),
		reset: z.boolean(),
		/** Base64. Present only when `reset`: the tracked modes to replay before the stream
		 * (alternate screen, bracketed paste, cursor, app-cursor). */
		prelude: z.string().optional(),
	})
);
export type TerminalAttachResult = z.infer<typeof terminalAttachResultSchema>;

// -- frames (§5) --------------------------------------------------------------

/** M→C, the first frame on every connection. */
export const helloFrameSchema = def(
	"HelloFrame",
	z.object({
		type: z.literal("hello"),
		protocol: z.number(),
		agent: z.object({
			// A version is a short string; the bound keeps one hello from storing a long value.
			version: z.string().max(64),
			os: z.string(),
			arch: z.string(),
			hostname: z.string(),
			container: z.boolean().optional(),
			/** How galopin is kept running there: "service", "terminal", "mac_app" or "docker". */
			runMode: z.string().max(32).nullish(),
			/** Whether this galopin can upgrade itself when Cerea asks (§6 `machine.upgrade`). */
			upgrade: z.object({ inPlace: z.boolean(), reason: z.string().max(32) }).nullish(),
		}),
		backends: z.array(backendSchema),
		machine: machineSchema.optional(),
		policy: policySchema,
		credential: z.object({ state: credentialStateSchema }),
		/** A one-time pairing code (§4): an agent computer presenting a good one needs no Confirm. A
		 * secret: never logged or stored. */
		pairingCode: z.string().max(128).optional(),
	})
);
export type HelloFrame = Omit<z.infer<typeof helloFrameSchema>, "machine"> & { machine?: Machine };

/** C→M, answering `hello`. */
export const welcomeFrameSchema = def(
	"WelcomeFrame",
	z.object({
		type: z.literal("welcome"),
		deviceId: z.string(),
		status: z.enum(["pending", "paired"]),
		/** What this Cerea answers beyond the ops it sends: `machineCalls` lists the `call` op
		 * families (§5) it serves. Absent on an older Cerea. */
		features: z
			.object({
				/** Absent for a connectors computer, which makes no machine call. */
				machineCalls: z.array(z.string()).optional(),
				/** The browser pipe Cerea speaks (§10.9); only on the browser endpoint. */
				browserPipe: z.number().optional(),
				/** The administrator allows models outside Pystino (ADR 0180). Absent from an
				 * older Cerea, and for a browser extension. */
				ownModels: z.boolean().optional(),
			})
			.optional(),
	})
);
export type WelcomeFrame = z.infer<typeof welcomeFrameSchema>;

/** C→M, sent once the browser confirms a pending machine. */
export const statusFrameSchema = def(
	"StatusFrame",
	z.object({ type: z.literal("status"), status: z.literal("paired") })
);
export type StatusFrame = z.infer<typeof statusFrameSchema>;

/** C→M, one outstanding operation. `args` is the op's request schema (`machineOps.ts`). */
export const reqFrameSchema = def(
	"ReqFrame",
	z.object({ type: z.literal("req"), id: z.string(), op: z.enum(OP_NAMES), args: z.unknown() })
);
export type ReqFrame = Omit<z.infer<typeof reqFrameSchema>, "args"> & { args: unknown };

/** M→C, answering a `req` by id. `result` is the op's result schema (`machineOps.ts`). */
export const resFrameSchema = def(
	"ResFrame",
	z.union([
		z.object({ type: z.literal("res"), id: z.string(), ok: z.literal(true), result: z.unknown() }),
		z.object({
			type: z.literal("res"),
			id: z.string(),
			ok: z.literal(false),
			error: z.object({
				code: errorCodeSchema,
				message: z.string(),
				/** The error's optional `details` (§5): `files.write`'s `conflict` carries
				 * `{revision}`, what is on disk now. */
				details: z.record(z.string(), z.unknown()).optional(),
			}),
		}),
	])
);
export type ResFrame = z.infer<typeof resFrameSchema>;

/** M→C, pushed for every session of the machine. */
export const eventFrameSchema = def(
	"EventFrame",
	z.object({
		type: z.literal("event"),
		sessionId: z.string(),
		epoch: z.string(),
		seq: z.number(),
		/** The top-level ancestor of `sessionId` (itself for a top-level session). Optional for
		 * forward compatibility: older machines omit it and Cerea falls back to `sessionId`. */
		rootSessionId: z.string().nullish(),
		event: normalizedEventSchema,
	})
);
export type EventFrame = z.infer<typeof eventFrameSchema>;

/** The calling session's facts as galopin knows them (its root's selector). */
export const callCallerSchema = def(
	"CallCaller",
	z.object({
		workspaceId: z.string().max(256),
		permissionMode: permissionModeSchema,
		coordination: z.array(z.enum(COORDINATION_KEYS)).max(COORDINATION_KEYS.length),
	})
);
export type CallCaller = z.infer<typeof callCallerSchema>;

/** M→C, a request the machine makes of Cerea on behalf of one of its sessions (§5): Cerea
 * acts as the device's owner and answers `callres`. */
export const callFrameSchema = def(
	"CallFrame",
	z.object({
		type: z.literal("call"),
		id: z.string().min(1).max(128),
		op: z.string().min(1).max(64),
		sessionId: z.string().min(1).max(256),
		rootSessionId: z.string().min(1).max(256),
		caller: callCallerSchema,
		args: z.record(z.string(), z.unknown()),
	})
);
export type CallFrame = z.infer<typeof callFrameSchema>;

/** `tools.token`'s `args` (§5): the session the token is for, the calling one. */
export const toolsTokenArgsSchema = def(
	"ToolsTokenArgs",
	z.object({ sessionId: z.string().min(1).max(256) })
);

/** `tools.token`'s `result`: the bearer for `POST /api/v2/runs/<runId>/mcp` and how long it lasts. */
export const toolsTokenResultSchema = def(
	"ToolsTokenResult",
	z.object({
		token: z.string().min(1),
		runId: z.string().min(1),
		expiresInSeconds: z.number().int().positive(),
	})
);
export type ToolsTokenResult = z.infer<typeof toolsTokenResultSchema>;

/** C→M, answering a `call` by id. */
export const callResFrameSchema = def(
	"CallResFrame",
	z.union([
		z.object({
			type: z.literal("callres"),
			id: z.string(),
			ok: z.literal(true),
			result: z.unknown(),
		}),
		z.object({
			type: z.literal("callres"),
			id: z.string(),
			ok: z.literal(false),
			error: z.object({ code: callErrorCodeSchema, message: z.string() }),
		}),
	])
);
export type CallResFrame = z.infer<typeof callResFrameSchema>;

/** M→C, the gateway/enrollment credential's health. */
export const credentialFrameSchema = def(
	"CredentialFrame",
	z.object({
		type: z.literal("credential"),
		state: credentialStateSchema,
		detail: z.string().optional(),
	})
);
export type CredentialFrame = z.infer<typeof credentialFrameSchema>;

/** M→C, token renewal. */
export const authFrameSchema = def(
	"AuthFrame",
	z.object({ type: z.literal("auth"), token: z.string() })
);
export type AuthFrame = z.infer<typeof authFrameSchema>;

// -- the browser extension's frames (§10.9, ADR 0149) -------------------------

/** The close reason (code 4000) for a first frame this Cerea does not understand: the extension and
 * Cerea are of different versions. Any other 4000 before `connected` is retried. */
export const BROWSER_UNSUPPORTED_CONNECT = "unsupported connect frame";

/** M→C, the first frame on the browser endpoint: a browser `WebSocket` cannot set headers. */
export const connectFrameSchema = def(
	"ConnectFrame",
	z.object({
		type: z.literal("connect"),
		token: z.string().min(1).max(16384),
		machineId: z.string().uuid(),
		machineName: z.string().max(200),
	})
);
export type ConnectFrame = z.infer<typeof connectFrameSchema>;

/** C→M, the `connect` was accepted; the machine sends `hello`. */
export const connectedFrameSchema = def(
	"ConnectedFrame",
	z.object({ type: z.literal("connected") })
);
export type ConnectedFrame = z.infer<typeof connectedFrameSchema>;

export const BROWSER_CLOSED_REASONS = [
	"idle",
	"exited",
	"replaced",
	"unsupported",
	"error",
] as const;
export type BrowserClosedReason = (typeof BROWSER_CLOSED_REASONS)[number];

/**
 * The pipe, both directions; `sessionId` names one Playwright MCP process. Cerea sends `open`,
 * `message` or `closed`; the extension `ready`, `message` or `closed`. `closed.reason` is read as
 * a string, so a newer peer's extra reason never drops the frame.
 */
export const browserFrameSchema = def(
	"BrowserFrame",
	z.object({
		type: z.literal("browser"),
		sessionId: z.string().min(1).max(128),
		open: z.object({ protocolVersion: z.number() }).optional(),
		ready: z.boolean().optional(),
		/** One JSON message of Playwright's extension protocol, as a string. */
		message: z.string().optional(),
		closed: z.object({ reason: z.string(), detail: z.string().nullish() }).nullish(),
	})
);
export type BrowserFrame = z.infer<typeof browserFrameSchema>;

/** M→C every 20 s and its answer: WebSocket pings do not keep a service worker awake. */
export const pingFrameSchema = def("PingFrame", z.object({ type: z.literal("ping") }));
export type PingFrame = z.infer<typeof pingFrameSchema>;
export const pongFrameSchema = def("PongFrame", z.object({ type: z.literal("pong") }));
export type PongFrame = z.infer<typeof pongFrameSchema>;

/** A machine-level, lossy notice (§7.1/§9.5): no epoch or seq, no replay. */
const filesChangedNoticeSchema = z.object({
	kind: z.literal("files.changed"),
	paths: z.array(z.string()),
	overflow: z.boolean().optional(),
});
const terminalExitNoticeSchema = z.object({
	kind: z.literal("terminal.exit"),
	exitCode: z.number().optional(),
	signal: z.string().optional(),
});
const terminalTitleNoticeSchema = z.object({
	kind: z.literal("terminal.title"),
	title: z.string(),
});
const noticeSchema = def(
	"Notice",
	z.union([
		filesChangedNoticeSchema,
		terminalExitNoticeSchema,
		terminalTitleNoticeSchema,
		z.object({ kind: z.literal("terminal.state"), terminal: terminalSchema }),
	])
);
export type Notice = z.infer<typeof noticeSchema>;

/** M→C, machine-level and lossy (§9.5): `scope.workspaceId` for `files.*`, `scope.terminalId`
 * for `terminal.*`. */
export const noticeFrameSchema = def(
	"NoticeFrame",
	z.object({
		type: z.literal("notice"),
		scope: z.object({ workspaceId: z.string().optional(), terminalId: z.string().optional() }),
		event: noticeSchema,
	})
);
export type NoticeFrame = z.infer<typeof noticeFrameSchema>;

// The frames above describe what the machine sends. Two are read more loosely than they are
// written, so one malformed part does not drop the whole frame: an event body is passed on
// as it came (the timeline folds what it knows), and a `terminal.state` notice's terminal is
// any object (§9.5: a receiver that gets a malformed one re-queries `terminal.list`).
const eventFrameRuntimeSchema = eventFrameSchema.extend({ event: z.any() });
const noticeFrameRuntimeSchema = noticeFrameSchema.extend({
	event: z.union([
		filesChangedNoticeSchema,
		terminalExitNoticeSchema,
		terminalTitleNoticeSchema,
		z.object({ kind: z.literal("terminal.state"), terminal: z.record(z.string(), z.unknown()) }),
	]),
});

// -- zod parsing for frames arriving from the machine ------------------------
//
// The machine is authenticated (§3) but its frames are still untrusted input
// off a socket; a malformed frame is dropped or closes the connection with
// 4000, never a thrown 500 deep in a handler.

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
			return eventFrameRuntimeSchema.safeParse(raw).success ? (raw as unknown as EventFrame) : null;
		case "credential":
			return credentialFrameSchema.safeParse(raw).success
				? (raw as unknown as CredentialFrame)
				: null;
		case "auth":
			return authFrameSchema.safeParse(raw).success ? (raw as unknown as AuthFrame) : null;
		case "notice":
			return noticeFrameRuntimeSchema.safeParse(raw).success
				? (raw as unknown as NoticeFrame)
				: null;
		case "call": {
			const parsed = callFrameSchema.safeParse(raw);
			return parsed.success ? parsed.data : null;
		}
		case "connect":
			return connectFrameSchema.safeParse(raw).success ? (raw as unknown as ConnectFrame) : null;
		case "browser":
			return browserFrameSchema.safeParse(raw).success ? (raw as unknown as BrowserFrame) : null;
		case "ping":
			return pingFrameSchema.safeParse(raw).success ? (raw as unknown as PingFrame) : null;
		case "mcp": {
			const parsed = mcpFrameSchema.safeParse(raw);
			if (!parsed.success) return null;
			return raw as unknown as McpFrame;
		}
		default:
			return null;
	}
}

// -- machine powers: files (§9.3) --------------------------------------------

// -- machine powers: terminal (§9.2, §9.3) ------------------------------------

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

// -- agents.list / agents.setDefault (§6) -------------------------------------

/** The agents galopin can run, by the name it files them under. */
export const AGENT_ENGINE_NAMES = ["opencode", "vibe", "goose", "claude"] as const;
export type AgentEngineName = (typeof AGENT_ENGINE_NAMES)[number];

/** One agent galopin found on the computer, running or not. */
export const machineAgentSchema = z.object({
	engine: z.string(),
	name: z.string(),
	/** The backend id in `hello`, when it runs. */
	backend: z.string().nullish(),
	version: z.string().nullish(),
	default: z.boolean(),
	/** `ready`, `starting` or `failed`; a state this build does not know reads as failed. */
	state: z.string(),
	/** One plain sentence for the user. */
	detail: z.string().nullish(),
	/** Whether the delegation skill is in place for it. */
	skill: z.boolean(),
	/** Whose settings it runs with (ADR 0180): `cerea` or `own`. Absent from an older galopin,
	 * as are the two below. */
	setup: z.string().nullish(),
	/** Own models are effective on the computer and the agent can run on the user's setup. */
	canChangeSetup: z.boolean().nullish(),
	/** Cerea's tools in the agent's own settings: `installed`, `missing`, `conflict` (an entry of
	 * that name that is not ours); null where they cannot be offered. */
	tools: z.string().nullish(),
});
export const agentsListResultSchema = z.object({ agents: z.array(machineAgentSchema).nullish() });

export interface MachineAgent {
	engine: string;
	name: string;
	backend?: string;
	version?: string;
	default: boolean;
	state: "ready" | "starting" | "failed";
	detail?: string;
	skill: boolean;
	setup?: "cerea" | "own";
	canChangeSetup?: boolean;
	tools?: "installed" | "missing" | "conflict";
}

export function parseMachineAgents(raw: unknown): MachineAgent[] {
	const parsed = agentsListResultSchema.safeParse(raw);
	if (!parsed.success) return [];
	return (parsed.data.agents ?? []).map(
		({ backend, version, detail, state, setup, canChangeSetup, tools, ...a }) => ({
			...a,
			...(setup === "cerea" || setup === "own" ? { setup } : {}),
			...(canChangeSetup ? { canChangeSetup } : {}),
			...(tools === "installed" || tools === "missing" || tools === "conflict" ? { tools } : {}),
			state: state === "ready" || state === "starting" ? state : "failed",
			...(backend ? { backend } : {}),
			...(version ? { version } : {}),
			...(detail ? { detail } : {}),
		})
	);
}

// -- profiles.list / profiles.set (§6 "Delegate profiles") --------------------

/** A machine's delegate profiles: a name, a model and, on a galopin with several agents, the
 * agent that runs it (absent: the computer's default); at most one default. */
export interface DelegateProfile {
	name: string;
	model: string;
	engine?: string;
}

export interface DelegateProfiles {
	default: string | null;
	profiles: DelegateProfile[];
}

export const delegateProfilesSchema = z.object({
	// Optional fields arrive as null from some peers: every one is `.nullish()`.
	default: z.string().nullish(),
	profiles: z
		.record(z.string(), z.object({ model: z.string().nullish(), engine: z.string().nullish() }))
		.nullish(),
});

/** Parse a `profiles.list` / `profiles.set` answer: profiles sorted by name,
 * an entry with no model dropped (the machine never stores one), a default
 * that names nothing dropped. Anything that is not an object reads as empty. */
export function parseDelegateProfiles(raw: unknown): DelegateProfiles {
	const parsed = delegateProfilesSchema.safeParse(raw);
	if (!parsed.success) return { default: null, profiles: [] };
	const profiles = Object.entries(parsed.data.profiles ?? {})
		.filter(([, p]) => typeof p.model === "string" && p.model !== "")
		.map(([name, p]) => ({
			name,
			model: p.model as string,
			...(p.engine ? { engine: p.engine } : {}),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
	const def = parsed.data.default ?? null;
	return { default: def !== null && profiles.some((p) => p.name === def) ? def : null, profiles };
}

/** The wire body of `profiles.set` for an edited list. */
export function delegateProfilesBody(set: DelegateProfiles): {
	default: string | null;
	profiles: Record<string, { model: string; engine?: string }>;
} {
	return {
		default: set.default,
		profiles: Object.fromEntries(
			set.profiles.map((p) => [
				p.name,
				{ model: p.model, ...(p.engine ? { engine: p.engine } : {}) },
			])
		),
	};
}
