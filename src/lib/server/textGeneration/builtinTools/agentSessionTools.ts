import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import {
	AGENT_DEVICE_FILTER,
	CONNECTORS_ONLY_REFUSAL,
	isConnectorsDevice,
} from "#lib/server/code/deviceMode.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { codeAgentsAccessFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { adoptStartedSessions } from "#lib/server/code/ownedSessions.ts";
import { withoutQueued } from "#lib/server/code/sessionRemovals.ts";
import { deleteCodeSession, isDeleteUnconfirmed } from "#lib/server/code/deleteSession.ts";
import {
	isListingIncomplete,
	isSessionAlreadyGone,
	isUntracked,
	lookUpSession,
} from "#lib/server/code/sessionRemoval.ts";
import { logger } from "#lib/server/logger.ts";
import { createdAt } from "#lib/server/code/startingChat.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { PROMPT_MAY_HAVE_RUN, promptRows } from "#lib/server/code/promptAudit.ts";
import { allowsModel, isGatewayModel } from "#lib/server/code/modelPolicy.ts";
import { ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import { findOfferedModel, findProfileModel } from "#lib/utils/activeModel.ts";
import { stopPassTiming } from "#lib/server/code/stopAgentWork.ts";
import { refusePermission } from "#lib/server/code/relay/tickets.ts";
import {
	AgentStepError,
	busyReason,
	checkOwnedTarget,
	ownedDevice,
	sendPrompt,
	sessionState,
	startAgentSession,
	workspaceNameOn,
} from "#lib/server/code/agentSessions.ts";
import { hasBackgroundWork } from "#lib/utils/sessionWork.ts";
import { userSignInFresh } from "#lib/server/code/stepUp.ts";
import { isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { forgetSession, oweEnd, rememberChat, wakesAvailable } from "#lib/server/code/chatWake.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { hasGrant } from "#lib/server/schedules/grants.ts";
import { MessageUpdateType, type MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";
import {
	OpError,
	parseDelegateProfiles,
	type DelegateProfile,
	type Part,
	type PermissionStep,
	type Session,
} from "#lib/types/machineProtocol.ts";
import { autoClassesFor, sessionStartDefaultsFor } from "#lib/server/agentReview.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { backendForEngine, engineOf } from "#lib/utils/computerAgents.ts";
import { engineLabel } from "#lib/utils/engineLabel.ts";
import {
	AGENT_DELETE_DESCRIPTION,
	AGENT_SESSIONS_DESCRIPTION,
	AGENT_START_PREPROMPT,
	AGENT_TARGET_LINE,
} from "./agentSessionPrompt";
import type { BuiltinTool, BuiltinToolResult } from "./types";
import { safeSlice } from "#lib/utils/cutText.ts";

/**
 * The chat drives coding-agent sessions on the caller's own machines (ADR 0106): list them,
 * start one, send a prompt to one, read one, stop one, delete one. They go over the same `MachineLink` ops the /code
 * panel and scheduled agent runs use; the session-starting code is shared with the latter
 * (`code/agentSessions.ts`).
 *
 * - Not waiting: `agent_start` and `agent_send` return as soon as the prompt is accepted; the
 *   result is read later with `agent_read`. When the session finishes or fails, this chat is
 *   picked up automatically (`code/chatWake.ts`): both tools remember the chat, and the first
 *   `agent_start` of a chat without the user's background sign-in says so on its card, once.
 * - A machine is named by its id or its name (`namedDevice`); the approval gate settles which one
 *   before it asks (`pinAgentTarget`).
 * - Only the caller's own machines: every id is resolved against the caller's devices, and any
 *   other id is refused as if it did not exist.
 * - `agent_stop` reaches only sessions this conversation started or prompted, decided from what
 *   the server stored (the conversation's cards and the audit rows), so it needs no approval.
 * - `agent_delete` removes for good a session this conversation started (not one it only
 *   prompted), decided the same way, without approval (owner decision). Running work is stopped
 *   first with `agent_stop`'s code; it says deleted only when the computer confirmed. It refuses
 *   in a turn the user did not send (a scheduled run, a woken chat).
 * - `agent_start` and `agent_send` act, so they go through the approval policy (ADR 0075, gated
 *   in `toolInvocation.ts` and re-run on the click in `mcp/resumeElicitation.ts`); a scheduled
 *   run on Ask refuses them. Both entry points call `runAgentSessionTool`.
 * - `agent_read` returns text the agent wrote from repository content: untrusted
 *   (`textGeneration/untrusted.ts`).
 */
export const AGENT_SESSIONS_TOOL_NAME = "agent_sessions";
export const AGENT_START_TOOL_NAME = "agent_start";
export const AGENT_SEND_TOOL_NAME = "agent_send";
export const AGENT_READ_TOOL_NAME = "agent_read";
export const AGENT_STOP_TOOL_NAME = "agent_stop";
export const AGENT_DELETE_TOOL_NAME = "agent_delete";
export type AgentSessionToolName =
	| typeof AGENT_SESSIONS_TOOL_NAME
	| typeof AGENT_START_TOOL_NAME
	| typeof AGENT_SEND_TOOL_NAME
	| typeof AGENT_READ_TOOL_NAME
	| typeof AGENT_STOP_TOOL_NAME
	| typeof AGENT_DELETE_TOOL_NAME;

/** The tools that act on a machine: the ones the approval policy gates. */
export const AGENT_ACTING_TOOLS: ReadonlySet<string> = new Set([
	AGENT_START_TOOL_NAME,
	AGENT_SEND_TOOL_NAME,
]);
export const AGENT_SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([
	AGENT_SESSIONS_TOOL_NAME,
	AGENT_START_TOOL_NAME,
	AGENT_SEND_TOOL_NAME,
	AGENT_READ_TOOL_NAME,
	AGENT_STOP_TOOL_NAME,
	AGENT_DELETE_TOOL_NAME,
]);

/** The bounds: what a prompt may carry, what a read returns, how much a list shows. */
export const MAX_AGENT_PROMPT_LENGTH = 20_000;
export const MAX_LAST_ANSWER_CHARS = 6_000;
export const MAX_TRANSCRIPT_CHARS = 30_000;
const TRANSCRIPT_MESSAGES = 200;
const MAX_LISTED_SESSIONS = 20;
const MAX_LISTED_MACHINES = 10;
const MAX_TITLE = 120;
const MAX_LISTED_MODELS = 20;
/** How many of a session's subagents a stop looks at; past it their state is not known. */
const MAX_STOP_SUBAGENTS = 30;
/** How long `agent_stop` may take in all. Mutable so a spec can keep it short. */
export const stopToolTiming = { deadlineMs: 30_000 };

export const NOT_THIS_CHATS_SESSION =
	"This conversation did not start or prompt that session, so it cannot stop it from here. " +
	"Tell the user to stop it under Computers; do not retry.";

export const NOT_STARTED_BY_THIS_CHAT =
	"This conversation did not start that session, so it cannot delete it (having prompted it is not enough). " +
	"Nothing was changed. Tell the user they can delete it under Computers; do not retry.";

export const PROMPTED_BY_ANOTHER_CHAT =
	"Another of the user's conversations has prompted that session since this one started it, so it was NOT deleted " +
	"and nothing was changed. Tell the user they can delete it under Computers; do not retry.";

export const PROMPTED_AFTER_STOP =
	"Another of the user's conversations has prompted that session since this one started it. The session was " +
	"stopped but NOT deleted. Tell the user they can delete it under Computers; do not retry.";

export const SIGN_IN_REFUSAL =
	"The user's sign-in is older than 7 days, so machines cannot be driven from the chat until they sign in again " +
	"(Computers offers it). Tell them to sign in again and ask once more; do not retry.";

const idString = z.string().trim().min(1).max(256);
const promptString = z.string().trim().min(1).max(MAX_AGENT_PROMPT_LENGTH);

const startSchema = z.object({
	prompt: promptString,
	deviceId: idString.optional(),
	workspaceId: idString.optional(),
	title: z.string().trim().min(1).max(MAX_TITLE).optional(),
	agent: idString.optional(),
	modeId: idString.optional(),
	modelId: idString.optional(),
});
const sendSchema = z.object({ deviceId: idString, sessionId: idString, prompt: promptString });
const readSchema = z.object({
	deviceId: idString,
	sessionId: idString,
	full: z.boolean().optional(),
});
const targetSchema = z.object({ deviceId: idString, sessionId: idString });

/** Who a call acts for. `sessionId` is the Cerea sign-in session the freshness rule reads. */
export interface AgentToolContext {
	userId: ObjectId | undefined;
	conversationId?: ObjectId;
	/** The assistant message this turn writes into: the leaf of the branch the reviewer reads (ADR 0156). */
	messageId?: string;
	sessionId?: string;
	/**
	 * Re-checks, at call time, that the gateway still grants this person coding agents. Absent
	 * only where there is no gateway to ask. "unconfirmed" (the gateway cannot be reached and no
	 * recent valid answer exists) is a refusal to act, with its own message.
	 */
	access?: () => Promise<AgentAccess>;
	/** The turn's: a stop gives up waiting when it fires. */
	signal?: AbortSignal;
	/** Nobody sent this turn (a scheduled run, a woken chat): `agent_delete` refuses. */
	unattended?: boolean;
}

export type AgentAccess = "granted" | "refused" | "unconfirmed";

export const AGENTS_UNREACHABLE_MESSAGE =
	"Coding agents can't be reached right now: this deployment could not check your access (its gateway is not answering). " +
	"Try again in a few minutes; nothing was sent to the computer.";
export const AGENTS_REFUSED_MESSAGE = "Coding agents are not available to this account right now.";

type ToolOutcome = { text: string; extraUpdates?: MessageAgentSessionUpdate[] } | { error: string };

const clip = (text: string, max: number) =>
	text.length > max ? `${safeSlice(text, 0, max)}…` : text;

/**
 * The caller's device for what the model wrote: its id, or its name. An id is never corrected and a
 * name never guessed: these tools act on a computer. Several computers can share a name, and then
 * only an id will do. A refusal lists the valid ones; a device that is not theirs reads as unknown.
 */
async function namedDevice(
	userId: ObjectId,
	named: string
): Promise<{ device: CodeDevice } | { error: string }> {
	const byId = await ownedDevice(userId, named);
	const unusable = !byId
		? undefined
		: byId.status !== "paired"
			? "That machine is not paired."
			: isConnectorsDevice(byId)
				? CONNECTORS_ONLY_REFUSAL
				: undefined;
	if (byId && !unusable) return { device: byId };
	const devices = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), status: "paired", ...AGENT_DEVICE_FILTER })
		.sort({ name: 1 })
		.toArray();
	const fold = (name: string) => name.trim().toLowerCase();
	const exact = devices.filter((d) => d.name.trim() === named);
	// An id that is one of theirs is never read as a name.
	const matches = unusable
		? []
		: exact.length
			? exact
			: devices.filter((d) => fold(d.name) === fold(named));
	if (matches.length === 1) return { device: matches[0] };
	const listed = (matches.length ? matches : devices).map(
		(d) =>
			`${JSON.stringify(clip(d.name, MAX_TITLE))} (deviceId ${d._id.toString()}, ` +
			`${isMachineOnline(d._id.toString()) ? "online" : "offline"})`
	);
	const more = listed.length - MAX_LISTED_MACHINES;
	const list = listed.slice(0, MAX_LISTED_MACHINES).join("; ") + (more > 0 ? `; ${more} more` : "");
	return {
		error: matches.length
			? `Nothing was done: ${matches.length} of the user's computers have that name: ${list}. ` +
				"Call again with the deviceId of the one the user means; ask them when you cannot tell."
			: `${unusable ?? "No such machine: that is neither the id nor the name of one."} Nothing was done. ` +
				(list
					? `The user's machines: ${list}. Call again with the name or the exact deviceId of the one you mean.`
					: "The user has no machine that runs coding agents."),
	};
}

