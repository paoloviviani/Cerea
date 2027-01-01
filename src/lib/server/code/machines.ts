/**
 * The machine registry: one live WebSocket per paired machine, in process,
 * plus the typed request/response layer (`MachineLink`) and the event
 * fan-out the SSE bridge subscribes to.
 *
 * The registry is a plain in-memory `Map`, lost on restart: nothing in a Mongo
 * dump of `codeDevices` can reach a machine (review C4). The row's sealed
 * `signIn` is kept only to end a removed computer's sign-in (`endSignIn.ts`).
 * A `MachineLink` for an offline machine still constructs and still answers
 * every call: instantly, with an `unavailable` rejection, never a hang (R1) —
 * the registry is checked first, and nothing here ever attempts a connection
 * outward.
 */

import { revokeDeviceTickets } from "#lib/server/transfer/tickets.ts";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import {
	browserServerList,
	closeBrowserChannel,
	handleBrowserFrame,
	openBrowserChannel,
	sendBrowserMessage,
	stopBrowserProcess,
} from "#lib/server/browser/extensionHost.ts";
import { PLAYWRIGHT_BROWSER_SERVER } from "#lib/server/browser/contract.ts";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import { consumeAppPairing } from "#lib/server/code/appPairing.ts";
import { consumePairingCode } from "#lib/server/code/pairingCodes.ts";
import { retrySignInEnds, sealedSignIn, storeSignIn } from "#lib/server/code/endSignIn.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerKeysForUserId, windowWriteKeyForUserId } from "#lib/server/identity/personKey.ts";
import {
	MachineAuthError,
	machineCapabilityRefusal,
	resolveMachineUser,
	revalidateMachineAuth,
	validateMachineToken,
	type MachinePrincipal,
} from "#lib/server/code/machineAuth.ts";
import {
	parseMachineFrame,
	opDeadlineMs,
	OpError,
	decodeBinaryFrame,
	encodeBinaryFrame,
	machineMode,
	mcpOpenResultSchema,
	BROWSER_PIPE_VERSION,
	mcpLoginResultSchema,
	parseMcpList,
	type McpClosedReason,
	type McpServer,
	type MachineMode,
	BIN_TERM_OUTPUT,
	BIN_TERM_INPUT,
	BIN_TERM_ACK,
	type Backend,
	type CallResFrame,
	type AutoClasses,
	type Directory,
	type Command,
	type Envelope,
	type FileDiff,
	type HistoryPage,
	type Mode,
	type Model,
	type OpName,
	type Policy,
	type Session,
	type SyncResult,
	type Workspace,
	type FileEntry,
	type FilesListResult,
	type FilesReadResult,
	type FilesStatusResult,
	type FilesFindResult,
	type FilesGrepResult,
	type FilesWatchResult,
	type GitStatusResult,
	type GitDiffResult,
	type GitBranchResult,
	type GitCommitResult,
	type Terminal,
	type TerminalAttachResult,
	type Notice,
} from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { resolveUpgradeOnHello } from "#lib/galopinUpgrade.ts";
import { observeMachineEvent, safely } from "#lib/server/push/watch.ts";
import {
	agentFeedEvent,
	agentFeedNewWorkspace,
	agentFeedSession,
	closeAgentFeed,
	openAgentFeed,
} from "#lib/server/code/agentFeed.ts";
import {
	handleMachineCall,
	MACHINE_CALL_FEATURES,
	RUN_TOOLS_CALL_FEATURE,
} from "#lib/server/code/machineCalls.ts";
import { codeAgentsEnabled, localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { OWN_MODELS_CHANNEL, ownModelsAllowed } from "#lib/server/code/ownModels.ts";
import { isGatewayModel } from "#lib/server/code/modelPolicy.ts";
import { ringReverted } from "#lib/server/code/reverted.ts";
import { every } from "#lib/server/jobs/index.ts";
import { stopAgentWork, type StopOp } from "#lib/server/code/stopAgentWork.ts";

const HELLO_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 20_000;
const PONG_DEAD_AFTER_MS = 60_000;
/** How many times a hello re-reads its row when another hello of the same machine changed it first. */
const HELLO_WRITE_ATTEMPTS = 4;
const RENEWAL_GRACE_MS = 60_000;
/** ADR 0093 §4.7: every live link is re-checked against the gateway at this
 * cadence, independent of the machine's own renewal — catching an account
 * disabled or merged between token renewals, not only an expired token. */
const GATEWAY_REVALIDATION_INTERVAL_MS = 60_000;

/** Who sent a relayed request, built by Cerea from its own records (ADR 0121 section 2). */
export interface CoordFrom {
	computerId: string;
	computer: string;
	workspaceId: string;
	workspace: string;
	sessionId: string;
	title: string;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface ConnectionState {
	deviceId: string;
	/** The device row's status at hello, moved to `paired` by `notifyDevicePaired`. A machine that
	 * is not paired is observed and called by nobody on this side: no reviewer, no push, no op. */
	status: CodeDevice["status"];
	ws: WebSocket;
	principal: MachinePrincipal;
	/** The current bearer, kept for the periodic gateway revalidation tick
	 * (§4.7) — `MachinePrincipal` carries only what the JWT itself decoded to,
	 * never the raw token. Updated on every successful "auth" renewal. */
	token: string;
	/** The token the last revalidation tick found refused by the gateway and no
	 * longer valid at the IdP. One tick of grace: the machine hands a fresh token
	 * over on the open link (an `auth` frame) as soon as it refreshes, and the
	 * tick can fall between the IdP revoking the old one and that frame landing.
	 * Only the same token refused on the next tick closes the link (4401). */
	refusedToken: string | null;
	backends: Backend[];
	policy: Policy;
	pending: Map<string, PendingRequest>;
	listeners: Map<string, Set<(envelope: Envelope) => void>>;
	/** Watchers of a whole session tree: a listener on a root session id
	 * also receives its descendants' envelopes (subagent approvals and
	 * questions surfacing mid-turn in the parent's view). */
	rootListeners: Map<string, Set<(envelope: Envelope) => void>>;
	/** Binary `term.output` routing (§9.2): one entry per viewer channel,
	 * registered by the browser relay when it attaches and removed on
	 * detach. A channel with no entry (an evicted relay, a stray frame)
	 * drops the frame silently — never a per-frame log (R6). */
	terminalChannels: Map<string, (offset: number, payload: Buffer) => void>;
	/** `notice` frames scoped to one terminal (§9.5): terminal.exit, .title,
	 * .state. Lossy and unsequenced by design — a listener that might have
	 * missed one re-queries `terminal.list`. */
	terminalNoticeListeners: Map<string, Set<(notice: Notice) => void>>;
	/** `files.changed` notices, per workspace (§9.5): the file explorer's live
	 * refresh. Lossy like every notice; a listener that might have missed one
	 * re-lists what it shows. */
	workspaceNoticeListeners: Map<string, Set<(notice: Notice) => void>>;
	/** `hello.machine.mode` (§10.2): a connectors machine runs no coding agent. */
	mode: MachineMode;
	/** The `welcome.features.ownModels` this computer was told (ADR 0180); undefined: none. */
	ownModels?: boolean;
	/** The computer's own hello says it runs coding agents, whatever `mode` it is held to. */
	runsAgents: boolean;
	/** A pass stopping the work of agents that were switched off is running on this connection. */
	stopping: boolean;
	/** `hello.machine.capabilities`: what this build can do (relayed coordination among it). */
	machineCapabilities: Record<string, boolean>;
	/** One listener per open MCP channel (§10.3), by channel id. */
	mcpChannels: Map<string, (event: McpChannelEvent) => void>;
	/** What arrived for a channel nobody listens to yet, until its `mcp.open` answer is read
	 * (see `registerMcpChannel`). */
	mcpEarly: Map<string, { at: number; events: McpChannelEvent[] }>;
	authDeadline: ReturnType<typeof setTimeout> | null;
	pingInterval: ReturnType<typeof setInterval> | null;
	lastPongAt: number;
}

/** What an MCP channel's listener is told: a JSON-RPC message from the server, or the end of
 * the channel (§10.3 `closed`, or the link dropping, which reads as `closed`). */
export type McpChannelEvent =
	| { kind: "message"; message: unknown }
	| { kind: "closed"; reason: McpClosedReason; detail: string | null };

const EARLY_MCP_TTL_MS = 10_000;
const EARLY_MCP_CHANNELS = 16;
const EARLY_MCP_EVENTS = 32;

/** Keep what came for a channel that has no listener yet, briefly and in small amounts: a
 * channel closed on our side meanwhile is never registered, so its frames expire unread. */
function holdEarlyMcpEvent(state: ConnectionState, channelId: string, event: McpChannelEvent) {
	const now = Date.now();
	for (const [id, entry] of state.mcpEarly) {
		if (now - entry.at > EARLY_MCP_TTL_MS) state.mcpEarly.delete(id);
	}
	let entry = state.mcpEarly.get(channelId);
	if (!entry) {
		if (state.mcpEarly.size >= EARLY_MCP_CHANNELS) return;
		entry = { at: now, events: [] };
		state.mcpEarly.set(channelId, entry);
	}
	if (entry.events.length < EARLY_MCP_EVENTS) entry.events.push(event);
}

/** End every MCP channel of a connection: the machine is gone, so nothing will answer what is
 * pending on them, and a listener left waiting would hang a turn. */
function closeMcpChannels(state: ConnectionState, detail: string): void {
	const listeners = [...state.mcpChannels.values()];
	state.mcpChannels.clear();
	state.mcpEarly.clear();
	for (const listener of listeners) {
		try {
			listener({ kind: "closed", reason: "closed", detail });
		} catch (err) {
			logger.warn({ err, deviceId: state.deviceId }, "machine link: an MCP channel listener threw");
		}
	}
}

/** One event of an MCP channel to its listener, or held until it registers. */
function deliverMcpEvent(state: ConnectionState, channelId: string, event: McpChannelEvent): void {
	const listener = state.mcpChannels.get(channelId);
	if (!listener) {
		holdEarlyMcpEvent(state, channelId, event);
		return;
	}
	if (event.kind === "closed") state.mcpChannels.delete(channelId);
	listener(event);
}

/** A browser extension's connection (§10.9): it runs no MCP server, Cerea runs its browser. */
function isBrowserConnection(state: ConnectionState): boolean {
	return state.machineCapabilities.browserPipe === true;
}

/** Whether a connected machine is a browser extension. */
export function isBrowserExtensionOnline(deviceId: string): boolean {
	const state = registry.get(deviceId);
	return !!state && isBrowserConnection(state);
}

/** deviceId (the codeDevices row's hex _id) → its one live connection. */
const registry = new Map<string, ConnectionState>();

export function isMachineOnline(deviceId: string): boolean {
	return registry.has(deviceId);
}

/** The latest token a connected computer presented (`endSignIn.ts`). */
export function liveMachineToken(deviceId: string): string | undefined {
	return registry.get(deviceId)?.token;
}

/** Listeners of one device's online/offline transitions — what lets the
 * browser terminal relay show "reconnecting" the instant the machine link
 * drops and re-attach the instant it comes back, rather than polling. */
const connectionListeners = new Map<string, Set<(online: boolean) => void>>();

export function subscribeDeviceConnection(
	deviceId: string,
	listener: (online: boolean) => void
): () => void {
	let set = connectionListeners.get(deviceId);
	if (!set) {
		set = new Set();
		connectionListeners.set(deviceId, set);
	}
	set.add(listener);
	return () => {
		set?.delete(listener);
	};
}

/** Told when a coding-agent computer connects, or is confirmed while connected. */
const readyListeners = new Set<(deviceId: string, userId: ObjectId) => void>();

export function onAgentMachineReady(
	listener: (deviceId: string, userId: ObjectId) => void
): () => void {
	readyListeners.add(listener);
	return () => readyListeners.delete(listener);
}

function notifyAgentMachineReady(state: ConnectionState): void {
	if (state.mode !== "agent") return;
	for (const listener of readyListeners) listener(state.deviceId, state.principal.userId);
}

/** The connected coding-agent computers, of every user. */
export function connectedAgentMachines(): Array<{ deviceId: string; userId: ObjectId }> {
	return [...registry.values()]
		.filter((state) => state.mode === "agent")
		.map((state) => ({ deviceId: state.deviceId, userId: state.principal.userId }));
}

function notifyConnectionChange(deviceId: string, online: boolean): void {
	const listeners = connectionListeners.get(deviceId);
	if (!listeners) return;
	for (const listener of listeners) listener(online);
}

export function deviceBackends(deviceId: string): Backend[] | null {
	return registry.get(deviceId)?.backends ?? null;
}

/** The mode a connected machine reported (`null` when it is not connected). */
export function deviceMode(deviceId: string): MachineMode | null {
	return registry.get(deviceId)?.mode ?? null;
}

/** The capabilities a connected machine's hello reported (`null` when it is not connected). */
export function deviceMachineCapabilities(deviceId: string): Record<string, boolean> | null {
	return registry.get(deviceId)?.machineCapabilities ?? null;
}

/**
 * The Auto map as this machine can read it (C175). `outside: "rules"` (Secret rules) is a word an
 * older galopin does not know: it reads every word but `run` as `ask`, which is safe (a card, never a
 * run), so a machine whose hello lacks `secretRules` is sent `ask` for that class and the user answers
 * its outside cards. A machine that is not connected reports nothing, so it gets `ask` too.
 */
export function autoClassesForMachine(
	deviceId: string,
	map: AutoClasses | undefined
): AutoClasses | undefined {
	if (!map || map.outside !== "rules") return map;
	return deviceMachineCapabilities(deviceId)?.secretRules === true
		? map
		: { ...map, outside: "ask" };
}

export function devicePolicy(deviceId: string): Policy | null {
	return registry.get(deviceId)?.policy ?? null;
}

function closeConnection(state: ConnectionState, code: number, reason: string): void {
	if (state.authDeadline) clearTimeout(state.authDeadline);
	if (state.pingInterval) clearInterval(state.pingInterval);
	for (const pending of state.pending.values()) {
		clearTimeout(pending.timer);
		pending.reject(new OpError("unavailable", "The machine link closed.", { linkLost: true }));
	}
	state.pending.clear();
	if (isBrowserConnection(state)) stopBrowserProcess(state.deviceId, state);
	closeMcpChannels(state, "The machine link closed.");
	try {
		state.ws.close(code, reason);
	} catch {
		// already closing
	}
	// Only drop the registry entry if this connection is still the current
	// one for its device — a stale `close` from a connection already
	// replaced by a newer one (4409) must not evict the newer one, and must
	// not tell the terminal relay the machine went offline when it did not.
	if (registry.get(state.deviceId) === state) {
		registry.delete(state.deviceId);
		closeAgentFeed(state.deviceId);
		notifyConnectionChange(state.deviceId, false);
		ringComputers(state.principal.userId);
	}
}

/** When a computer's link was last dropped on purpose (removed, or its agent use switched), so a
 * hello that began before the drop is not registered after it (`onHello`). In process, like the
 * registry. */
const linkDrops = new Map<string, number>();
let linkDropCount = 0;

export function dropMachineConnection(deviceId: string, code: number, reason: string): void {
	linkDrops.set(deviceId, ++linkDropCount);
	const state = registry.get(deviceId);
	if (state) closeConnection(state, code, reason);
}

/** Drop a computer's link after its agent use was switched, so it comes back in the new mode. 1012
 * ("service restart") is an ordinary close to galopin: it dials again and nothing is revoked. */
export function dropForAgentUseSwitch(deviceId: string): void {
	dropMachineConnection(deviceId, 1012, "agent use changed; reconnect");
}

/** Revoke one device (§4.7: a fresh `galopin enroll` is required even once
 * the account is re-enabled) and close its live link — the outcome for
 * both a real refusal and a stale enrolment, so `revalidateLiveMachineConnections`
 * states each once rather than repeating the write and the close. */
async function revokeAndClose(state: ConnectionState, reason: string): Promise<void> {
	logger.info({ deviceId: state.deviceId, reason }, "machine link: revoking on revalidation");
	await collections.codeDevices
		.updateOne(
			{ _id: new ObjectId(state.deviceId) },
			{
				$set: {
					status: "revoked",
					revokedAt: new Date(),
					revokedReason: "account_disabled",
					updatedAt: new Date(),
				},
				$unset: { browserDefault: "", browserDefaultAt: "" },
			}
		)
		.catch((err) =>
			logger.warn({ err, deviceId: state.deviceId }, "machine link: failed to revoke device row")
		);
	closeConnection(state, 4403, "this account is no longer active");
	// Its transfer tickets stop working now (ADR 0152). The files kept for its sessions are not
	// deleted here, since a revoked machine is not a removed one: they go when the owner unpairs
	// or removes the machine, or with the daily agent-session sweep (which treats a revoked row as removed).
	void revokeDeviceTickets(state.deviceId).catch(() => undefined);
}

/** One tick of the revalidation loop (ADR 0093 §4.7): every live connection,
 * re-checked against the gateway.
 *
 * - **Valid**, and stale (`sessions_valid_after` newer than the device's own
 *   `createdAt`): revoke the device (so a fresh `galopin enroll` is required
 *   even once the account is re-enabled) and close the link.
 * - **Refused** (`refused: true`): same — revoke and close. The account is
 *   authoritatively no good any more.
 * - **Unreachable past the bounded fail-open** (`ok: false, refused: false`
 *   — `resolveMachineUser`'s own 5-minute grace since the last good answer
 *   for that subject has already elapsed): close the link, but **do not**
 *   revoke the device — an outage is not the gateway saying no, and the
 *   machine reconnects on its own once it answers again.
 * - **Valid and fresh**, or unreachable but still within the grace (fails
 *   open, transparently, inside `resolveMachineUser`): leave the connection
 *   exactly as it was.
 *
 * Exported for the test to drive one tick without waiting on the real
 * interval.
 */
export async function revalidateLiveMachineConnections(): Promise<void> {
	await followOwnModelsSwitch();
	for (const state of [...registry.values()]) {
		let resolution;
		try {
			resolution = await resolveMachineUser(state.principal.sub, state.principal.exp, state.token);
		} catch (err) {
			logger.warn({ err, deviceId: state.deviceId }, "machine link: revalidation check failed");
			continue;
		}

		if (resolution.ok) {
			state.refusedToken = null;
			const device = await collections.codeDevices
				.findOne({ _id: new ObjectId(state.deviceId) })
				.catch(() => null);
			const sessionsValidAfter = resolution.sessionsValidAfter
				? new Date(resolution.sessionsValidAfter)
				: null;
			const staleEnrolment = Boolean(
				device && sessionsValidAfter && sessionsValidAfter.getTime() > device.createdAt.getTime()
			);
			if (staleEnrolment) {
				await revokeAndClose(state, "sessions_valid_after");
				continue;
			}
			// The machine's kind decides which capability it needs (`code_agents` for an agent
			// machine, `local_connectors` for a connectors one). Losing it closes the link with
			// 4404 like the join and agents gates do: nothing is revoked, and the machine comes
			// back by itself once a group grants the flag. Closing also closes its MCP channels.
			const refusal = machineCapabilityRefusal(resolution.capabilities, state.mode);
			if (refusal) {
				logger.info(
					{ deviceId: state.deviceId, mode: state.mode },
					"machine link: capability lost for this machine kind; closing (not revoking)"
				);
				closeConnection(state, 4404, refusal);
			} else if (device?.agentsOffAt) {
				startStopPass(state);
			}
		} else if (resolution.refused) {
			// ADR 0095 / ADR 0096: the join gate or the code_agents gate
			// refusing an authenticated caller is a loss regaining the group
			// (or the flag) reverses — closing with 4404 (PROTOCOL §4: the
			// machine retries, nothing is revoked) and leaving the device
			// enrolled. Checked before the token verdict below: the gate only
			// answers a token it has already validated, so there is nothing
			// to re-check.
			if (
				resolution.status === 403 &&
				(resolution.code === "outside_access_groups" || resolution.code === "agents_not_allowed")
			) {
				const reason =
					resolution.code === "agents_not_allowed"
						? "coding agents are not available for this account; reconnect when they say so"
						: "outside the access groups; reconnect when they say so";
				logger.info(
					{ deviceId: state.deviceId, code: resolution.code },
					"machine link: gate refused the account; closing (not revoking)"
				);
				closeConnection(state, 4404, reason);
				continue;
			}
			// A refusal of the TOKEN is not a refusal of the ACCOUNT. The
			// gateway answers 401 alike for "this person is disabled" and "this
			// token is no longer good", and only the first should revoke the
			// device. A token can stop being good while the machine is fine: an
			// IdP that revokes the previous access token on refresh (GitLab's
			// Doorkeeper does) refuses the one this connection still holds in
			// the moment before the machine's renewal lands. So the token is
			// checked on its own first: if it no longer validates, the link is
			// closed with 4401 (the machine refreshes and reconnects) and nothing
			// is revoked. Only a token that still validates, refused by the
			// gateway, means the account was refused.
			const verdict = await tokenVerdict(state.token);
			if (verdict === "valid") {
				await revokeAndClose(state, resolution.message);
			} else if (verdict === "invalid") {
				if (state.refusedToken !== state.token) {
					// First tick that sees this token refused. An IdP that revokes
					// the previous access token on refresh (GitLab) does so the
					// moment the machine refreshes, and the machine hands the new
					// token over on this very link: give that one tick (a minute)
					// to land instead of dropping a link that is about to be
					// renewed. An `auth` frame replaces state.token and starts over.
					state.refusedToken = state.token;
					logger.info(
						{ deviceId: state.deviceId },
						"machine link: the gateway refused a token that no longer validates; waiting one tick for the machine to hand over a new one"
					);
				} else {
					logger.info(
						{ deviceId: state.deviceId },
						"machine link: the gateway refused a token that no longer validates; asking the machine to renew"
					);
					closeConnection(state, 4401, "token no longer valid; renew and reconnect");
				}
			} else {
				// The issuer could not be asked: cannot tell the two apart, so
				// close for a reconnect and leave the device enrolled.
				closeConnection(state, 1013, "could not check the token; reconnect shortly");
			}
		} else {
			// Unreachable, past the bounded fail-open: close, but the device
			// stays enrolled — the machine reconnects on its own once the
			// gateway answers again.
			logger.info(
				{ deviceId: state.deviceId },
				"machine link: closing (not revoking) after the gateway stayed unreachable"
			);
			closeConnection(state, 1013, "the gateway is unreachable; reconnect shortly");
		}
	}
}

/** Whether a connection's token still validates on its own (machineAuth's
 * own checks: signature or token info, issuer, client, expiry): "unknown"
 * when the issuer could not be reached. */
async function tokenVerdict(token: string): Promise<"valid" | "invalid" | "unknown"> {
	try {
		await validateMachineToken(token);
		return "valid";
	} catch (err) {
		return err instanceof MachineAuthError ? "invalid" : "unknown";
	}
}

/**
 * "Allow models outside Pystino" moved (ADR 0180): a computer told otherwise comes back and is told
 * the truth. 1012 is an ordinary close to galopin: it dials again and nothing is revoked. Rung by
 * the switch on every server process, and run on each tick in case the doorbell was lost.
 */
export async function followOwnModelsSwitch(): Promise<void> {
	const allowed = await ownModelsAllowed();
	for (const state of [...registry.values()]) {
		if (state.ownModels !== undefined && state.ownModels !== allowed) {
			closeConnection(state, 1012, "own models changed; reconnect");
		}
	}
}

let stopRevalidation: (() => void) | null = null;
let stopFollowingSwitch: (() => void) | null = null;

/** Start the periodic tick above, until exit. Idempotent (a second call is a
 * no-op) and called once from `initServer()`, like the other background loops
 * there — not at module load, so it never starts before config/DB are ready
 * and never runs in a test that merely imports this module. */
export function startMachineRevalidationLoop(): void {
	stopFollowingSwitch ??= getBus().subscribe(OWN_MODELS_CHANNEL, () => {
		void followOwnModelsSwitch().catch((err) =>
			logger.warn({ err }, "machine link: following the own-models switch failed")
		);
	});
	stopRevalidation ??= every(
		GATEWAY_REVALIDATION_INTERVAL_MS,
		() => Promise.all([revalidateLiveMachineConnections(), retrySignInEnds()]),
		"machine link: revalidation tick failed"
	);
}

/** The event feed follows the agents of a confirmed computer that runs them. */
function followAgents(state: ConnectionState): void {
	const { deviceId, status, mode, principal } = state;
	if (status !== "paired" || mode === "connectors" || isBrowserConnection(state)) return;
	openAgentFeed(deviceId, principal.userId, new MachineLink(deviceId));
}

/** Sent once the browser confirms a pending machine (spec §4). A no-op if
 * the machine is not currently connected, or if its live connection is of another mode than the
 * one that was confirmed (a connectors confirm must not pair a live agent link, nor the reverse):
 * it will see its row's status the next time it connects instead. */
export function notifyDevicePaired(deviceId: string, expectedMode: MachineMode): void {
	const state = registry.get(deviceId);
	if (!state || state.mode !== expectedMode) return;
	state.status = "paired";
	try {
		state.ws.send(JSON.stringify({ type: "status", status: "paired" }));
	} catch (err) {
		logger.warn({ err, deviceId }, "machine link: failed to push paired status");
	}
	// After that frame: until it hears it, the computer refuses every op.
	followAgents(state);
	notifyAgentMachineReady(state);
}

function scheduleAuthDeadline(state: ConnectionState): void {
	if (state.authDeadline) clearTimeout(state.authDeadline);
	const deadlineMs = state.principal.exp * 1000 + RENEWAL_GRACE_MS - Date.now();
	state.authDeadline = setTimeout(
		() => {
			logger.warn({ deviceId: state.deviceId }, "machine link: auth renewal deadline passed");
			closeConnection(state, 4401, "token expired and was not renewed");
		},
		Math.max(0, deadlineMs)
	);
}

/**
 * The ops sent to a connectors-only machine: MCP, staging a file for the browser, and its own
 * upgrade. Spelled as op names (not a pattern), so a renamed op stops compiling here.
 */
const CONNECTORS_MACHINE_OPS: ReadonlySet<OpName> = new Set<OpName>([
	"mcp.list",
	"mcp.open",
	"mcp.close",
	"mcp.login",
	"mcp.loginComplete",
	"browser.stage",
	"browser.stageShared",
	"browser.unstage",
	"machine.upgrade",
]);

/** Whether a connectors-only machine is sent this op. */
export function connectorsMachineMayCall(op: OpName): boolean {
	return CONNECTORS_MACHINE_OPS.has(op);
}

/** How long past its deadline a request's answer is still looked for. */
const LATE_ANSWER_MS = 30_000;

/** Calls `cb` once: when the answer to `id` arrives after all, else after `LATE_ANSWER_MS`. */
function awaitLate(state: ConnectionState, id: string, cb: () => void): void {
	const done = () => {
		clearTimeout(timer);
		state.pending.delete(id);
		cb();
	};
	const timer = setTimeout(done, LATE_ANSWER_MS);
	timer.unref?.();
	state.pending.set(id, {
		resolve: done,
		reject: (err) => {
			// A link that closed cannot tell any more: the computer may still be at it.
			if (err instanceof OpError && err.details?.linkLost) setTimeout(cb, LATE_ANSWER_MS).unref?.();
			else done();
		},
		timer,
	});
}

function sendRequest<TResult>(
	state: ConnectionState,
	op: OpName,
	args: unknown,
	/** After a deadline that passed: the computer may still carry the request out. */
	onLate?: () => void
): Promise<TResult> {
	return new Promise((resolve, reject) => {
		const id = randomUUID();
		const timer = setTimeout(() => {
			state.pending.delete(id);
			if (onLate) awaitLate(state, id, onLate);
			reject(
				new OpError("unavailable", `Timed out waiting for ${op} to answer.`, { linkLost: true })
			);
		}, opDeadlineMs(op));
		state.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
		try {
			state.ws.send(JSON.stringify({ type: "req", id, op, args }));
		} catch (err) {
			clearTimeout(timer);
			state.pending.delete(id);
			reject(err instanceof Error ? err : new Error(String(err)));
		}
	});
}

/**
 * Stop the agent work of a computer switched off for agents (`agentUse.ts`), on this connection:
 * straight through `sendRequest`, because `MachineLink` rightly refuses agent ops to a connection
 * held as connectors. It runs at the hello and at every revalidation tick while agents are off, not
 * once: a pass may fail, and galopin can start a session by itself long after it (a committee's
 * saved deadline). Never two at once on one connection.
 */
function startStopPass(state: ConnectionState): void {
	// A computer that itself says connectors-only runs no agents to stop.
	if (!state.runsAgents || state.stopping) return;
	const { deviceId } = state;
	state.stopping = true;
	void stopAgentWork(
		<T>(op: StopOp, args: unknown) => sendRequest<T>(state, op, args),
		() => registry.get(deviceId) === state
	)
		.catch((err) =>
			logger.warn(
				{ err, deviceId },
				"machine link: could not stop a computer's agent work; will try again"
			)
		)
		.finally(() => {
			state.stopping = false;
		});
}

const PYSTINO_ONLY_REFUSAL =
	"Your administrator allows only Pystino's models. Choose one of them for this session.";

/** The session is open in a terminal (ADR 0180 item 18): said in Cerea's words, which a chat or a
 * schedule reports as they are. Neither of them ever forces. */
function openElsewhere(error: { details?: unknown; data?: unknown }): OpError {
	const given = (error.data ?? error.details ?? {}) as { force?: unknown; agent?: unknown };
	const force = given.force === true;
	return new OpError(
		"open_elsewhere",
		force
			? "This session may be open in a terminal."
			: "This session is open in a terminal. Close it there, then try again.",
		{ force, agent: typeof given.agent === "string" ? given.agent : "" }
	);
}

/** A request that was never sent, so nothing was done (`linkLost` marks one that was). */
const notConnected = (message: string) =>
	new OpError("unavailable", message, { notConnected: true });

/**
 * Typed methods, one per op in spec §6. A `MachineLink` is cheap to
 * construct for any deviceId — every method looks the live connection up in
 * the registry at call time, so a link built for an offline machine answers
 * every call with an instant `unavailable` `OpError` rather than a hang.
 */
export class MachineLink {
	constructor(readonly deviceId: string) {}

	/** The Auto map as this machine reads it (see `autoClassesForMachine`): what a session on it
	 * reports back, so a caller comparing against `Session.autoClasses` compares this. */
	autoClassesOnWire(map: AutoClasses): AutoClasses {
		return autoClassesForMachine(this.deviceId, map) ?? map;
	}

	private call<TResult>(op: OpName, args: unknown, onLate?: () => void): Promise<TResult> {
		const state = registry.get(this.deviceId);
		if (!state) {
			return Promise.reject(notConnected("This machine is not connected."));
		}
		// The browser routes already refuse an unpaired device; this is the same gate for the
		// callers that start on the server (the reviewer, pushes), which have no browser to ask.
		if (state.status !== "paired") {
			return Promise.reject(notConnected("This machine is not confirmed yet."));
		}
		// A browser extension answers no op at all (§10.9): its browser is run by Cerea.
		if (isBrowserConnection(state)) {
			return Promise.reject(
				new OpError("forbidden", "That is a browser; it only offers its browser.")
			);
		}
		// A connectors machine arrives paired without a Confirm, and its mode is the client's own
		// claim: the server holds it to the ops a connectors machine answers (PROTOCOL.md §10.2), so
		// a session, a workspace, a terminal, a file or a git op never goes to it.
		if (state.mode === "connectors" && !connectorsMachineMayCall(op)) {
			return Promise.reject(
				new OpError("forbidden", "That computer only offers connectors, not coding agents.")
			);
		}
		return sendRequest<TResult>(state, op, args, onLate);
	}

	/** This machine's live connection when it is a browser extension. */
	private browser(): ConnectionState | null {
		const state = registry.get(this.deviceId);
		return state && state.status === "paired" && isBrowserConnection(state) ? state : null;
	}

	workspaceList(): Promise<{ workspaces: Workspace[] }> {
		return this.call("workspace.list", {});
	}
	/** Relayed coordination (ADR 0121, §6): Cerea asks this computer to list its sessions, read
	 * one, deliver a peer message or start a session. Sent only after Cerea's own checks. */
	coordList(args: { workspaces?: boolean }): Promise<{
		sessions: Array<{
			sessionId: string;
			title: string;
			workspaceId: string;
			workspace: string;
			mode: string;
			permissionMode: string;
			status: string;
			lastActivity?: string;
		}>;
		workspaces?: Array<{ id: string; name: string }>;
	}> {
		return this.call("coord.list", args);
	}
	coordRead(args: {
		sessionId: string;
		last?: number;
		hop: number;
		from: CoordFrom;
		relayId: string;
		computer?: string;
	}): Promise<{ text: string; truncated: boolean }> {
		return this.call("coord.read", args);
	}
	coordSend(args: {
		sessionId: string;
		text: string;
		hop: number;
		from: CoordFrom;
		relayId: string;
	}): Promise<Record<string, never>> {
		return this.autoMapFirst(args.sessionId)
			.then(() => this.requirePystinoModel(args.sessionId))
			.then(() => this.call("coord.send", args));
	}
	coordSpawn(args: {
		workspaceId: string;
		prompt: string;
		title?: string;
		mode?: string;
		hop: number;
		from: CoordFrom;
		relayId: string;
	}): Promise<{ sessionId: string; title: string; workspace: string }> {
		// The new session would run the computer's default model, which Cerea does not choose.
		return this.runsOwnModels().then((own) => {
			if (own) throw new OpError("forbidden", PYSTINO_ONLY_REFUSAL);
			return this.call("coord.spawn", args);
		});
	}
	workspaceSuggest(args: { prefix: string }): Promise<{ directories: Directory[] }> {
		return this.call("workspace.suggest", args);
	}
	async workspaceCreate(args: {
		path?: string;
		title?: string;
		worktree?: { from: string; branch: string; base?: string };
	}): Promise<{ workspace: Workspace }> {
		const made = await this.call<{ workspace: Workspace }>("workspace.create", args);
		agentFeedNewWorkspace(this.deviceId);
		return made;
	}
	workspaceRename(args: { workspaceId: string; title: string }): Promise<{ workspace: Workspace }> {
		return this.call("workspace.rename", args);
	}
	workspaceArchive(args: {
		workspaceId: string;
		removeWorktree?: boolean;
		force?: boolean;
	}): Promise<Record<string, never>> {
		return this.call("workspace.archive", args);
	}
	/**
	 * The last check before a turn starts: a computer that still says it keeps other providers while
	 * the administrator does not allow them (an older galopin, which does not read the switch) is
	 * sent a turn only for a session on one of Pystino's models. A newer one says `allowFreeModels`
	 * false itself, and is asked nothing.
	 */
	private async requirePystinoModel(sessionId: string): Promise<void> {
		if (!(await this.runsOwnModels())) return;
		const { session } = await this.sessionGet({ sessionId });
		const { modelId, backend, workspaceId } = session;
		if (modelId) {
			if (isGatewayModel({ id: modelId })) return;
			const { models } = await this.backendModels({ backend, workspaceId });
			if (models.some((model) => model.id === modelId && isGatewayModel(model))) return;
		}
		throw new OpError("forbidden", PYSTINO_ONLY_REFUSAL);
	}

	/** The computer offers other providers' models and the administrator does not allow them. */
	async runsOwnModels(): Promise<boolean> {
		return (
			registry.get(this.deviceId)?.policy.allowFreeModels === true && !(await ownModelsAllowed())
		);
	}

	sessionList(args: { workspaceId?: string; includeArchived?: boolean } = {}): Promise<{
		sessions: Session[];
		complete?: boolean;
		fromMemory?: boolean;
		unlisted?: string[];
	}> {
		return this.call("session.list", args);
	}
	sessionGet(args: { sessionId: string }): Promise<{ session: Session }> {
		return this.call("session.get", args);
	}
	sessionCreate(args: {
		workspaceId: string;
		backend?: string;
		title?: string;
		modeId?: string;
		modelId?: string;
	}): Promise<{ session: Session }> {
		return this.announced(this.call("session.create", args));
	}
	/** An ACP engine sends no event for a session made here, so the event feed is told. */
	private async announced(answer: Promise<{ session: Session }>): Promise<{ session: Session }> {
		const made = await answer;
		agentFeedSession(this.deviceId, made.session);
		return made;
	}
	sessionPrompt(args: {
		sessionId: string;
		text: string;
		clientMessageId?: string;
		attachments?: Array<{ type: "file"; mime: string; filename: string; url: string }>;
		force?: boolean;
	}): Promise<Record<string, never>> {
		return this.autoMapFirst(args.sessionId)
			.then(() => this.requirePystinoModel(args.sessionId))
			.then(() => this.call("session.prompt", args));
	}
	sessionCancel(args: { sessionId: string; background?: boolean }): Promise<Record<string, never>> {
		return this.call("session.cancel", args);
	}
	/** A native copy of the session up to the turn ending with `messageId` (capability `fork`). */
	sessionFork(args: {
		sessionId: string;
		messageId?: string;
		title?: string;
	}): Promise<{ session: Session }> {
		return this.announced(this.call("session.fork", args));
	}
	/** Withdraw a follow-up still waiting for the running turn to end (capability `queue`). */
	sessionDequeue(args: { sessionId: string; id: string }): Promise<Record<string, never>> {
		return this.call("session.dequeue", args);
	}
	sessionRename(args: { sessionId: string; title: string }): Promise<{ session: Session }> {
		return this.call("session.rename", args);
	}
	sessionArchive(args: { sessionId: string }): Promise<Record<string, never>> {
		return this.call("session.archive", args);
	}
	sessionDelete(args: { sessionId: string }): Promise<Record<string, never>> {
		return this.call("session.delete", args);
	}
	sessionSetMode(args: { sessionId: string; modeId: string }): Promise<{ session: Session }> {
		return this.call("session.setMode", args);
	}
	sessionSetModel(args: { sessionId: string; modelId: string }): Promise<{ session: Session }> {
		return this.call("session.setModel", args);
	}
	/**
	 * The session's blanket Deny / Ask / Allow. Answers `invalid` for a
	 * subagent's id (it follows its root) and `not_found` for an unknown one.
	 */
	sessionSetPermissionMode(args: {
		sessionId: string;
		mode: "deny" | "ask" | "allow";
		/** ADR 0109: with `ask`, the per-class map that makes the session Auto. */
		autoClasses?: AutoClasses;
		/** Change the map only on a session still on Auto (an older galopin ignores it). */
		onlyIfAuto?: boolean;
	}): Promise<Record<string, never>> {
		const autoClasses = autoClassesForMachine(this.deviceId, args.autoClasses);
		const sent = this.call<Record<string, never>>("session.setPermissionMode", {
			...args,
			...(autoClasses ? { autoClasses } : {}),
		});
		if (!autoClasses || args.onlyIfAuto) return sent;
		// The map was read before it went: a setting saved in between is applied now.
		return sent.then(async (result) => {
			const userId = registry.get(this.deviceId)?.principal.userId;
			if (userId) {
				const { settleAutoMap } = await import("#lib/server/review/resend.ts");
				await settleAutoMap(userId, this, args.sessionId, autoClasses);
			}
			return result;
		});
	}

	/** Before anything that starts a turn: a session on Auto gets the current map first, and the
	 * turn does not start when it cannot (`ensureAutoMap`). */
	private async autoMapFirst(sessionId: string): Promise<void> {
		const userId = registry.get(this.deviceId)?.principal.userId;
		if (!userId) return; // the op that follows says what is wrong
		const { ensureAutoMap } = await import("#lib/server/review/resend.ts");
		try {
			await ensureAutoMap(userId, this, sessionId);
		} catch (err) {
			// The op never left: whoever words the failure can say nothing was sent.
			if (err instanceof Error) Object.assign(err, { notSent: true });
			throw err;
		}
	}
	permissionReply(args: {
		sessionId: string;
		requestId: string;
		decision: "once" | "always" | "reject";
		message?: string;
		/** Who gave the answer (PROTOCOL.md §6); a `review-model` answer must be `once`. */
		actor?:
			| { kind: "user" }
			| { kind: "review-model"; modelId: string; reason?: string }
			| { kind: "rule"; reason?: string };
	}): Promise<{ alreadyResolved?: boolean }> {
		return this.call("permission.reply", args);
	}
	/**
	 * The effective opencode rules for one session's agent, its mode, its
	 * exceptions and the ceiling — a READ.
	 */
	permissionRules(args: { sessionId: string }): Promise<unknown> {
		return this.call("permission.rules", args);
	}
	/**
	 * Forget one exception (an "Always allow") so that command asks again.
	 * Tighten-only by construction: it can only remove an allowance, and
	 * galopin audits it.
	 */
	permissionSavedRemove(args: { id: string; sessionId: string }): Promise<Record<string, never>> {
		return this.call("permission.saved.remove", args);
	}
	questionReply(args: {
		sessionId: string;
		requestId: string;
		decision: "answer" | "reject";
		answers?: string[][];
	}): Promise<Record<string, never>> {
		return this.call("question.reply", args);
	}
	/**
	 * Every pending permission and question on this machine, with the
	 * session context the Needs-you inbox renders and deep-links from —
	 * the inbox's one round trip per machine (PROTOCOL.md `permissions.pending`).
	 * A read of live machine state, never a queue: answering uses the
	 * existing reply ops, whose events clear the ask everywhere.
	 */
	permissionsPending(): Promise<{
		permissions: import("#lib/types/machineProtocol.ts").PendingPermission[];
		questions: import("#lib/types/machineProtocol.ts").PendingQuestion[];
		complete?: boolean;
	}> {
		return this.call("permissions.pending", {});
	}
	sessionSync(args: {
		sessionId: string;
		epoch?: string;
		afterSeq?: number;
		/** History paging (§6): the snapshot then holds only the newest
		 * `limit` messages plus `hasMore`/`before`. A machine older than
		 * the field ignores it and answers the whole snapshot. */
		limit?: number;
	}): Promise<SyncResult> {
		return this.call("session.sync", args);
	}
	/** One older page of a session's transcript (§6 session.history) —
	 * messages only, no permissions/questions/status. Capability
	 * `historyPaging`; anything else answers `unsupported`. */
	sessionHistory(args: { sessionId: string; before: string; limit: number }): Promise<HistoryPage> {
		return this.call("session.history", args);
	}
	sessionDiff(args: { sessionId: string }): Promise<{ files: FileDiff[] }> {
		return this.call("session.diff", args);
	}
	/** What the agent changed in one turn (§6 session.changes); capability
	 * `sessionChanges`, anything else answers `unsupported`. The raw answer: the route
	 * parses it with `sessionChangesResultSchema`. */
	sessionChanges(args: { sessionId: string; messageId?: string }): Promise<unknown> {
		return this.call("session.changes", args);
	}
	sessionChildren(args: { sessionId: string }): Promise<{ sessions: Session[] }> {
		return this.call("session.children", args);
	}
	/** The explorer's read-only file ops (§9.3); machine ops, no backend. */
	filesList(args: {
		workspaceId: string;
		path: string;
		ignored?: boolean;
	}): Promise<FilesListResult> {
		return this.call("files.list", args);
	}
	filesStat(args: { workspaceId: string; path: string }): Promise<{ entry: FileEntry }> {
		return this.call("files.stat", args);
	}
	filesRead(args: {
		workspaceId: string;
		path: string;
		offset?: number;
		length?: number;
		as?: "text" | "base64";
	}): Promise<FilesReadResult> {
		return this.call("files.read", args);
	}
	filesStatus(args: { workspaceId: string }): Promise<FilesStatusResult> {
		return this.call("files.status", args);
	}
	/** Quick open (§9.3, ADR 0135). Capability `fileSearch`. */
	filesFind(args: {
		workspaceId: string;
		query: string;
		limit?: number;
	}): Promise<FilesFindResult> {
		return this.call("files.find", args);
	}
	/** Search in files (§9.3, ADR 0135). Capability `fileSearch`. */
	filesGrep(args: {
		workspaceId: string;
		pattern: string;
		regex?: boolean;
		caseSensitive?: boolean;
		glob?: string;
		limit?: number;
	}): Promise<FilesGrepResult> {
		return this.call("files.grep", args);
	}
	/** A 60 s lease on the folders of `paths`; pass `watchId` to renew. Capability `fileWatch`. */
	filesWatch(args: {
		workspaceId: string;
		paths: string[];
		watchId?: string;
	}): Promise<FilesWatchResult> {
		return this.call("files.watch", args);
	}
	filesUnwatch(args: { watchId: string }): Promise<Record<string, never>> {
		return this.call("files.unwatch", args);
	}
	/** The small git panel (§9.3, ADR 0135). Capability `git`. Reads need `files`;
	 * stage, unstage, commit and branch create/switch need `fileWrite` too. */
	gitStatus(args: { workspaceId: string }): Promise<GitStatusResult> {
		return this.call("git.status", args);
	}
	gitDiff(args: { workspaceId: string; path: string; staged?: boolean }): Promise<GitDiffResult> {
		return this.call("git.diff", args);
	}
	gitStage(args: { workspaceId: string; paths: string[] }): Promise<Record<string, never>> {
		return this.call("git.stage", args);
	}
	gitUnstage(args: { workspaceId: string; paths: string[] }): Promise<Record<string, never>> {
		return this.call("git.unstage", args);
	}
	gitCommit(args: { workspaceId: string; message: string }): Promise<GitCommitResult> {
		return this.call("git.commit", args);
	}
	gitBranch(args: {
		workspaceId: string;
		action?: "list" | "create" | "switch";
		name?: string;
	}): Promise<GitBranchResult> {
		return this.call("git.branch", args);
	}
	/** The editor's save (§9.3): atomic, at most 1 MiB, and only while the file
	 * is still at `baseRevision` (`null`: must not exist yet). A mismatch is a
	 * `conflict` whose `details.revision` is what is on disk now. */
	filesWrite(args: {
		workspaceId: string;
		path: string;
		content: string;
		encoding: "utf-8" | "base64";
		baseRevision: string | null;
	}): Promise<{ entry: FileEntry }> {
		return this.call("files.write", args);
	}
	/** ADR 0152, §9.3 `files.push`: upload one file of the workspace to Cerea's transfer endpoint
	 * with the upload ticket; answers the digest, size and revision galopin read. Capability `fileTransfer`. */
	filesPush(args: {
		workspaceId: string;
		path: string;
		ticket: string;
		maxBytes: number;
		bundled?: boolean;
	}): Promise<{ sha256: string; size: number; revision: string }> {
		return this.call("files.push", args);
	}
	/** ADR 0152, §9.3 `files.pull`: download a blob with the download ticket and write it to a path,
	 * only while the file is still at `ifRevision` (`null`: must not exist), else `conflict`. */
	filesPull(args: {
		workspaceId: string;
		path: string;
		ticket: string;
		sha256: string;
		size: number;
		ifRevision: string | null;
	}): Promise<{ entry: FileEntry; sha256: string; size: number }> {
		return this.call("files.pull", args);
	}
	/** The change review's delete of one file (§9.3 files.delete), against its revision. */
	filesDelete(args: { workspaceId: string; path: string; baseRevision: string }): Promise<unknown> {
		return this.call("files.delete", args);
	}
	/** The file browser's download (§9.3): up to 1 MiB of raw bytes of any file
	 * from `offset`, as base64 in `content`; `size` is the whole file (refused
	 * over 500 MiB) and `eof` ends the loop. */
	filesDownload(args: {
		workspaceId: string;
		path: string;
		offset: number;
		length?: number;
	}): Promise<FilesReadResult> {
		return this.call("files.download", args);
	}
	/** One chunk of a file staged for the browser's file fields (§10.7): the first (offset 0)
	 * opens the stage, later ones continue in order, the one that reaches `size` closes it if the
	 * bytes hash to `sha256` and answers the absolute `path`. Capability `browserStage`. */
	browserStage(args: {
		id: string;
		name: string;
		size: number;
		sha256: string;
		offset: number;
		data: string;
	}): Promise<{ received: number; complete: boolean; path?: string }> {
		return this.call("browser.stage", args);
	}
	/** Copies a file of a shared folder of this computer into a new stage (§10.7); no bytes cross the
	 * link. The same checks as the explorer of the shared folders. Capability `browserStage`. */
	browserStageShared(args: {
		id: string;
		path: string;
	}): Promise<{ received: number; complete: boolean; path?: string }> {
		return this.call("browser.stageShared", args);
	}
	/** Removes a stage's folder and file; an unknown id is not an error. */
	browserUnstage(args: { id: string }): Promise<{ removed: boolean }> {
		return this.call("browser.unstage", args);
	}
	/** The chunked upload (§9.3): begin names the file under `dir` (`path` may hold
	 * "/", the folders made when `mkdirs`) and its size (up to 200 MiB); chunks
	 * follow in order; commit renames the temp file into place. An existing
	 * file is a `conflict` unless `overwrite`. */
	filesUploadBegin(args: {
		workspaceId: string;
		dir: string;
		path: string;
		size: number;
		overwrite: boolean;
		mkdirs: boolean;
	}): Promise<{ uploadId: string }> {
		return this.call("files.upload.begin", args);
	}
	filesUploadChunk(args: {
		uploadId: string;
		offset: number;
		content: string;
	}): Promise<{ received: number }> {
		return this.call("files.upload.chunk", args);
	}
	filesUploadCommit(args: { uploadId: string }): Promise<{ entry: FileEntry }> {
		return this.call("files.upload.commit", args);
	}
	filesUploadAbort(args: { uploadId: string }): Promise<Record<string, never>> {
		return this.call("files.upload.abort", args);
	}
	/** The folder download (§9.3): begin pre-walks the folder against the caps and
	 * starts the zip; read answers its next bytes in order; abort drops it. */
	filesZipBegin(args: { workspaceId: string; path: string }): Promise<{
		zipId: string;
		name: string;
		files: number;
		bytes: number;
		skipped: number;
	}> {
		return this.call("files.zip.begin", args);
	}
	filesZipRead(args: {
		zipId: string;
		length?: number;
	}): Promise<{ length: number; eof: boolean; content: string }> {
		return this.call("files.zip.read", args);
	}
	filesZipAbort(args: { zipId: string }): Promise<Record<string, never>> {
		return this.call("files.zip.abort", args);
	}
	/** The terminal's machine ops (§9.3); like files.*, forbidden outright
	 * when the machine's own policy denies terminals (checked machine-side
	 * before any of these run — the forwarder checks first too, §6.1). */
	terminalList(args: { workspaceId?: string } = {}): Promise<{ terminals: Terminal[] }> {
		return this.call("terminal.list", args);
	}
	terminalOpen(args: {
		workspaceId: string;
		cwd?: string;
		cols: number;
		rows: number;
		title?: string;
	}): Promise<{ terminal: Terminal }> {
		return this.call("terminal.open", args);
	}
	terminalAttach(args: {
		terminalId: string;
		channel: string;
		from?: number;
	}): Promise<TerminalAttachResult> {
		return this.call("terminal.attach", args);
	}
	terminalDetach(args: { terminalId: string; channel: string }): Promise<Record<string, never>> {
		return this.call("terminal.detach", args);
	}
	terminalResize(args: {
		terminalId: string;
		cols: number;
		rows: number;
		claim?: boolean;
	}): Promise<{ applied: boolean }> {
		return this.call("terminal.resize", args);
	}
	terminalRename(args: { terminalId: string; title: string }): Promise<{ terminal: Terminal }> {
		return this.call("terminal.rename", args);
	}
	terminalClose(args: { terminalId: string; force?: boolean }): Promise<Record<string, never>> {
		return this.call("terminal.close", args);
	}
	/** The thinking effort sent with this session's prompts (capability `efforts`). */
	sessionSetEffort(args: {
		sessionId: string;
		effort: string | null;
	}): Promise<{ session: Session }> {
		return this.call("session.setEffort", args);
	}
	/** A request that rewrites a session's history: whatever the answer, unless it was refused
	 * outright or never sent, a partial or unanswered one may have rewritten it, so open streams read
	 * again. */
	private async rewrite(
		op: "session.revert" | "session.unrevert",
		args: { sessionId: string; messageId?: string }
	): Promise<Record<string, never>> {
		const ring = () => ringReverted(this.deviceId, args.sessionId);
		let refused = false;
		try {
			return await this.call<Record<string, never>>(op, args, ring);
		} catch (err) {
			refused =
				err instanceof OpError &&
				(["invalid", "unsupported", "not_found", "forbidden"].includes(err.code) ||
					err.details?.notConnected === true);
			throw err;
		} finally {
			if (!refused) ring();
		}
	}
	/** Roll back to just before a user message (capability `revert`). */
	sessionRevert(args: { sessionId: string; messageId: string }): Promise<Record<string, never>> {
		return this.rewrite("session.revert", args);
	}
	/** The files a revert to that message would restore, relative to the workspace (capability
	 * `revertPreview`). Changes nothing. */
	sessionRevertPreview(args: {
		sessionId: string;
		messageId: string;
	}): Promise<{ files: string[] }> {
		return this.call("session.revertPreview", args);
	}
	/** Undo the last rollback, before any new prompt. */
	sessionUnrevert(args: { sessionId: string }): Promise<Record<string, never>> {
		return this.rewrite("session.unrevert", args);
	}
	sessionCompact(args: { sessionId: string; force?: boolean }): Promise<Record<string, never>> {
		return this.requirePystinoModel(args.sessionId).then(() => this.call("session.compact", args));
	}
	/** One image a tool part listed (§6 session.attachment): base64 `data`,
	 * the machine's claimed `mime` (never trusted — the route checks the bytes). */
	sessionAttachment(args: {
		sessionId: string;
		sha256: string;
	}): Promise<{ mime: string; data: string }> {
		return this.call("session.attachment", args);
	}
	backendModes(args: { backend?: string; workspaceId?: string } = {}): Promise<{ modes: Mode[] }> {
		return this.call("backend.modes", args);
	}
	backendModels(
		args: { backend?: string; workspaceId?: string } = {}
	): Promise<{ models: Model[]; hidden?: number }> {
		return this.call("backend.models", args);
	}
	/** The agents galopin found (capability `agents`): `unsupported` from an older one. */
	agentsList(): Promise<unknown> {
		return this.call("agents.list", {});
	}
	/** Which agent sessions use when none is named; galopin says so again in a new hello. */
	agentsSetDefault(args: { engine: string }): Promise<unknown> {
		return this.call("agents.setDefault", args);
	}
	agentsSetSetup(args: { engine: string; setup: "cerea" | "own" }): Promise<unknown> {
		return this.call("agents.setSetup", args);
	}
	agentsTools(args: { engine: string; install: boolean }): Promise<unknown> {
		return this.call("agents.tools", args);
	}
	/** This machine's delegate profiles (PROTOCOL.md §6 "Delegate profiles",
	 * capability `delegateProfiles`): `unsupported` from a galopin that predates it. */
	profilesList(): Promise<unknown> {
		return this.call("profiles.list", {});
	}
	/** Replace the whole set; the machine validates (names, count, models it
	 * offers, the default) and answers the stored set. */
	profilesSet(args: {
		default: string | null;
		profiles: Record<string, { model: string; engine?: string }>;
	}): Promise<unknown> {
		return this.call("profiles.set", args);
	}
	/** Ask galopin to upgrade itself in place (§6 `machine.upgrade`): `{started: true}` once the
	 * installer has detached. `forbidden` when this galopin cannot (or the owner opted out),
	 * `unsupported` from a galopin that predates it. */
	machineUpgrade(): Promise<{ started: boolean }> {
		return this.call("machine.upgrade", {});
	}
	/** The machine's MCP servers (PROTOCOL.md §10.3). `unsupported` from a machine without
	 * an `mcp.json`. */
	async mcpList(): Promise<McpServer[]> {
		if (this.browser()) return browserServerList();
		return parseMcpList(await this.call("mcp.list", {}));
	}
	/** A new channel to one of the machine's servers (§10.3). `not_found`, `forbidden` (disabled,
	 * invalid, needs sign-in) and `unavailable` carry the machine's reason. */
	async mcpOpen(server: string): Promise<{ channelId: string }> {
		const state = this.browser();
		if (state) {
			if (server !== PLAYWRIGHT_BROWSER_SERVER) {
				throw new OpError("not_found", "A browser only offers its browser.");
			}
			return openBrowserChannel({
				deviceId: this.deviceId,
				userId: state.principal.userId.toString(),
				link: {
					connection: state,
					send: (frame) => state.ws.send(JSON.stringify(frame)),
					bufferedAmount: () => state.ws.bufferedAmount,
				},
				sink: (channelId, event) => deliverMcpEvent(state, channelId, event),
			});
		}
		const parsed = mcpOpenResultSchema.safeParse(await this.call("mcp.open", { server }));
		if (!parsed.success)
			throw new OpError("backend", "The machine answered mcp.open without a channel.");
		return parsed.data;
	}
	mcpClose(channelId: string): Promise<Record<string, never>> {
		if (this.browser()) {
			closeBrowserChannel(this.deviceId, channelId);
			return Promise.resolve({});
		}
		return this.call("mcp.close", { channelId });
	}
	/** Start a local http server's OAuth sign-in (§10.5); the tokens stay on the machine. */
	async mcpLogin(args: {
		server: string;
		redirectUri: string;
	}): Promise<{ authorizationUrl: string }> {
		const parsed = mcpLoginResultSchema.safeParse(await this.call("mcp.login", args));
		if (!parsed.success) {
			throw new OpError("backend", "The machine answered mcp.login without an authorization URL.");
		}
		return parsed.data;
	}
	mcpLoginComplete(args: {
		server: string;
		code: string;
		state: string;
	}): Promise<Record<string, never>> {
		return this.call("mcp.loginComplete", args);
	}
	/** The workspace's slash commands (PROTOCOL.md §6 backend.commands):
	 * origins, shell facts and template hashes — never a template. */
	backendCommands(args: {
		backend?: string;
		workspaceId?: string;
		sessionId?: string;
	}): Promise<{ commands: Command[] }> {
		return this.call("backend.commands", args);
	}
	/** Run one slash command in a session (PROTOCOL.md §6
	 * session.command): accepted at once, the turn streams as events. The
	 * machine's gates answer not_found / conflict / forbidden / invalid. */
	sessionCommand(args: {
		sessionId: string;
		name: string;
		arguments: string;
		clientMessageId?: string;
		attachments?: Array<{ type: "file"; mime: string; filename: string; url: string }>;
		templateHash?: string;
		force?: boolean;
	}): Promise<Record<string, never>> {
		return this.autoMapFirst(args.sessionId)
			.then(() => this.requirePystinoModel(args.sessionId))
			.then(() => this.call("session.command", args));
	}
}

/**
 * Route one MCP channel's traffic (§10.3) to `listener`: every JSON-RPC message the machine
 * sends on it, then one `closed` when the machine ends it or the link drops. Returns the
 * unregister. Called by the transport right after `mcp.open` answers. A machine that is no
 * longer connected by then closes the channel at once, so the caller fails instead of waiting.
 */
export function registerMcpChannel(
	deviceId: string,
	channelId: string,
	listener: (event: McpChannelEvent) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) {
		queueMicrotask(() =>
			listener({ kind: "closed", reason: "closed", detail: "This machine is not connected." })
		);
		return () => {};
	}
	state.mcpChannels.set(channelId, listener);
	// What the machine sent for this channel before the open's answer was read: the answer and
	// the frames behind it can arrive in one read, and the code that registers runs only after
	// the frames of that read have all been handled. Without this a frame (a server's first
	// message, or the channel's `closed`) was dropped, and the client waited for it.
	const early = state.mcpEarly.get(channelId);
	if (early) {
		state.mcpEarly.delete(channelId);
		queueMicrotask(() => {
			for (const event of early.events) {
				if (state.mcpChannels.get(channelId) !== listener) return;
				listener(event);
			}
		});
	}
	return () => {
		if (state.mcpChannels.get(channelId) === listener) state.mcpChannels.delete(channelId);
	};
}

/** Send one JSON-RPC message on an open channel (C→M `mcp` frame). Throws `unavailable`
 * when the machine is not connected or the socket refuses it. */
export function sendMcpMessage(deviceId: string, channelId: string, message: unknown): void {
	const state = registry.get(deviceId);
	if (!state) throw notConnected("This machine is not connected.");
	if (isBrowserConnection(state)) {
		sendBrowserMessage(deviceId, channelId, message);
		return;
	}
	try {
		state.ws.send(JSON.stringify({ type: "mcp", channelId, message }));
	} catch (err) {
		throw new OpError("unavailable", err instanceof Error ? err.message : String(err));
	}
}

/** Fan out one session's normalized events to whoever is watching (the SSE
 * bridge, one listener per open browser tab). Returns an unsubscribe. */
export function subscribeSessionEvents(
	deviceId: string,
	sessionId: string,
	listener: (envelope: Envelope) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) return () => {};
	let set = state.listeners.get(sessionId);
	if (!set) {
		set = new Set();
		state.listeners.set(sessionId, set);
	}
	set.add(listener);
	return () => {
		set?.delete(listener);
	};
}

