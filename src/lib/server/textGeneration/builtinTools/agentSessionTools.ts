import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { AGENT_DEVICE_FILTER } from "#lib/server/code/deviceMode.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { codeAgentsAccessFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { allowsModel, filterModels, isGatewayModel } from "#lib/server/code/modelPolicy.ts";
import {
	AgentStepError,
	busyReason,
	checkOwnedTarget,
	sendPrompt,
	sessionState,
	startAgentSession,
	workspaceNameOn,
} from "#lib/server/code/agentSessions.ts";
import { userSignInFresh } from "#lib/server/code/stepUp.ts";
import { isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { forgetSession, rememberChat, wakesAvailable } from "#lib/server/code/chatWake.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { scheduleGrantUsable } from "#lib/server/schedules/grants.ts";
import { MessageUpdateType, type MessageAgentSessionUpdate } from "#lib/types/MessageUpdate.ts";
import {
	OpError,
	type Part,
	type PermissionStep,
	type Session,
} from "#lib/types/machineProtocol.ts";
import { autoClassesFor, sessionStartDefaultsFor } from "#lib/server/agentReview.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { AGENT_START_PREPROMPT, AGENT_TARGET_LINE } from "./agentSessionPrompt";
import type { BuiltinTool, BuiltinToolResult } from "./types";

/**
 * The chat drives coding-agent sessions on the caller's own machines (ADR 0106): list them,
 * start one, send a prompt to one, read one, stop one. They go over the same `MachineLink` ops the /code
 * panel and scheduled agent runs use; the session-starting code is shared with the latter
 * (`code/agentSessions.ts`).
 *
 * - Not waiting: `agent_start` and `agent_send` return as soon as the prompt is accepted; the
 *   result is read later with `agent_read`. When the session finishes or fails, this chat is
 *   picked up automatically (`code/chatWake.ts`): both tools remember the chat, and the first
 *   `agent_start` of a chat without the user's background sign-in says so on its card, once.
 * - Only the caller's own machines: every id is resolved against the caller's devices, and any
 *   other id is refused as if it did not exist.
 * - `agent_stop` reaches only sessions this conversation started or prompted, decided from what
 *   the server stored (the conversation's cards and the audit rows), so it needs no approval. It
 *   does not archive or delete: the computer's archive is a permanent delete.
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
export type AgentSessionToolName =
	| typeof AGENT_SESSIONS_TOOL_NAME
	| typeof AGENT_START_TOOL_NAME
	| typeof AGENT_SEND_TOOL_NAME
	| typeof AGENT_READ_TOOL_NAME
	| typeof AGENT_STOP_TOOL_NAME;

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
/** How long a stop is watched before it is reported as not done. */
const STOP_CHECKS = 6;
const STOP_CHECK_MS = 500;
/** How far down a session's subagents a stop looks. */
const MAX_STOP_SUBAGENTS = 30;

export const NOT_THIS_CHATS_SESSION =
	"This conversation did not start or prompt that session, so it cannot stop it from here. " +
	"Tell the user to stop it on the Agents page; do not retry.";

export const SIGN_IN_REFUSAL =
	"The user's sign-in is older than 7 days, so machines cannot be driven from the chat until they sign in again " +
	"(the Agents page offers it). Tell them to sign in again and ask once more; do not retry.";

const idString = z.string().trim().min(1).max(256);
const promptString = z.string().trim().min(1).max(MAX_AGENT_PROMPT_LENGTH);

const startSchema = z.object({
	prompt: promptString,
	deviceId: idString.optional(),
	workspaceId: idString.optional(),
	title: z.string().trim().min(1).max(MAX_TITLE).optional(),
	modeId: idString.optional(),
	modelId: idString.optional(),
});
const sendSchema = z.object({ deviceId: idString, sessionId: idString, prompt: promptString });
const readSchema = z.object({
	deviceId: idString,
	sessionId: idString,
	full: z.boolean().optional(),
});
const stopSchema = z.object({
	deviceId: idString,
	sessionId: idString,
	// Not offered in the tool's parameters: asked for anyway, the answer says it was not done.
	archive: z.boolean().optional(),
});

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
}

export type AgentAccess = "granted" | "refused" | "unconfirmed";