/** The caller's device for an id or name from the model, checked to take this call. */
async function deviceFor(
	userId: ObjectId,
	named: string,
	modelId?: string,
	workspaceId?: string,
	backend?: string
): Promise<{ device: CodeDevice; deviceId: string } | { error: string }> {
	const found = await namedDevice(userId, named);
	if ("error" in found) return found;
	const deviceId = found.device._id.toString();
	const checked = await checkOwnedTarget(userId, { deviceId, modelId, workspaceId, backend });
	return checked.ok ? { device: checked.device, deviceId } : { error: checked.error };
}

const offline = (device: CodeDevice) =>
	`${device.name} is offline. Tell the user to bring the machine online; nothing was sent.`;

function opMessage(err: unknown, what: string): string {
	if (err instanceof OpError) {
		return err.code === "unavailable" && err.details?.linkLost === true
			? `The computer went offline while ${what}.`
			: `${what}: ${err.message}`;
	}
	return `${what}: ${err instanceof Error ? err.message : String(err)}`;
}

function card(
	action: "started" | "prompted",
	device: CodeDevice,
	session: Session,
	workspace: string,
	wake?: "needs-access"
): MessageAgentSessionUpdate {
	return {
		...(wake ? { wake } : {}),
		type: MessageUpdateType.AgentSession,
		action,
		deviceId: device._id.toString(),
		workspaceId: session.workspaceId,
		sessionId: session.id,
		title: session.title,
		labels: { device: device.name, workspace },
	};
}

async function workspaceLabel(link: MachineLink, workspaceId: string): Promise<string> {
	try {
		return (await workspaceNameOn(link, workspaceId)) ?? workspaceId;
	} catch {
		return workspaceId;
	}
}

// -- picking the chat up again --------------------------------------------------------------------

/** Note the chat for the session: where wakes are available its end wakes the chat
 * (`onAgentSessionEnded` decides), and the sidebar files the session under the chat that `started`
 * it. Never fails the call. */
async function remember(
	userId: ObjectId,
	ctx: AgentToolContext,
	device: CodeDevice,
	session: Session,
	workspace: string,
	started: boolean
): Promise<void> {
	if (!ctx.conversationId || !codeAgentsEnabled()) return;
	await rememberChat(userId, {
		deviceId: device._id.toString(),
		sessionId: session.id,
		conversationId: ctx.conversationId,
		started,
		workspaceId: session.workspaceId,
		title: clip(session.title, MAX_TITLE),
		machine: device.name,
		workspace,
		...(ctx.sessionId && isAppSessionId(ctx.sessionId) ? { appSession: ctx.sessionId } : {}),
	});
}

/**
 * Whether this start should ask for the background sign-in the wake needs: the user has none the
 * background can use, and this chat has not asked yet. Asked once per chat, on the first start.
 */
async function needsWakeAccess(userId: ObjectId, ctx: AgentToolContext): Promise<boolean> {
	if (!ctx.conversationId || !wakesAvailable() || !isGatewayPreset()) return false;
	try {
		if (await hasGrant(userId)) return false;
		const asked = await collections.conversations.countDocuments(
			{
				_id: ctx.conversationId,
				messages: {
					$elemMatch: { updates: { $elemMatch: { type: "agentSession", wake: "needs-access" } } },
				},
			},
			{ limit: 1 }
		);
		return asked === 0;
	} catch {
		return false;
	}
}

// -- agent_sessions ----------------------------------------------------------------------------

/** A session's background commands, when it has any: waited for, and left running. */
function commandCounts(session: Session) {
	const { running = 0, persistent = 0 } = session.background ?? {};
	return running + persistent > 0
		? { backgroundCommands: { running, leftRunning: persistent } }
		: {};
}

/** What "working" means on a session with no turn of its own running. */
function workingNote(session: Session): string {
	if (session.status === "busy" || session.status === "retry") {
		return "Still working: the last answer may be from an earlier turn.";
	}
	const commands = session.background?.running ?? 0;
	const subagents = session.childSummary?.running ?? 0;
	const what = [
		...(subagents ? [`${subagents} subagent(s)`] : []),
		...(commands ? [`${commands} background command(s)`] : []),
	].join(" and ");
	return `Still working: no turn of its own is running, but ${what} still are. The last answer may change when they are done.`;
}

async function listSessions(userId: ObjectId): Promise<ToolOutcome> {
	const devices = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), status: "paired", ...AGENT_DEVICE_FILTER })
		.sort({ name: 1 })
		.limit(MAX_LISTED_MACHINES)
		.toArray();
	const machines = await Promise.all(
		devices.map(async (device) => {
			const id = device._id.toString();
			if (!isMachineOnline(id)) return { id, name: device.name, state: "offline" as const };
			const link = new MachineLink(id);
			try {
				const [{ workspaces }, { sessions, complete, fromMemory }] = await Promise.all([
					link.workspaceList(),
					link.sessionList(),
				]);
				const shown = await withoutQueued(id, sessions);
				const agents = device.backends ?? [];
				return {
					id,
					name: device.name,
					state: "online" as const,
					...(agents.length > 1
						? { agents: agents.map((b, i) => ({ name: agentName(b.id), default: i === 0 })) }
						: {}),
					workspaces: workspaces.map((w) => ({ id: w.id, name: w.name })),
					...(complete === false || fromMemory
						? {
								note: "Some sessions could not be listed: one missing here is not known to be gone.",
							}
						: {}),
					sessions: shown
						.filter((s) => !s.parentId)
						.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
						.slice(0, MAX_LISTED_SESSIONS)
						.map((s) => ({
							id: s.id,
							title: clip(s.title, MAX_TITLE),
							workspaceId: s.workspaceId,
							state: sessionState(s),
							...commandCounts(s),
							updatedAt: s.updatedAt,
						})),
				};
			} catch (err) {
				return {
					id,
					name: device.name,
					state: "online" as const,
					error: opMessage(err, "listing sessions"),
				};
			}
		})
	);
	return { text: JSON.stringify({ machines }) };
}

// -- agent_start -------------------------------------------------------------------------------

/** What the model is told when it names no target and none follows from the user's machines. */
export const NO_TARGET_ERROR =
	"Say which machine and workspace: call agent_sessions to see them and pick one that fits the " +
	"conversation, or ask the user which to use.";

/**
 * The target when the model named none: the user's only online machine with its only workspace.
 * Anything else (none, several, an offline machine's workspaces unknown) is not a guess.
 */
async function singleTarget(
	userId: ObjectId
): Promise<{ deviceId: string; workspaceId: string; name: string } | null> {
	const devices = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), status: "paired", ...AGENT_DEVICE_FILTER })
		.limit(MAX_LISTED_MACHINES)
		.toArray();
	const online = devices.filter((d) => isMachineOnline(d._id.toString()));
	if (online.length !== 1) return null;
	const deviceId = online[0]._id.toString();
	try {
		const { workspaces } = await new MachineLink(deviceId).workspaceList();
		return workspaces.length === 1
			? { deviceId, workspaceId: workspaces[0].id, name: online[0].name }
			: null;
	} catch {
		return null;
	}
}

/**
 * The mode a new session runs in. The step names it (PROTOCOL.md "The selector"): Plan is `plan`,
 * every other step `build`. An agent of the user's own is taken by its id only on opencode, and
 * only one the computer offers; on the other engines a mode is the engine's own setting.
 */