/** Fan out a whole session tree's normalized events: the listener on a
 * root session id receives the root's own envelopes plus every
 * descendant's (matched on `rootSessionId`, falling back to `sessionId`
 * for machines that predate the field). The SSE bridge subscribes this
 * way, so a subagent's approval or question reaches the parent's view
 * mid-turn instead of hanging until the next roster poll. Returns an
 * unsubscribe. */
export function subscribeSessionTree(
	deviceId: string,
	rootSessionId: string,
	listener: (envelope: Envelope) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) return () => {};
	let set = state.rootListeners.get(rootSessionId);
	if (!set) {
		set = new Set();
		state.rootListeners.set(rootSessionId, set);
	}
	set.add(listener);
	return () => {
		set?.delete(listener);
	};
}

/**
 * Registers where `term.output` binary frames on `channel` go (§9.2): the
 * browser terminal relay calls this right after a successful
 * `terminal.attach`, using the same channel id it passed as `args.channel`.
 * Returns an unregister, called on detach/close. A no-op (never throws) if
 * the machine is offline by the time this runs — the relay's own
 * `terminalAttach` call would already have failed first.
 */
export function registerTerminalChannel(
	deviceId: string,
	channel: string,
	onOutput: (offset: number, payload: Buffer) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) return () => {};
	state.terminalChannels.set(channel, onOutput);
	return () => {
		if (registry.get(deviceId) === state) state.terminalChannels.delete(channel);
	};
}