export const AGENTS_UNREACHABLE_MESSAGE =
	"Coding agents can't be reached right now: this deployment could not check your access (its gateway is not answering). " +
	"Try again in a few minutes; nothing was sent to the computer.";
export const AGENTS_REFUSED_MESSAGE = "Coding agents are not available to this account right now.";

type ToolOutcome = { text: string; extraUpdates?: MessageAgentSessionUpdate[] } | { error: string };

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The caller's device for an id from the model: not theirs, not paired or not there all read the same. */
async function deviceFor(
	userId: ObjectId,
	deviceId: string,
	modelId?: string,
	workspaceId?: string
): Promise<{ device: CodeDevice } | { error: string }> {
	const checked = await checkOwnedTarget(userId, { deviceId, modelId, workspaceId });
	if (!checked.ok) {
		return {
			error:
				checked.error === "That computer is not one of yours."
					? "No such machine. Use agent_sessions to see the user's machines."
					: checked.error,
		};
	}
	return { device: checked.device };
}

const offline = (device: CodeDevice) =>
	`${device.name} is offline. Tell the user to bring the machine online; nothing was sent.`;

function opMessage(err: unknown, what: string): string {
	if (err instanceof OpError) {
		return err.code === "unavailable"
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

/** Note the chat for the session, so its end wakes it. Never fails the call. */
async function remember(
	userId: ObjectId,
	ctx: AgentToolContext,
	device: CodeDevice,
	session: Session,
	workspace: string
): Promise<void> {
	if (!ctx.conversationId || !wakesAvailable()) return;
	await rememberChat(userId, {
		deviceId: device._id.toString(),
		sessionId: session.id,
		conversationId: ctx.conversationId,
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
		if (await scheduleGrantUsable(userId)) return false;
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
				const [{ workspaces }, { sessions }] = await Promise.all([
					link.workspaceList(),
					link.sessionList(),
				]);
				return {
					id,
					name: device.name,
					state: "online" as const,
					workspaces: workspaces.map((w) => ({ id: w.id, name: w.name })),
					sessions: sessions
						.filter((s) => !s.parentId)
						.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
						.slice(0, MAX_LISTED_SESSIONS)
						.map((s) => ({
							id: s.id,
							title: clip(s.title, MAX_TITLE),
							workspaceId: s.workspaceId,
							state: sessionState(s),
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
): Promise<{ deviceId: string; workspaceId: string } | null> {
	const devices = await collections.codeDevices
		.find({ userId: await ownerFilterValue(userId), status: "paired", ...AGENT_DEVICE_FILTER })
		.limit(MAX_LISTED_MACHINES)
		.toArray();
	const online = devices.filter((d) => isMachineOnline(d._id.toString()));
	if (online.length !== 1) return null;
	const deviceId = online[0]._id.toString();
	try {
		const { workspaces } = await new MachineLink(deviceId).workspaceList();
		return workspaces.length === 1 ? { deviceId, workspaceId: workspaces[0].id } : null;
	} catch {
		return null;
	}
}

/**
 * The model for a new session (ADR 0106): the one the model asked for, else the user's default when
 * this computer offers it, else none is chosen for them: the call is refused, so the user chooses.
 */
async function sessionModel(
	link: MachineLink,
	device: CodeDevice,
	workspaceId: string,
	explicit: string | undefined,
	preferred: string | null
): Promise<{ modelId: string | undefined } | { error: string }> {
	if (explicit) return { modelId: explicit };
	if (!preferred) return { modelId: undefined };
	// Offered by this computer itself (a gateway id is not trusted until the computer lists it),
	// and drivable under its policy.
	let models: Awaited<ReturnType<MachineLink["backendModels"]>>["models"];
	try {
		models = (await link.backendModels({ workspaceId })).models;
	} catch (err) {
		return {
			error:
				`No session was started. The list of models on ${device.name} could not be read, so it is not known ` +
				`whether the user's default model (${preferred}) is available there (${opMessage(err, "listing models")}). ` +
				"Tell the user, and try again in a moment.",
		};
	}
	const offered = models.find((m) => m.id === preferred);
	if (offered && allowsModel(device, offered) && isGatewayModel(offered)) {
		return { modelId: preferred };
	}
	const usable = filterModels(device, models).models;
	const listed = usable
		.slice(0, MAX_LISTED_MODELS)
		.map((m) => `${clip(m.label || m.id, MAX_TITLE)} (modelId ${m.id})`)
		.join("; ");
	const more = usable.length - MAX_LISTED_MODELS;
	return {
		error:
			`No session was started. The user's default model (${preferred}) is not available on ${device.name}. ` +
			(usable.length
				? `Models it offers that can be used: ${listed}${more > 0 ? `; and ${more} more` : ""}. ` +
					"Ask the user which to use, then call agent_start again with modelId set to the model the user chose; do not choose one yourself."
				: "It offers no model that can be used from here. Tell the user.") +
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
	let deviceId = input.deviceId;
	let workspaceId = input.workspaceId;
	if (!deviceId && !workspaceId) {
		const only = await singleTarget(userId);
		if (!only) return { error: NO_TARGET_ERROR };
		({ deviceId, workspaceId } = only);
	}
	if (!deviceId || !workspaceId) return { error: NO_TARGET_ERROR };
	const modeId = input.modeId;
	// Begin in: the user's own default (Ask unless they chose another); the model never picks it.
	const defaults = await sessionStartDefaultsFor(userId);
	const permissionMode: PermissionStep = defaults.step;

	const found = await deviceFor(userId, deviceId, input.modelId, workspaceId);
	if ("error" in found) return found;
	const { device } = found;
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

	const chosen = await sessionModel(link, device, workspaceId, input.modelId, defaults.modelId);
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
			modeId,
			modelId,
			permissionMode,
			...(permissionMode === "auto" ? { autoClasses: await autoClassesFor(userId) } : {}),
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
			permission: "setting the permission mode",
			prompt: "sending the prompt",
		}[step];
		await recordCodeAuditRow(userId, {
			action: "agent.start",
			...audit,
			mode: permissionMode,
			outcome: `failed:${step}`,
		});
		return {
			error: `${opMessage(err instanceof AgentStepError ? err.original : err, what)} Nothing more was done.`,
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
	await remember(userId, ctx, device, session, workspace);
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
	const { deviceId, sessionId, prompt } = parsed.data;
	const found = await deviceFor(userId, deviceId);
	if ("error" in found) return found;
	const { device } = found;
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);
	const loaded = await loadSession(link, sessionId);
	if ("error" in loaded) return loaded;
	const { session } = loaded;
	const busy = busyReason(session);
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
		await recordCodeAuditRow(userId, { action: "agent.send", ...audit, outcome: "failed:prompt" });
		return { error: `${opMessage(err, "sending the prompt")} Nothing was sent.` };
	}
	await recordCodeAuditRow(userId, { action: "agent.send", ...audit, outcome: "ok" });
	const workspace = await workspaceLabel(link, session.workspaceId);
	await remember(userId, ctx, device, session, workspace);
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

function describeMessage(message: { role: string }, parts: Part[]): string {
	const lines: string[] = [];
	const text = textOf(parts);
	if (text) lines.push(text);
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
	const { deviceId, sessionId, full } = parsed.data;
	const found = await deviceFor(userId, deviceId);
	if ("error" in found) return found;
	const { device } = found;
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
	const state = sessionState(session, questions.length);

	let lastAnswer = "";
	for (let i = snapshot.messages.length - 1; i >= 0; i--) {
		const { message, parts } = snapshot.messages[i];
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
	};
	if (state === "working") {
		result.note = "Still working: the last answer may be from an earlier turn.";
	}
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
 * the turn that made it).
 */
async function ofThisChat(
	userId: ObjectId,
	conversationId: ObjectId | undefined,
	deviceId: string,
	sessionId: string
): Promise<boolean> {
	if (!conversationId) return false;
	const owner = await ownerFilterValue(userId);
	const carded = await collections.conversations.countDocuments(
		{
			_id: conversationId,
			userId: owner,
			messages: {
				$elemMatch: {
					updates: {
						$elemMatch: {
							type: MessageUpdateType.AgentSession,
							action: { $in: ["started", "prompted"] },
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
			action: { $in: ["agent.start", "agent.send"] },
			outcome: "ok",
		},
		{ limit: 1 }
	);
	return audited > 0;
}

const running = (s: Session) => s.status === "busy" || s.status === "retry";

/** What a session and its subagents have open. */
interface OpenWork {
	/** Whether the session's own turn is running. */
	turn: boolean;
	/** Ids to cancel: the running subagents, deepest first. */
	subagents: string[];
	approvals: Array<{ sessionId: string; requestId: string }>;
	questions: Array<{ sessionId: string; requestId: string }>;
	/** Subagents the session counts as running that could not be listed. */
	unlisted: number;
}

const workingSubagents = (w: OpenWork) => w.subagents.length + w.unlisted;
const isQuiet = (w: OpenWork) =>
	!w.turn && workingSubagents(w) === 0 && w.approvals.length === 0 && w.questions.length === 0;

async function openWork(link: MachineLink, sessionId: string): Promise<OpenWork> {
	const { session } = await link.sessionGet({ sessionId });
	const nodes: Session[] = [session];
	let listed = true;
	for (let i = 0; i < nodes.length && nodes.length <= MAX_STOP_SUBAGENTS; i++) {
		try {
			const { sessions } = await link.sessionChildren({ sessionId: nodes[i].id });
			nodes.push(...sessions.filter((c) => !nodes.some((n) => n.id === c.id)));
		} catch {
			listed = false;
		}
	}
	const work: OpenWork = {
		turn: running(session),
		subagents: nodes
			.slice(1)
			.filter(running)
			.map((c) => c.id),
		approvals: [],
		questions: [],
		unlisted: 0,
	};
	work.subagents.reverse();
	if (!listed) {
		work.unlisted = Math.max(0, (session.childSummary?.running ?? 0) - work.subagents.length);
	}
	for (const [i, node] of nodes.entries()) {
		if (i > 0 && !running(node) && node.pendingPermissions === 0) continue;
		const synced = await link.sessionSync({ sessionId: node.id, limit: 1 });
		if (!("snapshot" in synced)) throw new Error("the computer did not return the session's state");
		const { permissions, questions = [] } = synced.snapshot;
		work.approvals.push(...permissions.map((p) => ({ sessionId: node.id, requestId: p.id })));
		work.questions.push(...questions.map((q) => ({ sessionId: node.id, requestId: q.id })));
	}
	return work;
}

/** Refuse what the session waits on. A refusal that fails shows as still open on the next look. */
async function refuseOpenAsks(link: MachineLink, work: OpenWork): Promise<void> {
	for (const ask of work.approvals) {
		await link.permissionReply({ ...ask, decision: "reject" }).catch(() => undefined);
	}
	for (const ask of work.questions) {
		await link.questionReply({ ...ask, decision: "reject" }).catch(() => undefined);
	}
}

/**
 * End everything open: refuse the asks first (a cancel can leave one listed that can no longer be
 * answered), then cancel the subagents, deepest first, and the session last, so a subagent's end
 * cannot set the session going again after its own cancel. Throws when the session's cancel fails.
 */
async function cancelWork(link: MachineLink, sessionId: string, work: OpenWork): Promise<void> {
	await refuseOpenAsks(link, work);
	for (const id of work.subagents) {
		await link.sessionCancel({ sessionId: id }).catch(() => undefined);
	}
	await link.sessionCancel({ sessionId });
}

/** The sessions this one started with its own tools that are still at work: not its subagents. */
async function startedByIt(link: MachineLink, sessionId: string): Promise<number> {
	try {
		const { sessions } = await link.sessionList();
		return sessions.filter(
			(s) =>
				s.spawnedBy?.sessionId === sessionId &&
				!s.spawnedBy.computerId &&
				(running(s) || s.pendingPermissions > 0)
		).length;
	} catch {
		return 0;
	}
}

function openText(work: OpenWork): string {
	const parts = [];
	if (work.turn) parts.push("its own turn is still running");
	const kids = workingSubagents(work);
	if (kids) parts.push(`${kids} subagent(s) still working`);
	if (work.approvals.length) parts.push(`${work.approvals.length} approval(s) still open`);
	if (work.questions.length) parts.push(`${work.questions.length} question(s) still open`);
	return parts.join(", ");
}

async function stopSession(
	userId: ObjectId,
	args: Record<string, unknown>,
	ctx: AgentToolContext
): Promise<ToolOutcome> {
	const parsed = stopSchema.safeParse(args);
	if (!parsed.success) return { error: "agent_stop needs deviceId and sessionId." };
	const { deviceId, sessionId, archive } = parsed.data;
	const found = await deviceFor(userId, deviceId);
	if ("error" in found) return found;
	const { device } = found;
	if (!(await ofThisChat(userId, ctx.conversationId, deviceId, sessionId))) {
		return { error: NOT_THIS_CHATS_SESSION };
	}
	if (!isMachineOnline(deviceId)) return { error: offline(device) };
	const link = new MachineLink(deviceId);
	const loaded = await loadSession(link, sessionId);
	if ("error" in loaded) return loaded;
	const { session } = loaded;
	let work: OpenWork;
	try {
		work = await openWork(link, sessionId);
	} catch (err) {
		return { error: `${opMessage(err, "reading the session")} Nothing was stopped.` };
	}
	const audit = {
		action: "agent.stop",
		deviceId,
		workspaceId: session.workspaceId,
		sessionId,
		...(ctx.conversationId ? { conversationId: ctx.conversationId.toString() } : {}),
	};
	const wasRunning = !isQuiet(work);

	// Forgotten before the cancel: the end the cancel causes must not pick the chat up.
	const restore = await forgetSession(userId, deviceId, sessionId);
	let after: OpenWork | undefined = work;
	if (wasRunning) {
		try {
			await cancelWork(link, sessionId, work);
		} catch (err) {
			await restore();
			await recordCodeAuditRow(userId, { ...audit, outcome: "failed:cancel" });
			return {
				error:
					`${opMessage(err, "stopping the session")} The session is NOT stopped. ` +
					(work.approvals.length || work.questions.length
						? "What it was waiting to have answered was already declined. "
						: "") +
					"Tell the user, who can also stop it on the Agents page.",
			};
		}
		try {
			for (let check = 0; check < STOP_CHECKS; check++) {
				if (check > 0) await new Promise((resolve) => setTimeout(resolve, STOP_CHECK_MS));
				after = await openWork(link, sessionId);
				if (isQuiet(after)) break;
				// Given one look to settle, then asked again for what is still open.
				if (check > 0) await cancelWork(link, sessionId, after).catch(() => undefined);
			}
		} catch {
			after = undefined;
		}
	}
	// An end that was on its way while the chat was being forgotten.
	if (after && isQuiet(after)) await forgetSession(userId, deviceId, sessionId);
	const stopped = !!after && isQuiet(after);
	await recordCodeAuditRow(userId, {
		...audit,
		outcome: !wasRunning ? "not-running" : stopped ? "ok" : after ? "still-working" : "unknown",
	});

	const others = await startedByIt(link, sessionId);
	const notes = [
		!wasRunning
			? "The session was not running, so there was nothing to stop."
			: stopped
				? "The session is stopped: it is not working and nothing in it waits for an answer."
				: after
					? `The stop was sent but the session is NOT stopped: ${openText(after)}. Do not say it stopped: tell the user what is still open, and that they can check it on the Agents page. This chat will not be picked up when it ends.`
					: "The stop was sent, but the session's state could not be read afterwards. Do not say it stopped: tell the user to check it on the Agents page.",
		...(others
			? [
					`${others} other session(s) it started are still at work. They were not stopped and may report back to it: tell the user to stop them on the Agents page.`,
				]
			: []),
		...(archive
			? [
					"It was not archived: archiving removes a session from the computer for good, so the user does that on the Agents page.",
				]
			: []),
	];
	return {
		text: JSON.stringify({
			stopped: wasRunning && stopped,
			wasRunning,
			deviceId,
			sessionId,
			title: clip(session.title, MAX_TITLE),
			machine: device.name,
			note: notes.join(" "),
		}),
	};
}

// -- entry points ------------------------------------------------------------------------------

/**
 * Run one of the five tools for a caller. The one body behind both the tool's `execute` and the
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
	if (!codeAgentsEnabled()) return { error: "Coding agents are switched off here." };
	// Access is decided here, at the call, and nothing below runs unless it is confirmed.
	if (ctx.access) {
		const access = await ctx.access().catch((): AgentAccess => "unconfirmed");
		if (access === "unconfirmed") return { error: AGENTS_UNREACHABLE_MESSAGE };
		if (access !== "granted") return { error: AGENTS_REFUSED_MESSAGE };
	}
	if (!(await userSignInFresh(userId, ctx.sessionId))) return { error: SIGN_IN_REFUSAL };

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
 * Whether the turn offers the five tools: /code on for the deployment and a paired machine.
 * There is no per-project target any more (ADR 0106, 2026-12-14): the model picks the machine and
 * workspace from the conversation with `agent_sessions`. `access` re-decides at each call whether
 * the caller holds `code_agents`. An explicit refusal (capability off, session ended) withholds
 * the tools, as the gateway's own word; a gateway that cannot be asked does not, so the tool list
 * does not change under the model (and the prompt cache) in an outage: the call itself is refused
 * with a clear message and sends nothing to a machine.
 */
export async function agentSessionsOffer(
	locals: App.Locals | undefined
): Promise<{ offered: { access: () => Promise<AgentAccess> } } | { reason: string }> {
	const user = locals?.user;
	if (!locals || !user) return { reason: "" };
	if (!codeAgentsEnabled()) return { reason: "coding agents are switched off on this deployment" };
	try {
		const access = await codeAgentsAccessFor(locals);
		if (access === "refused") {
			return { reason: "this account does not have coding agents on this deployment" };
		}
		const paired = await collections.codeDevices.countDocuments(
			{ userId: await ownerFilterValue(user._id), status: "paired", ...AGENT_DEVICE_FILTER },
			{ limit: 1 }
		);
		if (paired === 0) {
			return { reason: "no computer is paired (the user pairs one on the Code page)" };
		}
		return { offered: { access: () => codeAgentsAccessFor(locals) } };
	} catch {
		return { reason: "its availability could not be checked just now" };
	}
}

export async function agentSessionsFor(
	locals: App.Locals | undefined
): Promise<{ access: () => Promise<AgentAccess> } | undefined> {
	const offer = await agentSessionsOffer(locals);
	return "offered" in offer ? offer.offered : undefined;
}

const noArgs = { type: "object", properties: {}, required: [] as string[] };

/** The five builtins. */
export function createAgentSessionBuiltins(
	options: { access?: () => Promise<AgentAccess> } = {}
): BuiltinTool[] {
	const targetLine = AGENT_TARGET_LINE;

	const run = (name: AgentSessionToolName): BuiltinTool["execute"] => {
		return async (args, ctx) =>
			asBuiltinResult(
				await runAgentSessionTool(name, args, {
					userId: ctx.userId,
					conversationId: ctx.conversationId,
					messageId: ctx.messageId,
					sessionId: ctx.sessionId,
					access: options.access,
				})
			);
	};

	return [
		{
			name: AGENT_SESSIONS_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: AGENT_SESSIONS_TOOL_NAME,
					description:
						"List the user's paired coding machines with their workspaces and recent sessions (state: idle, working, needs-you, error, offline). Call it before agent_start or agent_send to get ids.",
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
							deviceId: { type: "string", description: "Machine id from agent_sessions." },
							workspaceId: { type: "string", description: "Workspace id on that machine." },
							title: { type: "string", description: "A short session title." },
							modeId: { type: "string", description: "Agent mode; omit for the default." },
							modelId: { type: "string", description: "Model id; omit to use the user's default." },
						},
						required: ["prompt"],
					},
				},
			},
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
							deviceId: { type: "string" },
							sessionId: { type: "string" },
							prompt: { type: "string", description: "What to tell the agent, self-contained." },
						},
						required: ["deviceId", "sessionId", "prompt"],
					},
				},
			},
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
							deviceId: { type: "string" },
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
						"Stop a coding-agent session this conversation started or prompted: ends its turn and its subagents' turns, and refuses the approvals and questions it is waiting on. Call it at once when the user asks to stop; do not ask which session when they mean this chat's own. Any other session is refused (the user stops it on the Agents page). It does not archive or delete anything.",
					parameters: {
						type: "object",
						properties: {
							deviceId: { type: "string" },
							sessionId: { type: "string" },
						},
						required: ["deviceId", "sessionId"],
					},
				},
			},
			execute: run(AGENT_STOP_TOOL_NAME),
		},
	];
}