async function sessionMode(
	link: MachineLink,
	/** The session's coding agent. */
	agent: string | undefined,
	/** Set only where the computer has more than one. */
	backend: string | undefined,
	workspaceId: string,
	requested: string | undefined,
	step: PermissionStep
): Promise<{ modeId: string } | { error: string }> {
	const byStep = step === "deny" ? "plan" : "build";
	const id = requested?.trim();
	if (!id || ["plan", "build"].includes(id.toLowerCase())) return { modeId: byStep };
	if (agent !== "opencode") {
		return {
			error:
				"No session was started: on this computer the user's settings decide how a session begins. Call agent_start again without modeId, and tell the user that the mode they named was not used.",
		};
	}
	let modes: { id: string }[];
	try {
		({ modes } = await link.backendModes({ ...(backend ? { backend } : {}), workspaceId }));
	} catch (err) {
		return { error: `${opMessage(err, "listing the computer's agents")} No session was started.` };
	}
	const own = modes.filter((m) => !["plan", "build"].includes(m.id));
	const near = own.filter((m) => m.id.toLowerCase() === id.toLowerCase());
	const match = own.find((m) => m.id === id) ?? (near.length === 1 ? near[0] : undefined);
	if (!match) {
		const offered = own.slice(0, 20).map((m) => `"${clip(m.id, 80)}"`);
		return {
			error: `No session was started: this computer does not offer an agent "${clip(id, 80)}" for a session. ${offered.length ? `It offers: ${offered.join(", ")}. ` : ""}Ask the user which agent to use, or whether to start without one.`,
		};
	}
	return { modeId: match.id };
}

/**
 * The computer's default delegate profile, or null without one. A galopin that has no profiles, or
 * predates them, has no default; any other failure is thrown, as a default nobody could read.
 */
async function defaultProfile(
	link: MachineLink,
	device: CodeDevice
): Promise<DelegateProfile | null> {
	if (device.machine?.capabilities?.delegateProfiles !== true) return null;
	try {
		const set = parseDelegateProfiles(await link.profilesList());
		return set.profiles.find((p) => p.name === set.default) ?? null;
	} catch (err) {
		if (err instanceof OpError && err.code === "unsupported") return null;
		throw err;
	}
}

const agentName = (id: string) => engineLabel(id) ?? id;

/** Where the computer's profiles are on the Computers page: a galopin that lists its agents has a
 * block for them, an older one a menu entry. */
const profilesPlace = (device: CodeDevice) =>
	device.machine?.capabilities?.agents
		? 'in the computer\'s "Agents and profiles"'
		: "in the computer's menu, Profiles";

/**
 * The coding agent for a new session: the one named, else the default profile's, else the computer's
 * default. `profile` is what the profile's model may be taken from: none for another agent's.
 */
function pickAgent(
	device: CodeDevice,
	named: string | undefined,
	profile: DelegateProfile | null
):
	| {
			backend: NonNullable<CodeDevice["backends"]>[number] | undefined;
			profile: DelegateProfile | null;
	  }
	| { error: string } {
	const backends = device.backends ?? [];
	const profileAgent = profile ? backendForEngine(device, profile.engine) : undefined;
	if (named) {
		const wanted = named.toLowerCase();
		const backend = backends.find((b) =>
			[b.id, engineOf(b), agentName(b.id)].some((name) => name?.toLowerCase() === wanted)
		);
		if (!backend) {
			const offered = backends.map((b) => `"${agentName(b.id)}"`).join(", ");
			return {
				error: `No session was started: ${device.name} has no coding agent "${clip(named, 80)}". ${offered ? `It has: ${offered}. ` : ""}Ask the user which to use.`,
			};
		}
		return { backend, profile: profileAgent?.id === backend.id ? profile : null };
	}
	if (profile && backends.length && !profileAgent) {
		return {
			error:
				`No session was started. The default profile of ${device.name}, "${clip(profile.name, MAX_TITLE)}", runs on ` +
				`${clip(profile.engine ?? "", 80)}, which is not running there. Tell the user; they can change the profile under Computers, ${profilesPlace(device)}.`,
		};
	}
	return { backend: profileAgent ?? backends[0], profile };
}

/**
 * The model for a new session (ADR 0106): the one the model asked for, else the computer's default
 * delegate profile, else the user's default for new sessions, else the computer's own. A default
 * this computer does not offer is never replaced: the call is refused, so the user chooses.
 */
function unreadProfile(device: CodeDevice, err: unknown): { error: string } {
	// A file galopin cannot read stays that way: only the user can mend it, or name a model.
	const broken = err instanceof OpError && err.code === "invalid";
	return {
		error:
			`No session was started. The default profile of ${device.name}, which names the model to use, could not be read ` +
			`(${opMessage(err, "reading the profiles")}). ` +
			(broken
				? `Tell the user: they can name a model for this session, or save the computer's profiles again under Computers, ${profilesPlace(device)}.`
				: "Tell the user, and try again in a moment."),
	};
}

async function sessionModel(
	link: MachineLink,
	device: CodeDevice,
	workspaceId: string,
	backend: string | undefined,
	profile: DelegateProfile | null,
	preferred: string | null
): Promise<{ modelId: string | undefined } | { error: string }> {
	if (!profile && !preferred) return { modelId: undefined };
	const wanted = profile
		? `model of the computer's default profile "${clip(profile.name, MAX_TITLE)}" (${clip(profile.model, MAX_TITLE)})`
		: `user's default model (${preferred})`;
	// Offered by this computer itself (a gateway id is not trusted until the computer lists it).
	let models: Awaited<ReturnType<MachineLink["backendModels"]>>["models"];
	try {
		models = (await link.backendModels({ ...(backend ? { backend } : {}), workspaceId })).models;
	} catch (err) {
		return {
			error:
				`No session was started. The list of models on ${device.name} could not be read, so it is not known ` +
				`whether the ${wanted} is available there (${opMessage(err, "listing models")}). ` +
				"Tell the user, and try again in a moment.",
		};
	}
	// The one filter both finds the default and says what else there is: a model listed as usable is
	// never one called not available. The user's default stands for a model on their account; a
	// profile holds the computer's own id for any model it offers, the user's own providers included.
	const ownModels = await ownModelsAllowed();
	const usable = models.filter(
		(m) => allowsModel(device, m, ownModels) && (profile || isGatewayModel(m))
	);
	const offered = profile
		? findProfileModel(usable, profile.model)
		: findOfferedModel(usable, preferred ?? "");
	if (offered) return { modelId: offered.id };
	const listed = usable
		.slice(0, MAX_LISTED_MODELS)
		.map((m) => `${clip(m.label || m.id, MAX_TITLE)} (modelId ${m.id})`)
		.join("; ");
	const more = usable.length - MAX_LISTED_MODELS;
	return {
		error:
			`No session was started. The ${wanted} is not available on ${device.name}. ` +
			(usable.length
				? `Models it offers that can be used: ${listed}${more > 0 ? `; and ${more} more` : ""}. ` +
					"Ask the user which to use, then call agent_start again with modelId set to the model the user chose; do not choose one yourself. " +
					"If there is nobody to ask (a scheduled run), say in your answer that nothing was started and which of these models the user can choose."
				: `It offers no model${profile ? "" : " on the user's account"} that can be used from here. Say in your answer that nothing was started.`) +
			(profile
				? ` The user can change the profile under Computers, ${profilesPlace(device)}.`
				: "") +
			" The computer reads its model list again when galopin restarts.",
	};
}