/** Watchers of one terminal's lossy notices (§9.5): exit, title, state. */
export function subscribeTerminalNotices(
	deviceId: string,
	terminalId: string,
	listener: (notice: Notice) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) return () => {};
	let set = state.terminalNoticeListeners.get(terminalId);
	if (!set) {
		set = new Set();
		state.terminalNoticeListeners.set(terminalId, set);
	}
	set.add(listener);
	return () => {
		set?.delete(listener);
	};
}

/** Watchers of one workspace's `files.changed` notices (§9.5). They live with
 * the connection: when the machine link drops they are gone, and the caller
 * learns it from `subscribeDeviceConnection`. */
export function subscribeWorkspaceNotices(
	deviceId: string,
	workspaceId: string,
	listener: (notice: Notice) => void
): () => void {
	const state = registry.get(deviceId);
	if (!state) return () => {};
	let set = state.workspaceNoticeListeners.get(workspaceId);
	if (!set) {
		set = new Set();
		state.workspaceNoticeListeners.set(workspaceId, set);
	}
	set.add(listener);
	return () => {
		set?.delete(listener);
	};
}

/** Relays browser keystrokes to the machine on `channel` (§9.2, C→M
 * term.input). `offset` is always 0 on input frames per the wire format.
 * Returns false if the machine is offline or the send failed — the caller
 * (the browser relay) treats that as "machine offline" rather than a hard
 * error, since a machine-link drop is meant to be survivable. */