async function startSession(
	userId: ObjectId,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	const parsed = startSchema.safeParse(args);
	if (!parsed.success) {
		return {
			error: `agent_start needs a prompt (at most ${MAX_AGENT_PROMPT_LENGTH} characters), and a machine and workspace (ids from agent_sessions).`,
		};
	}
	const input = parsed.data;
	let named = input.deviceId;
	let workspaceId = input.workspaceId;
	if (!named && !workspaceId) {
		const only = await singleTarget(userId);
		if (!only) return { error: NO_TARGET_ERROR };
		({ deviceId: named, workspaceId } = only);
	}
	if (!named || !workspaceId) return { error: NO_TARGET_ERROR };
	// Begin in: the user's own default (Ask unless they chose another). The model can only ask for
	// Plan, which is the strictest.
	const defaults = await sessionStartDefaultsFor(userId);
	const asked = input.modeId?.trim().toLowerCase();
	const permissionMode: PermissionStep = asked === "plan" ? "deny" : defaults.step;

	const target = await namedDevice(userId, named);
	if ("error" in target) return target;
	const several = (target.device.backends?.length ?? 0) > 1;
	// The default profile names the model, and on a computer with several agents the agent too.
	let profile: DelegateProfile | null = null;
	const targetId = target.device._id.toString();
	if ((!input.modelId || (several && !input.agent)) && isMachineOnline(targetId)) {
		try {
			profile = await defaultProfile(new MachineLink(targetId), target.device);
		} catch (err) {
			// With a model named, an unreadable profile only loses its choice of agent.
			if (!input.modelId) return unreadProfile(target.device, err);
		}
	}
	const picked = pickAgent(target.device, input.agent, profile);
	if ("error" in picked) return picked;
	const agent = picked.backend?.id;
	const backend = several ? agent : undefined;

	const found = await deviceFor(userId, named, input.modelId, workspaceId, backend);
	if ("error" in found) return found;
	const { device, deviceId } = found;
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);

	let workspace: string | null;
	try {
		workspace = await workspaceNameOn(link, workspaceId);
	} catch (err) {
		return { error: opMessage(err, "listing the machine's workspaces") };
	}
	if (workspace === null) {
		return { error: "That workspace is not on this computer. Use agent_sessions to see them." };
	}

	const mode = await sessionMode(link, agent, backend, workspaceId, input.modeId, permissionMode);
	if ("error" in mode) return mode;
	const modeId = mode.modeId;
	const chosen = input.modelId
		? { modelId: input.modelId }
		: await sessionModel(link, device, workspaceId, backend, picked.profile, defaults.modelId);
	if ("error" in chosen) return chosen;
	const modelId = chosen.modelId;
	const title = input.title ?? clip(input.prompt.split("\n")[0], 80);
	const audit = {
		deviceId,
		workspaceId,
		...(ctx.conversationId ? { conversationId: ctx.conversationId.toString() } : {}),
	};
	let session: Session;
	try {
		session = await startAgentSession(link, {
			workspaceId,
			title,
			...(backend ? { backend } : {}),
			modeId,
			modelId,
			permissionMode,
			...(permissionMode === "auto" ? { autoClasses: await autoClassesFor(userId, deviceId) } : {}),
			prompt: input.prompt,
			// The chat model wrote this prompt, not the user (ADR 0156).
			sender: {
				userId,
				deviceId,
				source: {
					origin: "chat",
					...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
					...(ctx.messageId ? { chatMessageId: ctx.messageId } : {}),
				},
			},
		});
	} catch (err) {
		const step = err instanceof AgentStepError ? err.step : "create";
		const what = {
			create: "creating the session",
			model: "setting the session's model",
			permission: "setting the permission mode",
			prompt: "sending the prompt",
		}[step];
		// With the session id once it exists: this chat may stop it, whatever did reach it.
		const created = err instanceof AgentStepError ? err.sessionId : undefined;
		await recordCodeAuditRow(userId, {
			action: "agent.start",
			...audit,
			...(created ? { sessionId: created } : {}),
			mode: permissionMode,
			outcome: `failed:${step}`,
		});
		const after =
			step === "prompt" && created
				? `The session was created (sessionId ${created}), and it may or may not have the prompt: ` +
					"check it with agent_read; agent_stop can stop it."
				: step === "model"
					? "The prompt was not sent, so nothing runs on another model. Tell the user."
					: "Nothing more was done.";
		return {
			error: `${opMessage(err instanceof AgentStepError ? err.original : err, what)} ${after}`,
		};
	}
	await recordCodeAuditRow(userId, {
		action: "agent.start",
		...audit,
		sessionId: session.id,
		mode: permissionMode,
		outcome: "ok",
	});
	const word = { ask: "Ask", auto: "Auto", allow: "Allow", deny: "Plan" }[permissionMode];
	await remember(userId, ctx, device, session, workspace, true);
	const askAccess = await needsWakeAccess(userId, ctx);
	return {
		text: JSON.stringify({
			started: true,
			deviceId,
			workspaceId,
			sessionId: session.id,
			title: session.title,
			machine: device.name,
			workspace,
			...(backend ? { agent: agentName(backend) } : {}),
			permissionMode: word,
			note:
				"The prompt was sent; the session is working on it. Do not wait. " +
				(wakesAvailable() && !askAccess
					? "When it finishes or fails this chat is picked up again with a message naming the session: read the result then with agent_read."
					: "Read the result later with agent_read when the user asks."),
		}),
		extraUpdates: [
			card("started", device, session, workspace, askAccess ? "needs-access" : undefined),
		],
	};
}

// -- agent_send --------------------------------------------------------------------------------

async function loadSession(
	link: MachineLink,
	sessionId: string
): Promise<{ session: Session } | { error: string }> {
	try {
		const { session } = await link.sessionGet({ sessionId });
		// A subagent is not a session of the user's to drive from here.
		if (session.parentId) return { error: "No such session on that machine." };
		return { session };
	} catch (err) {
		if (err instanceof OpError && err.code === "not_found") {
			return { error: "No such session on that machine." };
		}
		return { error: opMessage(err, "reading the session") };
	}
}

async function sendToSession(
	userId: ObjectId,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	const parsed = sendSchema.safeParse(args);
	if (!parsed.success) {
		return {
			error: `agent_send needs deviceId, sessionId and a prompt (at most ${MAX_AGENT_PROMPT_LENGTH} characters).`,
		};
	}
	const { sessionId, prompt } = parsed.data;
	const found = await deviceFor(userId, parsed.data.deviceId);
	if ("error" in found) return found;
	const { device, deviceId } = found;
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);
	const loaded = await loadSession(link, sessionId);
	if ("error" in loaded) return loaded;
	const { session } = loaded;
	const busy = busyReason(session, { commands: false });
	if (busy) {
		return {
			error: `"${clip(session.title, MAX_TITLE)}" ${busy}, so the prompt was not sent. Use agent_read to see where it is, and try again later.`,
		};
	}
	const audit = {
		deviceId,
		workspaceId: session.workspaceId,
		sessionId: session.id,
		...(ctx.conversationId ? { conversationId: ctx.conversationId.toString() } : {}),
		// The session keeps its own word: record what it is, never a change.
		...(session.permissionMode ? { mode: session.permissionMode } : {}),
	};
	if (ctx.conversationId) await oweEnd(userId, deviceId, session.id, ctx.conversationId);
	try {
		await sendPrompt(link, session.id, prompt, {
			userId,
			deviceId,
			source: {
				origin: "chat",
				...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
				...(ctx.messageId ? { chatMessageId: ctx.messageId } : {}),
			},
		});
	} catch (err) {
		// No answer is not a no: the prompt may be running, and then this chat may stop it.
		const unanswered = err instanceof OpError && err.details?.linkLost === true;
		await recordCodeAuditRow(userId, {
			action: "agent.send",
			...audit,
			outcome: unanswered ? "unanswered:prompt" : "failed:prompt",
		});
		return {
			error:
				`${opMessage(err, "sending the prompt")} ` +
				(unanswered
					? "It is not known whether the prompt arrived: check with agent_read; agent_stop can stop the session."
					: "Nothing was sent."),
		};
	}
	await recordCodeAuditRow(userId, { action: "agent.send", ...audit, outcome: "ok" });
	const workspace = await workspaceLabel(link, session.workspaceId);
	await remember(userId, ctx, device, session, workspace, false);
	return {
		text: JSON.stringify({
			prompted: true,
			deviceId,
			workspaceId: session.workspaceId,
			sessionId: session.id,
			title: session.title,
			note: wakesAvailable()
				? "The prompt was sent; the session keeps its own permission setting. Do not wait: when it finishes or fails this chat is picked up again with a message naming the session; read the result then with agent_read."
				: "The prompt was sent; the session keeps its own permission setting. Do not wait: read the result later with agent_read when the user asks.",
		}),
		extraUpdates: [card("prompted", device, session, workspace)],
	};
}

// -- agent_read --------------------------------------------------------------------------------

function textOf(parts: Part[]): string {
	return parts
		.filter((p): p is Extract<Part, { type: "text" }> => p.type === "text" && !p.synthetic)
		.map((p) => p.text.trim())
		.filter(Boolean)
		.join("\n");
}

function describeMessage(message: { role: string; error?: string }, parts: Part[]): string {
	const lines: string[] = [];
	const text = textOf(parts);
	if (text) lines.push(text);
	if (message.error) lines.push(`[failed: ${clip(message.error, 400)}]`);
	for (const part of parts) {
		if (part.type === "tool") {
			lines.push(`[tool ${part.tool}${part.title ? `: ${part.title}` : ""} (${part.status})]`);
		}
	}
	return `${message.role}:\n${lines.join("\n")}`;
}

async function readSession(userId: ObjectId, args: Record<string, unknown>): Promise<ToolOutcome> {
	const parsed = readSchema.safeParse(args);
	if (!parsed.success) return { error: "agent_read needs deviceId and sessionId." };
	const { sessionId, full } = parsed.data;
	const found = await deviceFor(userId, parsed.data.deviceId);
	if ("error" in found) return found;
	const { device, deviceId } = found;
	if (!isMachineOnline(deviceId)) {
		return {
			text: JSON.stringify({ state: "offline", machine: device.name, note: offline(device) }),
		};
	}
	const link = new MachineLink(deviceId);
	const loaded = await loadSession(link, sessionId);
	if ("error" in loaded) return loaded;
	const { session } = loaded;

	let snapshot;
	try {
		const synced = await link.sessionSync({ sessionId, limit: full ? TRANSCRIPT_MESSAGES : 8 });
		if (!("snapshot" in synced)) return { error: "The machine did not return the transcript." };
		snapshot = synced.snapshot;
	} catch (err) {
		return { error: opMessage(err, "reading the transcript") };
	}
	const questions = snapshot.questions ?? [];
	// The latest turn failed: its reason, rather than the answer of an earlier one.
	const latest = snapshot.messages.at(-1)?.message;
	const failure = latest?.role === "assistant" ? latest.error : undefined;
	const settled = sessionState(session, questions.length);
	const state = failure && settled === "idle" ? "error" : settled;

	let lastAnswer = "";
	for (let i = snapshot.messages.length - 1; i >= 0; i--) {
		const { message, parts } = snapshot.messages[i];
		if (failure && message.role === "user") break;
		if (message.role !== "assistant") continue;
		const text = textOf(parts);
		if (text) {
			lastAnswer = text;
			break;
		}
	}
	const result: Record<string, unknown> = {
		state,
		title: clip(session.title, MAX_TITLE),
		openApprovals: snapshot.permissions.map((p) => ({ tool: p.tool, title: clip(p.title, 200) })),
		openQuestions: questions.flatMap((q) => q.questions.map((x) => clip(x.question, 400))),
		lastAnswer: clip(lastAnswer, MAX_LAST_ANSWER_CHARS),
		...(failure ? { lastError: clip(failure, 400) } : {}),
		...commandCounts(session),
	};
	if (state === "working") result.note = workingNote(session);
	if (full) {
		// Newest first, cut at the size limit.
		const chunks: string[] = [];
		let used = 0;
		let cut = snapshot.hasMore === true;
		for (let i = snapshot.messages.length - 1; i >= 0; i--) {
			const chunk = describeMessage(snapshot.messages[i].message, snapshot.messages[i].parts);
			if (used + chunk.length > MAX_TRANSCRIPT_CHARS) {
				cut = true;
				break;
			}
			chunks.push(chunk);
			used += chunk.length;
		}
		result.transcript = chunks.join("\n\n");
		result.transcriptNote = `Newest message first${cut ? "; older messages were left out (size limit)" : ""}.`;
	}
	return { text: JSON.stringify(result) };
}

// -- agent_stop --------------------------------------------------------------------------------

/**
 * Whether this conversation started or prompted the session, from what the server itself stored:
 * the card kept with a message, or the audit row written with the call (there at once, also within
 * the turn that made it). A session a start created counts even when a later step failed, and so
 * does a prompt that got no answer: either may be running.
 */
async function ofThisChat(
	userId: ObjectId,
	conversationId: ObjectId | undefined,
	deviceId: string,
	sessionId: string,
	/** `agent_delete` counts only a start, never a prompt. */
	startedOnly = false
): Promise<boolean> {
	if (!conversationId) return false;
	const owner = await ownerFilterValue(userId);
	const since = await createdAt(owner, deviceId, sessionId);
	const carded = since
		? 0
		: await collections.conversations.countDocuments(
				{
					_id: conversationId,
					userId: owner,
					messages: {
						$elemMatch: {
							updates: {
								$elemMatch: {
									type: MessageUpdateType.AgentSession,
									action: { $in: startedOnly ? ["started"] : ["started", "prompted"] },
									deviceId,
									sessionId,
								},
							},
						},
					},
				},
				{ limit: 1 }
			);
	if (carded > 0) return true;
	const audited = await collections.codeAudit.countDocuments(
		{
			userId: owner,
			deviceId: new ObjectId(deviceId),
			sessionId,
			conversationId: conversationId.toString(),
			...(since ? { at: { $gte: since } } : {}),
			$or: [
				{ action: "agent.start" },
				...(startedOnly ? [] : [{ action: "agent.send", outcome: { $in: PROMPT_MAY_HAVE_RUN } }]),
			],
		},
		{ limit: 1 }
	);
	return audited > 0;
}

const running = (s: Session) => s.status === "busy" || s.status === "retry";

type Ask = { sessionId: string; requestId: string };

/** One look at a session and its subagents. */
interface OpenWork {
	/** Whether the session's own turn is running. */
	turn: boolean;
	/** Ids of the subagents running or waiting for an approval, by depth, the deepest first. */
	subagents: string[][];
	approvals: Ask[];
	questions: Ask[];
	/** Background commands of the session and its subagents that are waited for. */
	commands: number;
	/** Background commands a stop does not end: left running on purpose, or older than 6 hours. */
	leftRunning: number;
	/** Something could not be read, or there were too many subagents to look at them all. */
	unknown: boolean;
}

/** Nothing seen at work or waiting. With `unknown` set, that says nothing. */
const nothingOpen = (w: OpenWork) =>
	!w.turn &&
	w.commands === 0 &&
	w.subagents.length === 0 &&
	w.approvals.length === 0 &&
	w.questions.length === 0;

/** Waits for a call no longer than the stop may take. The call itself is sent either way. */
type Within = <T>(call: Promise<T>) => Promise<T>;

function within(signal: AbortSignal): Within {
	return <T>(call: Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const late = () => reject(new Error("the computer did not answer in time"));
			call.then(resolve, reject).finally(() => signal.removeEventListener("abort", late));
			if (signal.aborted) late();
			else signal.addEventListener("abort", late, { once: true });
		});
}

/** Never throws: what cannot be read makes the look `unknown`. */
async function openWork(link: MachineLink, sessionId: string, wait: Within): Promise<OpenWork> {
	let unknown = false;
	const read = async <T>(call: Promise<T>): Promise<T | undefined> => {
		try {
			return await wait(call);
		} catch {
			unknown = true;
			return undefined;
		}
	};
	const root = (await read(link.sessionGet({ sessionId })))?.session;

	const seen = new Set([sessionId]);
	const levels: Session[][] = [];
	let parents = [sessionId];
	while (parents.length > 0) {
		const listed = await Promise.all(
			parents.map((id) => read(link.sessionChildren({ sessionId: id })))
		);
		const next = listed.flatMap((l) => l?.sessions ?? []).filter((c) => !seen.has(c.id));
		for (const child of next) seen.add(child.id);
		if (next.length > 0) levels.push(next);
		parents = next.map((c) => c.id);
		if (seen.size - 1 > MAX_STOP_SUBAGENTS) {
			unknown = true;
			break;
		}
	}
	const open = (s: Session) => running(s) || s.pendingPermissions > 0;
	const busy = levels.map((level) => level.filter(open)).filter((level) => level.length > 0);

	const approvals: Ask[] = [];
	const questions: Ask[] = [];
	await Promise.all(
		[sessionId, ...busy.flat().map((c) => c.id)].map(async (id) => {
			const synced = await read(link.sessionSync({ sessionId: id, limit: 1 }));
			if (!synced) return;
			if (!("snapshot" in synced)) {
				unknown = true;
				return;
			}
			const { snapshot } = synced;
			approvals.push(...snapshot.permissions.map((p) => ({ sessionId: id, requestId: p.id })));
			questions.push(
				...(snapshot.questions ?? []).map((q) => ({ sessionId: id, requestId: q.id }))
			);
		})
	);
	const all = [root, ...levels.flat()];
	return {
		turn: root ? running(root) : false,
		commands: all.reduce((n, s) => n + (s?.background?.running ?? 0), 0),
		leftRunning: all.reduce((n, s) => n + (s?.background?.persistent ?? 0), 0),
		subagents: busy.map((level) => level.map((c) => c.id)).reverse(),
		approvals,
		questions,
		unknown,
	};
}

/**
 * Cancel the subagents, deepest first, and the session last, so a subagent's end cannot set the
 * session going again after its own cancel. Throws when the session's cancel fails.
 */
async function cancelWork(
	link: MachineLink,
	sessionId: string,
	work: OpenWork,
	wait: Within
): Promise<void> {
	for (const level of work.subagents) {
		await Promise.all(
			level.map((id) =>
				wait(link.sessionCancel({ sessionId: id, background: true })).catch(() => undefined)
			)
		);
	}
	await wait(link.sessionCancel({ sessionId, background: true }));
}

/** Refuse what is still waited on. A refusal that fails shows as still open on the next look. */
async function refuseOpenAsks(
	link: MachineLink,
	userId: ObjectId,
	deviceId: string,
	work: OpenWork,
	wait: Within
): Promise<void> {
	await Promise.all(
		[
			...work.approvals.map((ask) => refusePermission(link, userId, deviceId, ask)),
			...work.questions.map((ask) => link.questionReply({ ...ask, decision: "reject" })),
		].map((call) => wait<unknown>(call).catch(() => undefined))
	);
}

/**
 * The sessions this one started with its own tools that are still at work: not its subagents.
 * `checked` is false when the listing could not be read, or not all of it.
 */
async function startedByIt(
	link: MachineLink,
	sessionId: string,
	wait: Within
): Promise<{ atWork: number; checked: boolean; sessions: Session[] }> {
	try {
		const { sessions, complete } = await wait(link.sessionList());
		const atWork = sessions.filter(
			(s) =>
				s.spawnedBy?.sessionId === sessionId &&
				!s.spawnedBy.computerId &&
				(running(s) || s.pendingPermissions > 0 || hasBackgroundWork(s))
		).length;
		return { atWork, checked: complete !== false, sessions };
	} catch {
		return { atWork: 0, checked: false, sessions: [] };
	}
}

/** What to tell of them: `left` is what was not done to them. */
function startedNotes(
	others: { atWork: number; checked: boolean },
	left: string,
	doIt: string
): string[] {
	return [
		...(others.atWork
			? [
					`${others.atWork} other session(s) it started are still at work. They were not ${left}${doIt}`,
				]
			: []),
		...(others.checked
			? []
			: [
					"The sessions it started could not all be checked: some may still be at work. Tell the user to check under Computers.",
				]),
	];
}

function openText(work: OpenWork): string {
	const parts = [];
	if (work.turn) parts.push("its own turn is still running");
	const kids = work.subagents.flat().length;
	if (kids) parts.push(`${kids} subagent(s) still working`);
	if (work.commands) parts.push(`${work.commands} background command(s) still running`);
	if (work.approvals.length) parts.push(`${work.approvals.length} approval(s) still open`);
	if (work.questions.length) parts.push(`${work.questions.length} question(s) still open`);
	return parts.join(", ");
}

/** A cancel the computer itself refused, as against one that may have arrived. */
const refusedByComputer = (err: unknown) => err instanceof OpError && !err.details?.linkLost;

/**
 * The shape of `stopAgentWork`, held to one session and its subagents: look, cancel what is open,
 * and say stopped only after two quiet looks in a row, apart by longer than galopin takes to start
 * an idle parent again over a cancelled subagent. Records the `agent.stop` row. `refused` is the
 * computer's own no to the first cancel; `gone` is that no saying the session is not there.
 */
async function stopWork(
	link: MachineLink,
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	session: Session | undefined,
	conversationId: ObjectId,
	deadline: AbortSignal
): Promise<
	| { refused: unknown }
	| { gone: true }
	| {
			stopped: boolean;
			attempted: boolean;
			sawWork: boolean;
			sawCommands: boolean;
			leftRunning: number;
			stillOpen: OpenWork | undefined;
	  }