export function sendTerminalInput(deviceId: string, channel: string, payload: Buffer): boolean {
	const state = registry.get(deviceId);
	if (!state) return false;
	try {
		state.ws.send(encodeBinaryFrame({ kind: BIN_TERM_INPUT, channel, offset: 0, payload }));
		return true;
	} catch {
		return false;
	}
}

/** Relays a browser ack to the machine on `channel` (§9.2, C→M term.ack):
 * "the viewer has consumed output up to (excluding) this offset" — this is
 * the credit that keeps the machine reading the PTY (§9.2 flow control). */
export function sendTerminalAck(deviceId: string, channel: string, offset: number): boolean {
	const state = registry.get(deviceId);
	if (!state) return false;
	try {
		state.ws.send(
			encodeBinaryFrame({ kind: BIN_TERM_ACK, channel, offset, payload: Buffer.alloc(0) })
		);
		return true;
	} catch {
		return false;
	}
}

function touchDeviceRow(deviceId: string, patch: Partial<CodeDevice>): void {
	void collections.codeDevices
		.updateOne({ _id: new ObjectId(deviceId) }, { $set: { ...patch, updatedAt: new Date() } })
		.catch((err) => logger.warn({ err, deviceId }, "machine link: device row update failed"));
}

function isCallShaped(raw: unknown): raw is { type: "call"; id: string } {
	const frame = raw as { type?: unknown; id?: unknown } | null;
	return frame?.type === "call" && typeof frame.id === "string" && frame.id.length <= 128;
}