> {
	const wait = within(deadline);
	const audit = {
		action: "agent.stop",
		deviceId,
		...(session ? { workspaceId: session.workspaceId } : {}),
		sessionId,
		conversationId: conversationId.toString(),
	};

	/** Set from the first cancel: forgotten before it, so the end it causes wakes no chat. */
	let restore: (() => Promise<void>) | undefined;
	const forget = () => forgetSession(userId, deviceId, sessionId, conversationId);
	let sent = false;
	let sawWork = false;
	let sawCommands = false;
	let quiet = 0;
	let surelyQuiet = 0;
	let last: OpenWork | undefined;
	for (let round = 0; round < stopPassTiming.maxRounds && !deadline.aborted; round++) {
		if (round > 0) {
			await wait(new Promise((r) => setTimeout(r, stopPassTiming.waitMs))).catch(() => undefined);
			if (deadline.aborted) break;
		}
		last = await openWork(link, sessionId, wait);
		const nothing = nothingOpen(last);
		quiet = nothing ? quiet + 1 : 0;
		surelyQuiet = nothing && !last.unknown ? surelyQuiet + 1 : 0;
		if (surelyQuiet === 2 || quiet === 4) break;
		// The first look sends the stop even when it could not tell.
		if (nothing && !(round === 0 && last.unknown)) continue;
		if (!nothing) sawWork = true;
		if (last.commands > 0) sawCommands = true;
		restore ??= await forget();
		try {
			await cancelWork(link, sessionId, last, wait);
			sent = true;
		} catch (err) {
			if (sent || deadline.aborted || !refusedByComputer(err)) continue;
			if (
				isSessionAlreadyGone(err) &&
				(!isUntracked(err) || (await lookUpSession(link, sessionId, wait)).state === "gone")
			) {
				await recordCodeAuditRow(userId, { ...audit, outcome: "already-gone" });
				return { gone: true };
			}
			await restore();
			await recordCodeAuditRow(userId, { ...audit, outcome: "failed:cancel" });
			return { refused: err };
		}
		// Only what the cancel left open: a refusal tells the agent to carry on without the call.
		if (last.approvals.length || last.questions.length) {
			const still = await openWork(link, sessionId, wait);
			await refuseOpenAsks(link, userId, deviceId, still, wait);
		}
	}
	const stopped = surelyQuiet >= 2;
	if (!stopped && !restore) {
		// Not known to be quiet, and nothing sent yet (out of time): send it all the same.
		restore = await forget();
		await wait(link.sessionCancel({ sessionId, background: true })).catch(() => undefined);
	}
	const attempted = restore !== undefined;
	// An end that was on its way while the chat was being forgotten.
	if (stopped && attempted) await forget().catch(() => undefined);
	const stillOpen = !stopped && last && !nothingOpen(last) && !deadline.aborted ? last : undefined;
	await recordCodeAuditRow(userId, {
		...audit,
		outcome: !attempted ? "not-running" : stopped ? "ok" : stillOpen ? "still-working" : "unknown",
	});
	return {
		stopped,
		attempted,
		sawWork,
		sawCommands,
		leftRunning: last?.leftRunning ?? 0,
		stillOpen,
	};
}

/** The deadline of a call that waits on the computer: its own, or the turn's abort. */
const callDeadline = (ctx: AgentToolContext) =>
	AbortSignal.any([
		AbortSignal.timeout(stopToolTiming.deadlineMs),
		...(ctx.signal ? [ctx.signal] : []),
	]);

async function stopSession(
	userId: ObjectId,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	const parsed = targetSchema.safeParse(args);
	if (!parsed.success) return { error: "agent_stop needs deviceId and sessionId." };
	const { sessionId } = parsed.data;
	const found = await deviceFor(userId, parsed.data.deviceId);
	if ("error" in found) return found;
	const { device, deviceId } = found;
	const { conversationId } = ctx;
	if (!conversationId || !(await ofThisChat(userId, conversationId, deviceId, sessionId))) {
		return { error: NOT_THIS_CHATS_SESSION };
	}
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);
	const deadline = callDeadline(ctx);
	const wait = within(deadline);
	// A session that cannot be read is still stopped: only one that is not there is refused.
	let session: Session | undefined;
	const looked = await lookUpSession(link, sessionId, wait);
	if (looked.state === "gone") return { error: "No such session on that machine." };
	if (looked.state === "unknown") {
		return {
			error:
				"It is not known whether that session is still on the computer, so it was NOT stopped. " +
				"Tell the user to check under Computers, or try again later.",
		};
	}
	if (looked.state === "there") session = looked.session;
	if (session?.parentId) return { error: "No such session on that machine." };

	const result = await stopWork(
		link,
		userId,
		deviceId,
		sessionId,
		session,
		conversationId,
		deadline
	);
	if ("refused" in result) {
		return {
			error:
				`${opMessage(result.refused, "stopping the session")} The session is NOT stopped. ` +
				"Tell the user, who can also stop it under Computers.",
		};
	}
	if ("gone" in result) {
		return {
			text: JSON.stringify({
				stopped: false,
				alreadyGone: true,
				deviceId,
				sessionId,
				machine: device.name,
				note: "The session is not on the computer any more, so there was nothing to stop.",
			}),
		};
	}
	const { stopped, attempted, sawWork, sawCommands, leftRunning, stillOpen } = result;
	const others = await startedByIt(link, sessionId, wait);
	const notes = [
		!attempted && stopped
			? "The session was not running, so there was nothing to stop."
			: stopped
				? "The session is stopped: it is not working and nothing in it waits for an answer."
				: stillOpen
					? `The stop was sent but the session is NOT stopped: ${openText(stillOpen)}. Do not say it stopped: tell the user what is still open, and that they can check it under Computers. This chat will not be picked up when it ends.`
					: "The stop was sent, but the session and its subagents could not all be read afterwards, so it is not known whether everything stopped. Do not say it stopped: tell the user to check it under Computers. This chat will not be picked up when it ends.",
		// Said, or the model guesses what became of them.
		...(stopped && sawCommands ? ["The commands it ran in the background were ended too."] : []),
		...(leftRunning
			? [
					`${leftRunning} background command(s) were NOT ended and still run: left running on purpose, such as a server, or older than 6 hours.`,
				]
			: []),
		...startedNotes(
			others,
			"stopped",
			" and may report back to it: tell the user to stop them under Computers."
		),
	];
	return {
		text: JSON.stringify({
			stopped: attempted && stopped,
			wasRunning: sawWork ? true : attempted ? null : false,
			deviceId,
			sessionId,
			...(session ? { title: clip(session.title, MAX_TITLE) } : {}),
			machine: device.name,
			note: notes.join(" "),
		}),
	};
}

// -- agent_delete ------------------------------------------------------------------------------

/** Whether another of the user's conversations sent this session a prompt. */
async function promptedElsewhere(
	userId: ObjectId,
	conversationId: ObjectId,
	deviceId: string,
	sessionId: string
): Promise<boolean> {
	const owner = await ownerFilterValue(userId);
	const since = await createdAt(owner, deviceId, sessionId);
	const audited = await collections.codeAudit.countDocuments(
		{
			...promptRows(owner, deviceId, sessionId, since),
			conversationId: { $ne: conversationId.toString() },
		},
		{ limit: 1 }
	);
	if (audited > 0) return true;
	if (since) return false;
	// Audit rows expire; the cards stay with their messages.
	const carded = await collections.conversations.countDocuments(
		{
			_id: { $ne: conversationId },
			userId: owner,
			messages: {
				$elemMatch: {
					updates: {
						$elemMatch: {
							type: MessageUpdateType.AgentSession,
							action: "prompted",
							deviceId,
							sessionId,
						},
					},
				},
			},
		},
		{ limit: 1 }
	);
	return carded > 0;
}

/** What this chat knew a session by, for one that is no longer on the computer. */
async function knownAs(
	userId: ObjectId,
	conversationId: ObjectId,
	deviceId: string,
	sessionId: string
): Promise<Pick<MessageAgentSessionUpdate, "workspaceId" | "title" | "labels"> | undefined> {
	const owner = await ownerFilterValue(userId);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, userId: owner },
		{ projection: { "messages.updates": 1 } }
	);
	for (const message of conversation?.messages ?? []) {
		for (const u of message.updates ?? []) {
			if (
				u.type === MessageUpdateType.AgentSession &&
				u.deviceId === deviceId &&
				u.sessionId === sessionId
			) {
				return { workspaceId: u.workspaceId, title: u.title, labels: u.labels };
			}
		}
	}
	// Started in this very turn: its card is not stored yet.
	const row = await collections.agentSessionChats.findOne({ userId: owner, deviceId, sessionId });
	return row
		? {
				workspaceId: row.workspaceId,
				title: row.title,
				labels: { device: row.machine, workspace: row.workspace },
			}
		: undefined;
}

/** What a delete that did not succeed means, and what to tell. */
function deleteFailure(err: unknown, kept: string): { outcome: string; error: string } {
	if (isDeleteUnconfirmed(err)) {
		return {
			outcome: "unconfirmed",
			error: `${opMessage(err, "deleting the session")} Do not say it was deleted. Tell the user.`,
		};
	}
	// galopin could not look the session up, so it sent the engine nothing.
	if (isListingIncomplete(err)) {
		return {
			outcome: "failed",
			error: `${kept}: the computer could not list all its sessions, so this one could not be checked. Tell the user, and try again later.`,
		};
	}
	const code = err instanceof OpError ? err.code : undefined;
	if (code === "unsupported") {
		return {
			outcome: "failed",
			error:
				`${kept}: the engine on that computer cannot delete sessions. Tell the user, who can ` +
				"keep it as it is, or remove it with the engine's own tools on that computer.",
		};
	}
	// `unavailable`, a lost link, or anything that is not the computer's answer: it may have arrived.
	if (code === undefined || code === "unavailable" || !refusedByComputer(err)) {
		return {
			outcome: "unknown",
			error:
				`${opMessage(err, "deleting the session")} It is not known whether the session was deleted: ` +
				"do not say it was. Tell the user to check under Computers, or call agent_delete again later.",
		};
	}
	return {
		outcome: "failed",
		error: `${opMessage(err, "deleting the session")} ${kept}. Tell the user.`,
	};
}

async function deleteSession(
	userId: ObjectId,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	if (ctx.unattended) {
		return {
			error:
				"agent_delete works only when the user is there to ask, and they did not start this run. " +
				"Nothing was stopped or deleted. Tell the user they can ask in the chat, or delete it under Computers.",
		};
	}
	const parsed = targetSchema.safeParse(args);
	if (!parsed.success) return { error: "agent_delete needs deviceId and sessionId." };
	const { sessionId } = parsed.data;
	const found = await deviceFor(userId, parsed.data.deviceId);
	if ("error" in found) return found;
	const { device, deviceId } = found;
	const { conversationId } = ctx;
	if (!conversationId || !(await ofThisChat(userId, conversationId, deviceId, sessionId, true))) {
		return { error: NOT_STARTED_BY_THIS_CHAT };
	}
	if (await promptedElsewhere(userId, conversationId, deviceId, sessionId)) {
		return { error: PROMPTED_BY_ANOTHER_CHAT };
	}
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);
	// One deadline for everything below: the reads, the stop and the delete.
	const deadline = callDeadline(ctx);
	const wait = within(deadline);

	const looked = await lookUpSession(link, sessionId, wait);
	if (looked.state === "unknown") {
		return {
			error:
				"It is not known whether that session is still on the computer, so it was NOT deleted. " +
				"Tell the user to check under Computers, or try again later.",
		};
	}
	if (looked.state === "error") {
		return {
			error: `${opMessage(looked.err, "reading the session")} The session was NOT deleted. Tell the user, and try again later.`,
		};
	}
	const session = looked.state === "there" ? looked.session : undefined;
	let wasGone = looked.state === "gone";
	if (session?.parentId) return { error: "No such session on that machine." };

	let stoppedFirst = false;
	if (session) {
		const look = await openWork(link, sessionId, wait);
		if (look.unknown || !nothingOpen(look)) {
			const result = await stopWork(
				link,
				userId,
				deviceId,
				sessionId,
				session,
				conversationId,
				deadline
			);
			if ("refused" in result) {
				return {
					error:
						`${opMessage(result.refused, "stopping the session")} It is still working, so it was NOT deleted. ` +
						"Tell the user.",
				};
			}
			if ("gone" in result) {
				wasGone = true;
			} else if (!result.stopped) {
				const why = result.stillOpen
					? `it could not be stopped: ${openText(result.stillOpen)}`
					: "it could not be confirmed that it and its subagents stopped";
				return {
					error: `The session was NOT deleted: ${why}. Tell the user, who can check it under Computers. This chat will not be picked up when it ends.`,
				};
			} else {
				stoppedFirst = result.attempted;
			}
		}
	}

	// Read before the delete: what it started, and the names for the card.
	const others = await startedByIt(link, sessionId, wait);
	const known = session
		? {
				workspaceId: session.workspaceId,
				title: session.title,
				labels: {
					device: device.name,
					workspace: await wait(workspaceLabel(link, session.workspaceId)).catch(
						() => session.workspaceId
					),
				},
			}
		: await knownAs(userId, conversationId, deviceId, sessionId);
	// The calls above take a while: it may have been set going again meanwhile. Looked at last, and
	// then whether another chat prompted it.
	const busy = session && !wasGone ? await openWork(link, sessionId, wait) : undefined;
	if (await promptedElsewhere(userId, conversationId, deviceId, sessionId)) {
		return { error: stoppedFirst ? PROMPTED_AFTER_STOP : PROMPTED_BY_ANOTHER_CHAT };
	}
	const kept = stoppedFirst
		? "The session was stopped but NOT deleted"
		: "The session was NOT deleted";
	const audit = {
		action: "agent.delete",
		deviceId,
		...(known ? { workspaceId: known.workspaceId } : {}),
		sessionId,
		conversationId: conversationId.toString(),
	};
	// Read before the delete, which forgets it: whether this chat still owns the session.
	const row = await collections.agentSessionChats.findOne({
		userId: await ownerFilterValue(userId),
		deviceId,
		sessionId,
	});
	// Past this point the delete is sent, and only its own outcome is reported.
	if (ctx.signal?.aborted) return { error: `The reply was stopped. ${kept}.` };
	if (deadline.aborted) {
		return { error: `The computer did not answer in time. ${kept}. Tell the user.` };
	}
	if (busy && (busy.unknown || !nothingOpen(busy))) {
		const why = nothingOpen(busy)
			? "it could not be confirmed that it is still idle"
			: `it is at work again: ${openText(busy)}`;
		return { error: `${kept}: ${why}. Tell the user.` };
	}
	let outcome: "deleted" | "gone";
	try {
		outcome = await deleteCodeSession(link, device, sessionId, wait);
	} catch (err) {
		const failure = deleteFailure(err, kept);
		await recordCodeAuditRow(userId, { ...audit, outcome: failure.outcome });
		return { error: failure.error };
	}
	// Some engines answer a delete of a session they no longer have as done.
	if (wasGone) outcome = "gone";
	await recordCodeAuditRow(userId, {
		...audit,
		outcome: outcome === "gone" ? "already-gone" : "ok",
	});
	// What it started stays this chat's.
	if (!row?.detached) {
		await adoptStartedSessions(
			userId,
			conversationId,
			deviceId,
			sessionId,
			others.sessions,
			device.name
		).catch((err) =>
			logger.warn({ err: String(err), sessionId }, "failed to keep a deleted session's sessions")
		);
	}
	// Deleted is deleted, whatever happens to the chat's own memory of it.
	await forgetSession(userId, deviceId, sessionId, conversationId, { deleted: true }).catch((err) =>
		logger.warn({ err: String(err), sessionId }, "failed to forget a deleted session's chat wake")
	);
	return {
		text: JSON.stringify({
			deleted: outcome === "deleted",
			...(outcome === "gone" ? { alreadyGone: true } : {}),
			...(stoppedFirst ? { stoppedFirst: true } : {}),
			deviceId,
			sessionId,
			...(known ? { title: clip(known.title, MAX_TITLE) } : {}),
			machine: device.name,
			note: [
				outcome === "gone"
					? "The session was already gone from the computer. Files on the computer are untouched."
					: "The session and its transcript are deleted for good. Files on the computer are untouched.",
				...startedNotes(
					others,
					"stopped or deleted",
					": tell the user to stop them under Computers."
				),
			].join(" "),
		}),
		...(known
			? {
					extraUpdates: [
						{
							type: MessageUpdateType.AgentSession,
							action: "deleted" as const,
							deviceId,
							sessionId,
							...known,
						},
					],
				}
			: {}),
	};
}

// -- entry points ------------------------------------------------------------------------------

/** Why this caller may not use the tools right now, if they may not. */
async function callerRefusal(
	userId: ObjectId,
	ctx: Pick<AgentToolContext, "access" | "sessionId">
): Promise<string | undefined> {
	if (!codeAgentsEnabled()) return "Coding agents are switched off here.";
	// Access is decided here, at the call, and nothing runs unless it is confirmed.
	if (ctx.access) {
		const access = await ctx.access().catch((): AgentAccess => "unconfirmed");
		if (access === "unconfirmed") return AGENTS_UNREACHABLE_MESSAGE;
		if (access !== "granted") return AGENTS_REFUSED_MESSAGE;
	}
	return (await userSignInFresh(userId, ctx.sessionId)) ? undefined : SIGN_IN_REFUSAL;
}

/**
 * The call with its computer settled, before anyone is asked to approve it: `deviceId` is the id and
 * `computer` its name, for the card and the reviewer (the tools do not read it, and what the model
 * wrote there is dropped). A name could belong to another computer by the time of the click. A
 * computer that is not there is refused at once, instead of after an approval. So is a start that
 * names no target and has no single one (`singleTarget`).
 */
export async function pinAgentTarget(
	tool: string,
	args: Record<string, unknown>,
	ctx: { userId?: ObjectId; sessionId?: string; access?: () => Promise<AgentAccess> }
): Promise<{ args: Record<string, unknown> } | { error: string }> {
	const rest = { ...args };
	delete rest.computer;
	const { userId } = ctx;
	if (!userId) return { args: rest };
	if (tool === AGENT_START_TOOL_NAME && !args.deviceId) {
		const refusal = await callerRefusal(userId, ctx);
		if (refusal) return { error: refusal };
		// Chosen now, not at the click: another computer may be the only one online by then.
		const only = args.workspaceId ? null : await singleTarget(userId);
		if (!only) return { error: NO_TARGET_ERROR };
		const { name, ...target } = only;
		return { args: { computer: name, ...rest, ...target } };
	}
	const named = idString.safeParse(args.deviceId);
	// Nothing named, or not a string: the tool itself refuses it.
	if (!named.success) return { args: rest };
	const found = await namedDevice(userId, named.data);
	if ("device" in found) {
		const { device } = found;
		// `agent_start` would refuse it after the approval.
		if (tool === AGENT_START_TOOL_NAME && !args.workspaceId) return { error: NO_TARGET_ERROR };
		return { args: { computer: device.name, ...rest, deviceId: device._id.toString() } };
	}
	return { error: (await callerRefusal(userId, ctx)) ?? found.error };
}