function sendCallRes(state: ConnectionState, res: CallResFrame): void {
	if (registry.get(state.deviceId) !== state) return; // the link was replaced or closed
	try {
		state.ws.send(JSON.stringify(res));
	} catch (err) {
		logger.warn({ err, deviceId: state.deviceId }, "machine link: failed to answer a call");
	}
}

/**
 * The connection's whole lifecycle, from the first frame after upgrade to
 * its close. Called once per accepted WebSocket, after `machineAuth` has
 * already validated the bearer (pre-upgrade, spec §3).
 */
export function acceptMachineConnection(
	ws: WebSocket,
	_req: IncomingMessage,
	principal: MachinePrincipal,
	token: string,
	/** The endpoint: the browser extension's (§10.9) or galopin's. */
	endpoint: "machine" | "browser" = "machine"
): void {
	let helloReceived = false;
	const helloTimer = setTimeout(() => {
		if (!helloReceived) {
			try {
				ws.close(4000, "expected a hello frame");
			} catch {
				/* already gone */
			}
		}
	}, HELLO_TIMEOUT_MS);

	let state: ConnectionState | null = null;

	ws.on("message", (raw: Buffer | string, isBinary: boolean) => {
		// Binary frames carry terminal stream bytes only (§9.2), sent only on
		// a channel Cerea itself opened with terminal.attach — an old machine
		// or a peer that never attaches never sends one. Routed by channel id
		// straight to whichever browser relay registered it; a stray or
		// evicted channel drops the frame silently (never a per-frame log, R6).
		if (isBinary) {
			if (!state || !Buffer.isBuffer(raw)) return;
			const frame = decodeBinaryFrame(raw);
			if (!frame || frame.kind !== BIN_TERM_OUTPUT) return; // only M→C kind is meaningful here
			const onOutput = state.terminalChannels.get(frame.channel);
			onOutput?.(frame.offset, frame.payload);
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString());
		} catch {
			return; // malformed JSON: ignored, not fatal (forward-compat rule)
		}
		// §10.9: a browser sends no policy (it has none) and no credential state; read as empty.
		const hello = parsed as Record<string, unknown> | null;
		if (endpoint === "browser" && !helloReceived && hello?.type === "hello") {
			hello.policy ??= { workspaceRoots: [], allowFreeModels: false };
			hello.credential ??= { state: "ok" };
		}
		const frame = parseMachineFrame(parsed);
		if (!frame && state && isCallShaped(parsed)) {
			// A call that fails validation still gets an answer, so the machine's
			// tool says why at once instead of after its 20 s timeout.
			sendCallRes(state, {
				type: "callres",
				id: parsed.id,
				ok: false,
				error: { code: "invalid", message: "The call frame did not match the protocol." },
			});
			return;
		}
		if (!frame) {
			// Dropping unknown frames is the forward-compat rule, but a first frame
			// that claims to be a hello and fails validation is a contract break
			// that would otherwise surface only as a 4000 close after the timer.
			if (!helloReceived && (parsed as { type?: unknown } | null)?.type === "hello") {
				logger.warn({ machineId: principal.machineId }, "machine link: hello failed validation");
				ws.close(4000, "the hello frame did not match the protocol");
			}
			return;
		}

		if (!helloReceived) {
			if (frame.type !== "hello") {
				ws.close(4000, "expected hello as the first frame");
				return;
			}
			helloReceived = true;
			clearTimeout(helloTimer);
			// §10.9: `browserPipe` is accepted only on the browser endpoint, which accepts nothing
			// else; a browser is a connectors machine with no coding agent.
			const piped = frame.machine?.capabilities?.browserPipe === true;
			if (
				piped !== (endpoint === "browser") ||
				(piped && (machineMode(frame.machine) !== "connectors" || frame.backends.length > 0))
			) {
				ws.close(4000, "this hello does not belong on this endpoint");
				return;
			}
			void onHello(ws, principal, frame, token).then(
				(created) => {
					state = created;
				},
				(err) => {
					logger.error({ err, machineId: principal.machineId }, "machine link: hello failed");
					ws.close(1011, "could not register this machine");
				}
			);
			return;
		}

		if (!state) return; // hello still being processed; frames before that are dropped
		switch (frame.type) {
			case "ping": {
				if (endpoint === "browser") ws.send(JSON.stringify({ type: "pong" }));
				return;
			}
			case "browser": {
				if (endpoint === "browser") handleBrowserFrame(state.deviceId, frame);
				return;
			}
			case "res": {
				const pending = state.pending.get(frame.id);
				if (!pending) return;
				clearTimeout(pending.timer);
				state.pending.delete(frame.id);
				if (frame.ok) pending.resolve(frame.result);
				else if (frame.error.code === "open_elsewhere") pending.reject(openElsewhere(frame.error));
				else
					pending.reject(new OpError(frame.error.code, frame.error.message, frame.error.details));
				return;
			}
			case "event": {
				// A machine that predates `rootSessionId` tags nothing: the
				// envelope then roots at its own session, i.e. only direct
				// watchers fire — the same behaviour as before the field.
				const root = frame.rootSessionId ?? frame.sessionId;
				const listeners = state.listeners.get(frame.sessionId);
				// Tree watchers of the root, and of the session itself: a
				// subagent's own view subscribes as a tree too, and its
				// envelopes are rooted at the parent, not at the subagent.
				const treeListeners = new Set([
					...(state.rootListeners.get(root) ?? []),
					...(root !== frame.sessionId ? (state.rootListeners.get(frame.sessionId) ?? []) : []),
				]);
				const envelope: Envelope = {
					sessionId: frame.sessionId,
					epoch: frame.epoch,
					seq: frame.seq,
					rootSessionId: root,
					event: frame.event,
				};
				// Before the "nobody is watching" return below: the person who
				// most needs a push is the one with no tab open.
				const owner = state;
				// An unconfirmed machine's events start nothing here: no reviewer run, no token
				// minted, no push (its own agent already refuses every op until it is paired).
				if (owner.status === "paired" && owner.mode !== "connectors") {
					safely(() => observeMachineEvent(owner.principal.userId, owner.deviceId, envelope));
					safely(() => agentFeedEvent(owner.deviceId, envelope));
				}
				if ((!listeners || listeners.size === 0) && treeListeners.size === 0) return;
				if (listeners) for (const listener of listeners) listener(envelope);
				for (const listener of treeListeners) listener(envelope);
				return;
			}
			case "call": {
				const current = state;
				void handleMachineCall(current.deviceId, frame).then((res) => sendCallRes(current, res));
				return;
			}
			case "mcp": {
				// Traffic of one channel (§10.3). A frame for a channel nobody listens on (closed
				// on our side meanwhile) is dropped: the machine already closed or will close it.
				const event: McpChannelEvent | null = frame.closed
					? {
							kind: "closed",
							reason: (frame.closed.reason as McpClosedReason) ?? "closed",
							detail: frame.closed.detail ?? null,
						}
					: frame.message !== undefined
						? { kind: "message", message: frame.message }
						: null;
				if (!event) return;
				// A browser's channels are Cerea's own (§10.9): it has no `mcp` frames to send.
				if (endpoint === "browser") return;
				deliverMcpEvent(state, frame.channelId, event);
				return;
			}
			case "credential": {
				touchDeviceRow(state.deviceId, { credentialState: frame.state });
				return;
			}
			case "notice": {
				// Machine-level and lossy (§9.5): no epoch or seq, no replay.
				// Terminal-scoped notices go to the terminal's watchers, workspace-
				// scoped ones (files.changed, ADR 0135) to the file explorer's.
				const terminalId = frame.scope.terminalId;
				const workspaceId = frame.scope.workspaceId;
				const listeners = terminalId
					? state.terminalNoticeListeners.get(terminalId)
					: workspaceId
						? state.workspaceNoticeListeners.get(workspaceId)
						: undefined;
				if (!listeners) return;
				for (const listener of listeners) listener(frame.event);
				return;
			}
			case "auth": {
				void revalidateMachineAuth(frame.token, state.principal.sub, state.principal.machineId, {
					userId: state.principal.userId,
					cloud: endpoint !== "browser",
				})
					.then((validated) => {
						if (!state) return;
						state.principal = { ...state.principal, exp: validated.exp, iss: validated.iss };
						state.token = frame.token;
						scheduleAuthDeadline(state);
						if (
							registry.get(state.deviceId) === state &&
							!state.principal.cloudEnvironmentId &&
							!isBrowserConnection(state)
						) {
							void storeSignIn(new ObjectId(state.deviceId), frame.token);
						}
					})
					.catch((err) => {
						logger.warn({ err, deviceId: state?.deviceId }, "machine link: auth renewal rejected");
						if (state) closeConnection(state, 4401, "renewal token invalid");
					});
				return;
			}
			default:
				return;
		}
	});

	ws.on("pong", () => {
		if (state) state.lastPongAt = Date.now();
	});

	ws.on("close", () => {
		clearTimeout(helloTimer);
		if (state && registry.get(state.deviceId) === state) {
			if (state.authDeadline) clearTimeout(state.authDeadline);
			if (state.pingInterval) clearInterval(state.pingInterval);
			for (const pending of state.pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(new OpError("unavailable", "The machine link closed.", { linkLost: true }));
			}
			if (isBrowserConnection(state)) stopBrowserProcess(state.deviceId, state);
			closeMcpChannels(state, "The machine link closed.");
			registry.delete(state.deviceId);
			closeAgentFeed(state.deviceId);
			notifyConnectionChange(state.deviceId, false);
			ringComputers(state.principal.userId);
		}
	});

	ws.on("error", (err) => {
		logger.warn({ err }, "machine link: socket error");
	});
}