/**
 * Run one of the six tools for a caller. The one body behind both the tool's `execute` and the
 * approval click's resume: every refusal (switch, sign-in, ownership, offline) is decided here.
 */
export async function runAgentSessionTool(
	name: string,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	if (!AGENT_SESSION_TOOL_NAMES.has(name)) return { error: `Unknown tool: ${name}` };
	const { userId } = ctx;
	if (!userId) return { error: "Driving coding agents needs a signed-in account." };
	const refusal = await callerRefusal(userId, ctx);
	if (refusal) return { error: refusal };

	try {
		switch (name) {
			case AGENT_SESSIONS_TOOL_NAME:
				return await listSessions(userId);
			case AGENT_START_TOOL_NAME:
				return await startSession(userId, args, ctx);
			case AGENT_SEND_TOOL_NAME:
				return await sendToSession(userId, args, ctx);
			case AGENT_STOP_TOOL_NAME:
				return await stopSession(userId, args, ctx);
			case AGENT_DELETE_TOOL_NAME:
				return await deleteSession(userId, args, ctx);
			default:
				return await readSession(userId, args);
		}
	} catch (err) {
		return { error: opMessage(err, "reaching the machine") };
	}
}

/**
 * The tool's `BuiltinToolResult` for a run: updates ride in `extraUpdates` so the card is
 * persisted with the message like any other update.
 */
function asBuiltinResult(outcome: ToolOutcome): BuiltinToolResult {
	return "error" in outcome
		? { error: outcome.error }
		: {
				resultText: outcome.text,
				...(outcome.extraUpdates ? { extraUpdates: outcome.extraUpdates } : {}),
			};
}

/**
 * Whether the turn offers the six tools: /code on for the deployment and a paired machine.
 * There is no per-project target any more (ADR 0106, 2026-12-14): the model picks the machine and
 * workspace from the conversation with `agent_sessions`. `access` re-decides at each call whether
 * the caller holds `code_agents`. An explicit refusal (capability off, session ended) withholds
 * the tools, as the gateway's own word; a gateway that cannot be asked does not, so the tool list
 * does not change under the model (and the prompt cache) in an outage: the call itself is refused
 * with a clear message and sends nothing to a machine.
 */
export async function agentSessionsOffer(
	locals: App.Locals | undefined
): Promise<{ offered: AgentSessionsOffered } | { reason: string }> {
	const user = locals?.user;
	if (!locals || !user) return { reason: "" };
	if (!codeAgentsEnabled()) return { reason: "coding agents are switched off on this deployment" };
	try {
		const access = await codeAgentsAccessFor(locals);
		if (access === "refused") {
			return { reason: "this account does not have coding agents on this deployment" };
		}
		const paired = await collections.codeDevices
			.find({ userId: await ownerFilterValue(user._id), status: "paired", ...AGENT_DEVICE_FILTER })
			.sort({ name: 1 })
			.limit(MAX_LISTED_MACHINES)
			.toArray();
		if (paired.length === 0) {
			return { reason: "no computer is paired (the user pairs one on the Code page)" };
		}
		return {
			offered: { access: () => codeAgentsAccessFor(locals), agentsLine: agentsLine(paired) },
		};
	} catch {
		return { reason: "its availability could not be checked just now" };
	}
}

export interface AgentSessionsOffered {
	access: () => Promise<AgentAccess>;
	/** Which of the user's computers have more than one coding agent. */
	agentsLine?: string;
}

/** Said in `agent_start`'s text; empty while no computer has a choice. */
function agentsLine(devices: CodeDevice[]): string {
	const several = devices
		.filter((d) => (d.backends?.length ?? 0) > 1)
		.map(
			(d) =>
				`${JSON.stringify(clip(d.name, MAX_TITLE))} (${(d.backends ?? []).map((b) => agentName(b.id)).join(", ")})`
		);
	return several.length ? ` Computers with more than one coding agent: ${several.join("; ")}.` : "";
}

export async function agentSessionsFor(
	locals: App.Locals | undefined
): Promise<AgentSessionsOffered | undefined> {
	const offer = await agentSessionsOffer(locals);
	return "offered" in offer ? offer.offered : undefined;
}

const DEVICE_PARAMETER = {
	type: "string",
	description: "The machine: its name or its id, from agent_sessions.",
};
const noArgs = { type: "object", properties: {}, required: [] as string[] };

/** The six builtins. */
export function createAgentSessionBuiltins(
	options: {
		access?: () => Promise<AgentAccess>;
		unattended?: boolean;
		agentsLine?: string;
	} = {}
): BuiltinTool[] {
	const targetLine = AGENT_TARGET_LINE + (options.agentsLine ?? "");

	const run = (name: AgentSessionToolName): BuiltinTool["execute"] => {
		return async (args, ctx) =>
			asBuiltinResult(
				await runAgentSessionTool(name, args, {
					userId: ctx.userId,
					conversationId: ctx.conversationId,
					messageId: ctx.messageId,
					sessionId: ctx.sessionId,
					signal: ctx.abortSignal,
					access: options.access,
					unattended: options.unattended,
				})
			);
	};

	const pinTarget =
		(tool: string): BuiltinTool["pinTarget"] =>
		(args, ctx) =>
			pinAgentTarget(tool, args, { ...ctx, access: options.access });

	return [
		{
			name: AGENT_SESSIONS_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_SESSIONS_TOOL_NAME,
					description: AGENT_SESSIONS_DESCRIPTION,
					parameters: noArgs,
				},
			},
			execute: run(AGENT_SESSIONS_TOOL_NAME),
		},
		{
			name: AGENT_START_TOOL_NAME,
			preprompt: AGENT_START_PREPROMPT + targetLine,
			definition: {
				type: "function",
				function: {
					name: AGENT_START_TOOL_NAME,
					description:
						"Start a new coding-agent session on one of the user's machines and send it a prompt. Returns at once with the session ids; the work runs on the machine and is read later with agent_read. The user approves the call as for other acting tools." +
						targetLine,
					parameters: {
						type: "object",
						properties: {
							prompt: {
								type: "string",
								description: "What the agent should do, self-contained.",
							},
							deviceId: DEVICE_PARAMETER,
							workspaceId: { type: "string", description: "Workspace id on that machine." },
							title: { type: "string", description: "A short session title." },
							agent: {
								type: "string",
								description:
									"Omit it: the computer's default profile, or else its default agent, decides. The name of a coding agent only when the user asks for one.",
							},
							modeId: {
								type: "string",
								description:
									'Omit it: the user\'s own setting decides how the session begins. "plan" only when the user asks for a session that plans and changes nothing, or the id of an agent the user names.',
							},
							modelId: {
								type: "string",
								description:
									"Omit it: the computer's default profile, or else the user's own default, decides the model. A model id only when the user asked for or chose a model.",
							},
						},
						required: ["prompt"],
					},
				},
			},
			pinTarget: pinTarget(AGENT_START_TOOL_NAME),
			execute: run(AGENT_START_TOOL_NAME),
		},
		{
			name: AGENT_SEND_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_SEND_TOOL_NAME,
					description:
						"Send a prompt to an existing coding-agent session. Refused while the session is working or waiting for the user: read it with agent_read and try again later. The session keeps its own permission setting. Returns at once.",
					parameters: {
						type: "object",
						properties: {
							deviceId: DEVICE_PARAMETER,
							sessionId: { type: "string" },
							prompt: { type: "string", description: "What to tell the agent, self-contained." },
						},
						required: ["deviceId", "sessionId", "prompt"],
					},
				},
			},
			pinTarget: pinTarget(AGENT_SEND_TOOL_NAME),
			execute: run(AGENT_SEND_TOOL_NAME),
		},
		{
			name: AGENT_READ_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_READ_TOOL_NAME,
					description:
						"Read a coding-agent session: its state, open approvals and questions, and its last answer. `full: true` adds the transcript, newest first and cut at a size limit. Reading never waits for the agent.",
					parameters: {
						type: "object",
						properties: {
							deviceId: DEVICE_PARAMETER,
							sessionId: { type: "string" },
							full: { type: "boolean", description: "Include the (bounded) transcript." },
						},
						required: ["deviceId", "sessionId"],
					},
				},
			},
			execute: run(AGENT_READ_TOOL_NAME),
		},
		{
			name: AGENT_STOP_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_STOP_TOOL_NAME,
					description:
						"Stop a coding-agent session this conversation started or prompted: ends its turn, its subagents' turns and the commands they wait for in the background (not ones left running on purpose), and refuses the approvals and questions it is waiting on. Call it at once when the user asks to stop; do not ask which session when they mean this chat's own. Any other session is refused (the user stops it under Computers). It does not delete anything: that is agent_delete, for sessions this conversation started.",
					parameters: {
						type: "object",
						properties: {
							deviceId: DEVICE_PARAMETER,
							sessionId: { type: "string" },
						},
						required: ["deviceId", "sessionId"],
					},
				},
			},
			execute: run(AGENT_STOP_TOOL_NAME),
		},
		{
			name: AGENT_DELETE_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_DELETE_TOOL_NAME,
					description: AGENT_DELETE_DESCRIPTION,
					parameters: {
						type: "object",
						properties: {
							deviceId: DEVICE_PARAMETER,
							sessionId: { type: "string" },
						},
						required: ["deviceId", "sessionId"],
					},
				},
			},
			execute: run(AGENT_DELETE_TOOL_NAME),
		},
	];
}