async function onHello(
	ws: WebSocket,
	principal: MachinePrincipal,
	hello: import("#lib/types/machineProtocol.ts").HelloFrame,
	token: string
): Promise<ConnectionState | null> {
	const helloMode = machineMode(hello.machine);
	const dropsAtStart = linkDropCount;
	// ADR 0161: while the person-key re-key is running a machine's row may sit under either key
	// (the old `ObjectId` or the person id), and a hello must never insert a second one beside it.
	// Both are looked up; a row under the new key wins; a revoked row under either stays revoked.
	// Outside the window these are `[principal.userId]` and `undefined`, the lookup it always was.
	const ownerKeysForHello = await ownerKeysForUserId(principal.userId);
	const helloRows = () =>
		collections.codeDevices
			.find({ userId: { $in: ownerKeysForHello }, machineId: principal.machineId } as never)
			.toArray();
	const rowOfHello = (rows: CodeDevice[]) =>
		rows.find((row) => typeof (row.userId as unknown) === "string") ?? rows[0] ?? null;
	// A computer the user switched coding agents off for is a connectors machine whatever its hello
	// says, so the gates below judge that mode: it needs `local_connectors`, not `code_agents`.
	const mode: MachineMode =
		helloMode === "agent" && rowOfHello(await helloRows())?.agentsOffAt ? "connectors" : helloMode;

	// The deployment's switches decide which kind of machine it serves: a connectors machine
	// needs LOCAL_CONNECTORS_ENABLED, a coding-agent machine CODE_AGENTS_ENABLED, each on its
	// own. 4404: the machine retries, nothing is revoked, so turning the switch on later brings
	// it in without a re-enroll.
	if (mode === "connectors" ? !localConnectorsEnabled() : !codeAgentsEnabled()) {
		const connectors = mode === "connectors";
		logger.info(
			{ machineId: principal.machineId, mode },
			"machine link: this kind of machine is not enabled on this deployment"
		);
		try {
			ws.close(
				4404,
				connectors
					? "local connectors are not enabled on this deployment"
					: "coding agents are not enabled on this deployment"
			);
		} catch {
			/* already gone */
		}
		return null;
	}

	// A browser extension is browser use: the browser's own switch applies to it as well.
	const isBrowser = hello.machine?.capabilities?.browserPipe === true;
	if (isBrowser && !browserEnabled()) {
		try {
			ws.close(4404, "browser use is not enabled on this deployment");
		} catch {
			/* already gone */
		}
		return null;
	}

	// The person's capability for this kind of machine. The pre-upgrade check could not know the
	// mode (it is only in the hello), so it is asked here, through the same `/v1/me` answer the
	// upgrade just cached. 4404, never a revoke: a group flag restores it without a re-enroll.
	const resolved = await resolveMachineUser(principal.sub, principal.exp, token).catch(() => null);
	if (resolved && !resolved.ok) {
		const code = resolved.code;
		try {
			ws.close(
				resolved.refused && (code === "agents_not_allowed" || code === "outside_access_groups")
					? 4404
					: 1013,
				resolved.message.slice(0, 120)
			);
		} catch {
			/* already gone */
		}
		return null;
	}
	if (resolved?.ok) {
		const refusal = machineCapabilityRefusal(resolved.capabilities, mode);
		if (refusal) {
			logger.info(
				{ machineId: principal.machineId, mode },
				"machine link: the account lacks the capability for this kind of machine"
			);
			try {
				ws.close(4404, refusal.slice(0, 120));
			} catch {
				/* already gone */
			}
			return null;
		}
	}

	const now = new Date();
	// Kept so that removing the computer can end its sign-in. It goes in the hello's own write, so
	// a removal cannot fall between the two.
	let signIn: CodeDevice["signIn"];
	if (!principal.cloudEnvironmentId && !isBrowser) {
		try {
			signIn = sealedSignIn(token);
		} catch (err) {
			logger.warn({ err }, "machine link: failed to keep the computer's sign-in");
		}
	}
	// What is stored and held as the machine: the effective mode, not the claimed one.
	const machine =
		mode === helloMode
			? hello.machine
			: { capabilities: {}, ...hello.machine, mode: "connectors" as const };
	// A connectors computer's hello uses up the one-time record the desktop app minted for it
	// (appPairing.ts). It decides nothing but how the row is labelled (`pairedVia`).
	const appExpected =
		!principal.cloudEnvironmentId && helloMode === "connectors" && !isBrowser
			? await consumeAppPairing(principal.userId, principal.machineId, now)
			: false;
	const selfPairedVia = isBrowser
		? ("extension" as const)
		: appExpected
			? ("app" as const)
			: ("hello" as const);

	// A coding-agent computer presenting a pairing code its user's own signed-in Cerea minted
	// (pairingCodes.ts) needs no Confirm. Any other code counts as none. Undefined until asked: a
	// hello that is refused does not use the code up, and a retried write asks once.
	const pairingCode =
		helloMode === "agent" && mode === "agent" && !principal.cloudEnvironmentId && !isBrowser
			? hello.pairingCode
			: undefined;
	let byCode: Awaited<ReturnType<typeof consumePairingCode>> | undefined;
	/** This hello's write paired the computer because of the code. */
	let codePaired = false;

	let deviceId = "";
	let status: CodeDevice["status"] = "pending";
	let settled = false;
	/** This computer is switched off for agents, whatever its hello says. */
	let agentsOff = false;
	// Read, decide, write: the write is pinned to the status and mode the decision used, so two
	// hellos of one machine (a connectors one and an agent one) cannot interleave into a row that is
	// paired with an agent mode and no Confirm. A write that finds the row changed starts over.
	const helloWriteKey = await windowWriteKeyForUserId(principal.userId);
	for (let attempt = 0; attempt < HELLO_WRITE_ATTEMPTS && !settled; attempt++) {
		const rows = await helloRows();
		const existing = rowOfHello(rows);

		if (rows.some((row) => row.status === "revoked")) {
			try {
				ws.close(4403, "this machine was revoked");
			} catch {
				/* already gone */
			}
			return null;
		}

		// A browser never becomes a computer, nor a computer a browser (ADR 0149 decision 7).
		if (existing && (existing.machine?.capabilities?.browserPipe === true) !== isBrowser) {
			try {
				ws.close(4000, "this machine id belongs to another kind of machine");
			} catch {
				/* already gone */
			}
			return null;
		}

		// Agent use was switched since the gates above judged the mode: they must run again.
		if (helloMode === "agent" && Boolean(existing?.agentsOffAt) !== (mode === "connectors")) {
			try {
				ws.close(1013, "try again");
			} catch {
				/* already gone */
			}
			return null;
		}

		if (byCode === undefined) {
			byCode = pairingCode ? await consumePairingCode(principal.userId, pairingCode, now) : null;
		}

		if (existing) {
			// A known computer that was a connectors machine and now says it runs coding agents (the
			// user added agents to the same pairing, which keeps its machine id): agent use is a new
			// kind of trust, so without a pairing code its row goes back to pending and the Agents
			// panel asks for a fresh Confirm. A connectors machine is paired by its own first hello
			// (no Confirm), so that pairing never carries over to agents, and the row, with the user's
			// connector switches, stays one row. A cloud environment's machine is paired by Cerea
			// itself and is never demoted.
			const gainsAgents =
				existing.status === "paired" &&
				!existing.cloudEnvironmentId &&
				machineMode(existing.machine) === "connectors" &&
				mode === "agent";
			// A connectors machine that was waiting for a Confirm from before connectors machines
			// paired themselves stops waiting. Decided on this hello's own mode, so a hello that says
			// agent never promotes anything by its mode, whatever the row says; a pending agent row
			// keeps its Confirm unless this hello carries a good pairing code. A cloud machine is
			// paired already.
			const promoted =
				existing.status === "pending" && !existing.cloudEnvironmentId && helloMode === "connectors";
			const demoted = gainsAgents && !byCode;
			const pairedByCode =
				!!byCode && !existing.cloudEnvironmentId && (gainsAgents || existing.status === "pending");
			const nextStatus: CodeDevice["status"] = demoted
				? "pending"
				: promoted || pairedByCode
					? "paired"
					: existing.status;
			const unset: Record<string, ""> = {
				...(demoted ? { pairedAt: "", pairedVia: "" } : {}),
				// A hello with no `machine` block (a galopin from before it) is an agent machine:
				// the stored mode always matches the latest hello.
				...(machine ? {} : { machine: "" }),
				// A galopin that reports no capability (an older one) must not keep a stale one.
				...(hello.agent.upgrade ? {} : { agentUpgrade: "" }),
				// Same for how it is kept running: an older galopin reports none.
				...(hello.agent.runMode ? {} : { agentRunMode: "" }),
			};
			// Before the new list replaces it: a schedule from before agents were stored keeps the
			// one that was the default when it last ran.
			const oldDefault = existing.backends?.[0]?.id;
			if (
				oldDefault &&
				(hello.backends[0]?.id !== oldDefault ||
					(hello.backends.length > 1 && existing.backends.length <= 1))
			) {
				await collections.schedules.updateMany(
					{
						userId: { $in: ownerKeysForHello },
						kind: "agent",
						"target.deviceId": existing._id.toHexString(),
						"target.sessionMode": "new",
						"target.backend": { $exists: false },
					} as never,
					{ $set: { "target.backend": oldDefault } }
				);
			}
			const written = await collections.codeDevices
				.updateOne(
					{
						_id: existing._id,
						status: existing.status,
						// `null` matches a missing field and a stored null alike.
						"machine.mode": existing.machine?.mode ?? null,
						// A switch that lands between the read and this write is not overwritten.
						agentsOffAt: existing.agentsOffAt ?? { $exists: false },
					},
					{
						$set: {
							// Re-keyed by being written, during the window (ADR 0161 decision 5).
							...(helloWriteKey ? ({ userId: helloWriteKey } as never) : {}),
							...(demoted ? { status: "pending" as const } : {}),
							...(promoted || pairedByCode
								? {
										status: "paired" as const,
										pairedAt: now,
										pairedVia: pairedByCode ? ("code" as const) : selfPairedVia,
									}
								: {}),
							name: principal.machineName,
							sub: principal.sub,
							iss: principal.iss,
							enrolledIssuer: principal.iss,
							backends: hello.backends,
							agentVersion: hello.agent.version,
							agentOs: hello.agent.os.slice(0, 32),
							agentContainer: hello.agent.container === true,
							...(machine ? { machine } : {}),
							policy: hello.policy,
							credentialState: hello.credential.state,
							lastSeenAt: now,
							updatedAt: now,
							...(signIn && !existing.cloudEnvironmentId ? { signIn } : {}),
							...(hello.agent.upgrade ? { agentUpgrade: hello.agent.upgrade } : {}),
							...(hello.agent.runMode ? { agentRunMode: hello.agent.runMode } : {}),
						},
						...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
					}
				)
				.catch((err: unknown) => {
					// The row's re-key collided with a row a racing hello made under the new key:
					// start over, and the lookup finds that one.
					if ((err as { code?: number }).code === 11000) return null;
					throw err;
				});
			if (!written || written.matchedCount === 0) continue;
			deviceId = existing._id.toHexString();
			codePaired = pairedByCode;
			status = nextStatus;
			agentsOff = Boolean(existing.agentsOffAt);
			settled = true;
			// The upgrade started from here: this hello finishes it, or clears a finished one. Written
			// only when it changed, and only if the run is still the one read: a start (or another
			// hello) that landed in between is not overwritten.
			if (existing.upgradeRun) {
				const read = existing.upgradeRun;
				const next = resolveUpgradeOnHello(read, hello.agent.version, now);
				if (next !== read) {
					await collections.codeDevices.updateOne(
						{ _id: existing._id, "upgradeRun.startedAt": read.startedAt },
						next ? { $set: { upgradeRun: next } } : { $unset: { upgradeRun: "" } }
					);
				}
			}
		} else {
			// A connectors computer arrives paired, with no Confirm: it can only offer local MCP
			// servers (the server holds it to that, see MachineLink.call and deviceMode.ts). A
			// coding-agent machine waits for the user's Confirm, unless it carries a pairing code.
			const connectorsOnly = !principal.cloudEnvironmentId && helloMode === "connectors";
			const arrivesPaired = !!principal.cloudEnvironmentId || connectorsOnly || !!byCode;
			const pairedVia = principal.cloudEnvironmentId
				? ("cloud" as const)
				: connectorsOnly
					? selfPairedVia
					: byCode
						? ("code" as const)
						: undefined;
			try {
				const inserted = await collections.codeDevices.insertOne({
					_id: new ObjectId(),
					userId: (helloWriteKey ?? principal.userId) as never,
					machineId: principal.machineId,
					name: principal.machineName,
					// Cerea paired a cloud environment's machine itself, at enrolment: there is no one to
					// confirm it, and nothing else can reach this row's machine id.
					status: arrivesPaired ? "paired" : "pending",
					...(arrivesPaired ? { pairedAt: now } : {}),
					...(arrivesPaired && pairedVia ? { pairedVia } : {}),
					...(principal.cloudEnvironmentId
						? { cloudEnvironmentId: principal.cloudEnvironmentId }
						: {}),
					sub: principal.sub,
					iss: principal.iss,
					enrolledIssuer: principal.iss,
					backends: hello.backends,
					agentVersion: hello.agent.version,
					agentOs: hello.agent.os.slice(0, 32),
					agentContainer: hello.agent.container === true,
					...(hello.agent.upgrade ? { agentUpgrade: hello.agent.upgrade } : {}),
					...(hello.agent.runMode ? { agentRunMode: hello.agent.runMode } : {}),
					...(hello.machine ? { machine: hello.machine } : {}),
					policy: hello.policy,
					credentialState: hello.credential.state,
					...(signIn ? { signIn } : {}),
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
				});
				deviceId = inserted.insertedId.toHexString();
				status = arrivesPaired ? "paired" : "pending";
				codePaired = pairedVia === "code";
				settled = true;
			} catch (err) {
				// A concurrent hello of the same machine inserted first (unique per user and machine):
				// start over on its row.
				if ((err as { code?: number }).code !== 11000) throw err;
			}
		}
	}
	if (!settled) {
		logger.warn({ machineId: principal.machineId }, "machine link: hello write kept losing a race");
		try {
			ws.close(1013, "try again");
		} catch {
			/* already gone */
		}
		return null;
	}

	// The trace of a pairing nobody clicked. Never the code or its hash, nor a web session's id.
	if (codePaired && byCode) {
		logger.info(
			{
				deviceId,
				from: byCode.appSignInId ? "app" : "web",
				...(byCode.appSignInId ? { appSignInId: byCode.appSignInId } : {}),
			},
			"machine link: paired with a pairing code"
		);
	}

	// Dropped while this hello was being written: it would be held as it was before the drop. The
	// next hello reads the row as it is now.
	if ((linkDrops.get(deviceId) ?? 0) > dropsAtStart) {
		try {
			ws.close(1013, "try again");
		} catch {
			/* already gone */
		}
		return null;
	}

	// A newer connection for the same machine replaces an older one (§3).
	// Its event listeners move to the new connection first (the same Map
	// instances, so every `subscribeSessionEvents`/`subscribeSessionTree`
	// closure the SSE bridge holds keeps working with no re-subscribe) —
	// otherwise an open bridge silently goes quiet across a machine
	// reconnect, since the fresh connection would start with empty
	// listener maps of its own.
	const previous = registry.get(deviceId);
	const listeners = previous?.listeners ?? new Map();
	const rootListeners = previous?.rootListeners ?? new Map();
	if (previous) closeConnection(previous, 4409, "a newer connection replaced this one");

	// A browser extension is not galopin and reads no such feature.
	const ownModels = isBrowser ? undefined : await ownModelsAllowed();
	const state: ConnectionState = {
		deviceId,
		status,
		ws,
		principal,
		token,
		refusedToken: null,
		backends: hello.backends,
		policy: hello.policy,
		pending: new Map(),
		listeners,
		rootListeners,
		terminalChannels: new Map(),
		terminalNoticeListeners: new Map(),
		workspaceNoticeListeners: new Map(),
		mode,
		ownModels,
		runsAgents: helloMode === "agent",
		stopping: false,
		machineCapabilities: hello.machine?.capabilities ?? {},
		mcpChannels: new Map(),
		mcpEarly: new Map(),
		authDeadline: null,
		pingInterval: null,
		lastPongAt: Date.now(),
	};
	// The welcome goes first. Registering the connection tells its listeners
	// (the terminal relay re-attaching, say), and one of them may send a frame of
	// its own straight away: a machine that reads "req" where it expects
	// "welcome" drops the connection ("expected welcome, got req") and comes back
	// 30 s later. A galopin from before it queued frames that came early is
	// protected only by this order.
	try {
		ws.send(
			JSON.stringify({
				type: "welcome",
				deviceId,
				status,
				// A connectors machine makes no machine call (`handleMachineCall` refuses them), so it is
				// offered none; galopin treats an absent list as "none".
				...(isBrowserConnection(state)
					? { features: { machineCalls: [], browserPipe: BROWSER_PIPE_VERSION } }
					: state.mode === "connectors"
						? // Told to a computer whose agents are off too, so that it does not read an older Cerea.
							{ features: { ownModels } }
						: {
								features: {
									machineCalls: state.machineCapabilities.runTools
										? [...MACHINE_CALL_FEATURES, RUN_TOOLS_CALL_FEATURE]
										: MACHINE_CALL_FEATURES,
									ownModels,
								},
							}),
			})
		);
	} catch (err) {
		logger.warn({ err, deviceId }, "machine link: failed to send welcome");
	}
	registry.set(deviceId, state);
	followAgents(state);
	notifyConnectionChange(deviceId, true);
	notifyAgentMachineReady(state);
	ringComputers(principal.userId);
	scheduleAuthDeadline(state);
	state.pingInterval = setInterval(() => {
		if (Date.now() - state.lastPongAt > PONG_DEAD_AFTER_MS) {
			logger.warn({ deviceId }, "machine link: no pong within the dead-peer window, terminating");
			ws.terminate();
			return;
		}
		try {
			ws.ping();
		} catch {
			/* socket already going away */
		}
	}, PING_INTERVAL_MS);
	// Behind the hello: the welcome is out, and nothing waits for the pass.
	if (agentsOff) startStopPass(state);
	return state;
}
