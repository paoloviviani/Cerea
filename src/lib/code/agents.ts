/** Computers, their engines and settings, and the sessions on them, from a page. */

import type {
	PendingPermission,
	PendingQuestion,
	PermissionMode,
	PermissionRulesResult,
	DelegateProfiles,
} from "#lib/types/machineProtocol.ts";
import { base } from "#lib/utils/base.ts";
import { apiV3, ApiV3Error, type ApiV3Options } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import {
	applyCodeStatus,
	codeReauth,
	flagCodeReauth,
	type CodeStatus,
} from "#lib/stores/codeReauth.svelte.ts";
import type { CodeDeviceView } from "#lib/server/codeDevices.ts";
import {
	agentsCommand,
	agentsCreate,
	agentsEffort,
	agentsHandoff,
	agentsMessages,
	agentsMode,
	agentsModel,
	agentsName,
	agentsPermissionMode,
	agentsSaveReviewMark,
	profilesSet,
} from "#lib/codeContract.ts";
import { agentV3, mayHaveArrived, panelRefusal } from "#lib/code/agentCall.ts";
import { where } from "#lib/code/v3.ts";
import { pageFrames } from "#lib/code/agentTimeline.ts";
import { m } from "#lib/paraglide/messages.js";
import type { listAgentMessagesEndpoint } from "#lib/api/v3/agentTimeline.ts";
import type { AgentApprovalItem } from "#lib/api/v3/agentApprovals.ts";
import {
	changes,
	command,
	fileChanges,
	sessionRow,
	subagent,
	type AgentRow,
	type ChangesAnswer,
	type CommandRow,
	type SubagentRow,
} from "#lib/code/sessionRow.ts";
import type {
	AgentConversationItem,
	StartedAgentItem,
	AgentModelItem,
} from "#lib/api/v3/agentSessions.ts";
import type { AgentMessage } from "#lib/api/v3/agentTimeline.ts";
import type {
	getAgentProfilesEndpoint,
	listInstalledAgentsEndpoint,
} from "#lib/api/v3/agentSettings.ts";
import type { getAgentRulesEndpoint } from "#lib/api/v3/agentApprovals.ts";
import type {
	AgentStreamUpdate,
	CodeAgentSession,
	CodeCommand,
	CodeFileChange,
	CodeChanges,
	CodeProviderMode,
	CodeProviderModel,
	CodeSubagent,
	SubagentPages,
} from "#lib/types/CodeAgent.ts";
import { type GatewayUsageResponse, type TurnSpan, turnQuery } from "#lib/utils/gatewayUsage.ts";
import { CodeApiError, STALE_SIGN_IN, root, unwrap } from "#lib/code/client.ts";
import { allPages } from "#lib/code/pages.ts";
import { deviceRow, runsAgents, connectorsRow, forConnectorsOnly } from "#lib/code/deviceRow.ts";
import type { ComputerItem } from "#lib/api/v3/computers.ts";
import type { meEndpoint } from "#lib/api/v3/me.ts";
import type { z } from "zod";

export type { CodeCommand, CodeProviderMode, CodeProviderModel };

export type { CodeDeviceView };

/** Whether this page may use /code right now, from `/me`, which a stale session may still ask.
 * Folds the answer into the shared `codeReauth` store; a failure to ask leaves the page
 * proceeding (the first real call will say if it is stale). */
let statusInflight: Promise<void> | null = null;
export function loadCodeStatus(force = false): Promise<void> {
	// Asked once per page: later callers (the sidebar and the panel both ask)
	// share the answer, which `codeReauth.checked` records.
	if (!force && codeReauth.checked) return Promise.resolve();
	if (!force && statusInflight) return statusInflight;
	statusInflight = askCodeStatus()
		.then(applyCodeStatus)
		.finally(() => {
			statusInflight = null;
		});
	return statusInflight;
}

async function askCodeStatus(): Promise<CodeStatus> {
	const paths = {
		reauthPath: `${base}/login?reauth=1&next=${base}/code`,
		signInPath: `${base}/login?next=${base}/code`,
	};
	try {
		const me = await apiV3<MeAnswer>("/me");
		const until = me.recentSignInUntil;
		return {
			enabled: me.features.agents === true,
			signedIn: me.user !== null,
			fresh: me.user !== null && until !== null,
			...paths,
			...(until ? { freshUntil: until } : {}),
		};
	} catch (err) {
		if (err instanceof ApiV3Error && err.code === "unauthenticated") {
			return { enabled: true, signedIn: false, fresh: false, ...paths };
		}
		// Offline or a transient failure: proceed, a real call will say.
		return { enabled: true, fresh: true, ...paths };
	}
}

type MeAnswer = z.output<typeof meEndpoint.response>;

/** Device calls give up after this long, so a hung request surfaces as an
 * error instead of leaving a button busy until the page is reloaded. */
const DEVICE_TIMEOUT_MS = 20_000;

export async function listDevices(): Promise<{
	devices: CodeDeviceView[];
	/** The computers that run no agent, for the Computers page (the panel's tree has none). */
	connectorsOnly: CodeDeviceView[];
	/** The ids of the computers the user removed. */
	removed: string[];
}> {
	const signal = AbortSignal.timeout(DEVICE_TIMEOUT_MS);
	const removed: string[] = [];
	const computers = await allPages<ComputerItem, { removedIds?: string[] }>(
		"/computers",
		new URLSearchParams({ include: "agents", limit: "100" }),
		{ signal },
		(page) => removed.push(...(page.removedIds ?? []))
	);
	// The most recently heard of first, as the panel has always listed them.
	const newest = [...computers]
		.filter(runsAgents)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return {
		devices: newest.map(deviceRow),
		connectorsOnly: computers.filter(forConnectorsOnly).map(connectorsRow),
		removed,
	};
}

/** A change to one computer, over `/api/v3/computers`. A refusal is thrown with the panel's
 * sentence for it; a stale sign-in also hides the panel, as on every other /code call. */
async function computerCall(
	path: string,
	options: Pick<ApiV3Options, "method" | "body">,
	timeoutMs = DEVICE_TIMEOUT_MS
): Promise<void> {
	try {
		await apiV3(path, { ...options, signal: AbortSignal.timeout(timeoutMs) });
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		if (err.code === "reauth_required") {
			flagCodeReauth();
			throw new CodeApiError(STALE_SIGN_IN, 401);
		}
		const message =
			err.code === "not_found"
				? "No such paired device."
				: err.code === "computer_not_pending"
					? "That device is not awaiting confirmation."
					: errorSentence(err, "", (status) => `The request failed with status ${status}.`);
		throw new CodeApiError(message, err.status, err.code);
	}
}

/** Confirm a machine that connected and is waiting in `pending` — the fresh
 * human approval review C2 calls for. Pushes the `status: paired` frame
 * down the machine's live socket if it is still connected. */
export async function confirmDevice(id: string): Promise<{ confirmed: boolean }> {
	await computerCall("/computers/confirm", { method: "POST", body: { id } });
	return { confirmed: true };
}

/** A one-time code for the pairing command: the computer it enrolls then needs no Confirm. */
export async function mintPairingCode(): Promise<{ code: string; expiresAt: string }> {
	try {
		return await apiV3("/computers/pairing-code", {
			method: "POST",
			signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
		});
	} catch (err) {
		if (err instanceof ApiV3Error && err.code === "reauth_required") flagCodeReauth();
		throw err;
	}
}

/** Start an upgrade of a computer's galopin from here (C159): the owner's Upgrade button.
 * Refused (409) unless the computer is online and reported it can upgrade itself in place;
 * galopin answers once its installer has detached, so this waits longer than other calls. */
export async function startUpgrade(id: string): Promise<{ started: boolean }> {
	await computerCall("/computers/upgrade", { method: "POST", body: { id } }, 70_000);
	return { started: true };
}

/** "Never auto review requests" (ADR 0107): stored on the device, for its owner. */
export async function setNeverReview(
	id: string,
	value: boolean
): Promise<{ neverReview: boolean }> {
	await computerCall("/computers", { method: "PATCH", body: { id, neverReview: value } });
	return { neverReview: value };
}

/** One connector a user can switch on for a coding session (ADR 0108, item 3). */
export interface AgentConnectorOption {
	key: string;
	name: string;
	kind: "base" | "connector" | "local";
	summary: string;
	/** Secondary text after the name (a computer's own server id). */
	detail?: string;
	unavailable?: "switched off" | "needs sign-in" | "same name";
	locked?: boolean;
}

/** The connectors a session could use, and which it has switched on (none by default). */
export async function getSessionConnectors(
	deviceId: string,
	sessionId?: string
): Promise<{ options: AgentConnectorOption[]; selected: string[] }> {
	return agentV3(`/agents/session-connectors?${where(deviceId, { agentId: sessionId })}`, {
		signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
	});
}

export async function setSessionConnectors(
	deviceId: string,
	sessionId: string,
	keys: string[]
): Promise<{ selected: string[] }> {
	return agentV3("/agents/session-connectors", {
		method: "PUT",
		body: { computerId: deviceId, agentId: sessionId, keys },
		signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
	});
}

/** Whether an approval model stands behind Auto here. */
export async function getAutoApproval(): Promise<{
	available: boolean;
	degraded?: boolean;
	noDecisionModel?: boolean;
	/** "New coding sessions" in Settings: where a new session begins and with which model (null: the computer's default). */
	sessionStart?: {
		step: import("#lib/types/machineProtocol.ts").PermissionStep;
		modelId: string | null;
	};
}> {
	return agentV3("/agents/auto-approval/status", {
		signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
	});
}

/** Switch coding agents off for one of your computers (it stays for its connectors), or on again. */
export async function setAgentUse(id: string, value: boolean): Promise<{ agentUse: boolean }> {
	await computerCall("/computers", { method: "PATCH", body: { id, agents: value } });
	return { agentUse: value };
}

/** Revoke a paired machine, or reject one still `pending` — the same
 * tombstoning action either way (spec §4): the row becomes `revoked` and a
 * reconnect with the same machine id is refused from then on. A cloud environment's
 * computer keeps its own route: the public API leaves it to go with its container. */
export async function revokeDevice(
	id: string,
	cloudEnvironmentId?: string
): Promise<{ revoked: boolean }> {
	if (cloudEnvironmentId) {
		return unwrap(
			await fetch(`${root()}/devices?id=${encodeURIComponent(id)}`, {
				method: "DELETE",
				signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
			})
		);
	}
	try {
		await computerCall(`/computers?id=${encodeURIComponent(id)}`, { method: "DELETE" });
	} catch (err) {
		// Removed already, from another tab or screen: what was asked for holds.
		if (!(err instanceof CodeApiError && err.code === "not_found")) throw err;
	}
	return { revoked: true };
}

// -- live machine state, over its link, per paired device --------------------
//
// Every call names its device (`?device=`); the server checks the row
// belongs to the caller, then reaches that machine over its live link. These
// 404 when the device is unknown, and 502 when the daemon behind it cannot
// be reached. Callers treat both as "the daemon is not connected" rather
// than a failure: the panel reads cleanly on a flag-on/daemon-off
// deployment.

/** Every session on the device, across its workspaces — the daemon groups
 * them by `workspaceId`, which is what the tree needs in one call. */
export async function listAgents(
	deviceId: string
): Promise<{ agents: CodeAgentSession[]; complete?: boolean }> {
	return sessionList(deviceId);
}

/** All the pages of a computer's sessions, or of one of its folders. */
async function sessionList(
	deviceId: string,
	workspaceId?: string
): Promise<{ agents: CodeAgentSession[]; complete?: boolean }> {
	let complete = true;
	let rows: AgentRow[];
	try {
		rows = await allPages<AgentRow, { complete: boolean }>(
			"/agents",
			where(deviceId, { workspaceId, limit: "500" }),
			{},
			(page) => (complete &&= page.complete)
		);
	} catch (err) {
		throw panelRefusal(err);
	}
	// The pages come in the order of the ids: the last used comes first here.
	const agents = rows
		.map(sessionRow)
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	return { agents, ...(complete ? {} : { complete }) };
}

/** Coding sessions in one workspace. Live on the daemon; never cached here. */
export async function listWorkspaceAgents(
	deviceId: string,
	workspaceId: string
): Promise<{ agents: CodeAgentSession[] }> {
	return sessionList(deviceId, workspaceId);
}

/** The backend ids this machine actually runs, from `hello` (spec §5).
 * `enrollmentExpired` is the paired device row's own `credentialState`. */
export async function listProviders(
	deviceId: string
): Promise<{ providers: Array<{ id: string; available: boolean; enrollmentExpired: boolean }> }> {
	const { items, enrollmentExpired } = await agentV3<{
		items: Array<{ id: string }>;
		enrollmentExpired: boolean;
	}>(`/agents/engines?${where(deviceId)}`);
	return { providers: items.map(({ id }) => ({ id, available: true, enrollmentExpired })) };
}

/** Whether a device's credential is answering as good: `"ok"` when the
 * paired row's `credentialState` (kept live by every `hello`/`credential`
 * frame the machine sends, spec §5) is not `"expired"`, `"expired"` when it
 * is, and `"unreachable"` for a device this deployment cannot currently read
 * at all. Nothing here makes a network call: the device row already
 * carries the answer. */
export type EnrollmentCheck = "ok" | "expired" | "unreachable";

/** The backend's modes — its own permission vocabulary (opencode: plan,
 * build, …), as the machine lists it. With a workspace named, an engine lists what
 * it knows for that folder first (ACP engines answer per folder); none otherwise. */
export async function listProviderModes(
	deviceId: string,
	provider: string,
	workspaceId?: string
): Promise<{ modes: CodeProviderMode[] }> {
	const query = where(deviceId, { engineId: provider, workspaceId: workspaceId || undefined });
	const { items } = await agentV3<{ items: CodeProviderMode[] }>(`/agents/engines/modes?${query}`);
	return { modes: items };
}

/** The provider's models, as the daemon reports them (selectable only). */
export async function listProviderModels(
	deviceId: string,
	provider: string,
	workspaceId?: string,
	/** Read again at its source, however recent the computer's list is. */
	refresh = false
): Promise<{ models: CodeProviderModel[]; hidden?: number }> {
	const query = where(deviceId, {
		engineId: provider,
		workspaceId: workspaceId || undefined,
		refresh: refresh ? "true" : undefined,
	});
	const { items, hidden } = await agentV3<{ items: AgentModelItem[]; hidden: number }>(
		`/agents/engines/models?${query}`
	);
	// Only an affirmed true: the composer's image picker fails closed.
	const models = items.map(({ id, label, isDefault, images, efforts }) => ({
		id,
		label,
		...(isDefault ? { isDefault } : {}),
		...(images ? { images } : {}),
		...(efforts.length ? { efforts } : {}),
	}));
	return { models, hidden };
}

export type InstalledAgent = z.output<typeof listInstalledAgentsEndpoint.response>["items"][number];

/** The agents galopin found on the computer. An older galopin answers 404. */
export async function getInstalledAgents(deviceId: string): Promise<InstalledAgent[]> {
	return (await agentV3<{ items: InstalledAgent[] }>(`/agents/installed?${where(deviceId)}`)).items;
}

export async function setDefaultAgent(deviceId: string, engine: string): Promise<InstalledAgent[]> {
	const set = await agentV3<{ items: InstalledAgent[] }>("/agents/installed", {
		method: "PUT",
		body: { computerId: deviceId, engine },
	});
	return set.items;
}

async function changeAgent(path: string, body: Record<string, unknown>): Promise<InstalledAgent[]> {
	const set = await agentV3<{ items: InstalledAgent[] }>(path, { method: "PUT", body });
	return set.items;
}

export const setAgentSetup = (deviceId: string, engine: string, setup: "cerea" | "own") =>
	changeAgent("/agents/installed/setup", { computerId: deviceId, engine, setup });

export const setAgentTools = (deviceId: string, engine: string, install: boolean) =>
	changeAgent("/agents/installed/tools", { computerId: deviceId, engine, install });

/** The machine's delegate profiles (a name and a model each, one default). A
 * galopin that predates them answers 404, an offline one 502. */
export async function getDelegateProfiles(deviceId: string): Promise<DelegateProfiles> {
	return profilesOf(await agentV3<Profiles>(`/agents/profiles?${where(deviceId)}`));
}

/** Replace the machine's delegate profiles, whole; the machine validates and
 * answers the stored set. */
export async function setDelegateProfiles(
	deviceId: string,
	set: DelegateProfiles
): Promise<DelegateProfiles> {
	const saved = await agentV3<Profiles>("/agents/profiles", {
		method: "PUT",
		body: {
			computerId: deviceId,
			defaultProfile: set.default,
			profiles: set.profiles.map(({ name, model, engine }) => ({
				name,
				modelId: model,
				...(engine ? { engine } : {}),
			})),
		},
		badInput: profilesSet.bodyError,
	});
	return profilesOf(saved);
}

type Profiles = z.output<typeof getAgentProfilesEndpoint.response>;

const profilesOf = ({ defaultProfile, profiles }: Profiles): DelegateProfiles => ({
	default: defaultProfile,
	profiles: profiles.map(({ name, modelId, engine }) => ({
		name,
		model: modelId,
		...(engine ? { engine } : {}),
	})),
});

/** A new coding session on the daemon, scoped to one of its workspaces. */
export async function createAgent(
	deviceId: string,
	input: {
		provider?: string;
		posture?: AgentPosture;
		title?: string;
		workspaceId: string;
	}
): Promise<{ agent: CodeAgentSession }> {
	const { agent } = await agentV3<{ agent: AgentRow }>("/agents", {
		method: "POST",
		body: {
			computerId: deviceId,
			workspaceId: input.workspaceId,
			engineId: input.provider,
			modeId: input.posture === "build" ? "build" : "plan",
			title: input.title,
		},
		badInput: agentsCreate.bodyError,
	});
	return { agent: sessionRow(agent) };
}

/** One agent's current record (title, provider, state, the session's
 * `permissionMode`), with the working directory beside it. */
export async function getAgent(
	deviceId: string,
	agentId: string,
	{ signal }: { signal?: AbortSignal } = {}
): Promise<{
	agent: CodeAgentSession;
	cwd: string;
	/** The paired device row's own `credentialState === "expired"` (spec §5),
	 * read fresh alongside this snapshot. */
	enrollmentExpired: boolean;
}> {
	const answer = await agentV3<{ agent: AgentRow; cwd?: string; enrollmentExpired: boolean }>(
		`/agents/detail?${where(deviceId, { agentId })}`,
		{ signal }
	);
	return {
		agent: sessionRow(answer.agent),
		cwd: answer.cwd ?? "",
		enrollmentExpired: answer.enrollmentExpired,
	};
}

export async function getAgentDiff(
	deviceId: string,
	agentId: string
): Promise<{ files: CodeFileChange[] }> {
	const query = where(deviceId, { agentId, scope: "uncommitted" });
	const { files } = await agentV3<ChangesAnswer>(`/agents/changes?${query}`);
	return { files: fileChanges(files) };
}

/** One file's Keep/Revert marks (stored per user by Cerea, so they follow the user). */
export interface CodeReviewMark {
	pair: string;
	kept: boolean;
	deleted: boolean;
	keptHunks: string[];
	reverted: string[];
}

/** The marks of one reviewed turn ("session" for the whole session), by file path. */
export async function getReviewMarks(
	deviceId: string,
	agentId: string,
	turn: string
): Promise<{ marks: Record<string, CodeReviewMark> }> {
	let rows: Array<CodeReviewMark & { path: string }>;
	try {
		rows = await allPages("/agents/review-marks", where(deviceId, { agentId, turn, limit: "500" }));
	} catch (err) {
		throw panelRefusal(err);
	}
	return { marks: Object.fromEntries(rows.map(({ path, ...mark }) => [path, mark])) };
}

export async function saveReviewMark(
	deviceId: string,
	agentId: string,
	turn: string,
	path: string,
	mark: CodeReviewMark
): Promise<void> {
	await agentV3("/agents/review-marks", {
		method: "PUT",
		body: { computerId: deviceId, agentId, turn, path, ...mark },
		badInput: agentsSaveReviewMark.bodyError,
	});
}

/** What the agent changed in one turn (the turn holding `messageId`), or, with none, since the
 * machine first saw the session. */
export async function getAgentChanges(
	deviceId: string,
	agentId: string,
	messageId?: string
): Promise<CodeChanges> {
	const query = where(deviceId, { agentId, scope: messageId ? "turn" : "session", messageId });
	return changes(await agentV3<ChangesAnswer>(`/agents/changes?${query}`));
}

/**
 * The subagents one agent spawned, as the daemon's roster reports them. The
 * transcript polls this on turn boundaries — never on an interval — and
 * anchors each subagent at the Task tool call its `toolCallId` names.
 */
export async function listSubagents(
	deviceId: string,
	agentId: string
): Promise<{ subagents: CodeSubagent[] }> {
	const { items } = await agentV3<{ items: SubagentRow[] }>(
		`/agents/subagents?${where(deviceId, { agentId })}`
	);
	return { subagents: items.map((row) => subagent(agentId, row)) };
}

/** The open agent's slash commands from the machine (PROTOCOL.md §6
 * backend.commands): origins, shell facts and template hashes — and never
 * a template. A backend without the capability 404s; the composer reads
 * that as "panel commands only". */
export async function listAgentCommands(
	deviceId: string,
	agentId: string
): Promise<{ commands: CodeCommand[] }> {
	const { items } = await agentV3<{ items: CommandRow[] }>(
		`/agents/commands?${where(deviceId, { agentId })}`
	);
	return { commands: items.map(command) };
}

/** Whether the session holds the message sent with this id, so it must not go again. */
export async function messageArrived(
	deviceId: string,
	agentId: string,
	messageId: string
): Promise<boolean> {
	try {
		const { items } = await agentV3<{ items: AgentMessage[] }>(
			`/agents/messages?${where(deviceId, { agentId, limit: "50" })}`
		);
		return items.some((item) => item.messageId === messageId);
	} catch {
		return false;
	}
}

/** A send whose answer was lost succeeded if the session holds the message. */
async function send(
	deviceId: string,
	agentId: string,
	messageId: string,
	what: Record<string, unknown>,
	badInput: string
): Promise<{ ok: boolean }> {
	try {
		await agentV3("/agents/messages", {
			method: "POST",
			body: { computerId: deviceId, agentId, messageId, ...what },
			badInput,
		});
	} catch (err) {
		if (!mayHaveArrived(err) || !(await messageArrived(deviceId, agentId, messageId))) throw err;
	}
	return { ok: true };
}

/** Run one slash command in the open agent (PROTOCOL.md §6
 * session.command): accepted at once, the turn streams as events. The
 * machine's gates answer 404 (unknown), 409 (the template changed since it
 * was reviewed), 403 (a policy veto — the shell one names the enroll flag)
 * and 400 (a busy session, malformed arguments). */
export async function runAgentCommand(
	deviceId: string,
	agentId: string,
	input: {
		name: string;
		arguments: string;
		messageId?: string;
		templateHash?: string;
		pasted?: boolean;
		/** Run it although the session may be open in a terminal. */
		force?: boolean;
	}
): Promise<{ ok: boolean }> {
	const { messageId = crypto.randomUUID(), pasted, force, ...command } = input;
	return send(
		deviceId,
		agentId,
		messageId,
		{ command, ...(pasted === undefined ? {} : { pasted }), ...(force ? { force } : {}) },
		agentsCommand.bodyError
	);
}

/**
 * Every pending permission and question on one machine, with the session
 * context to render and deep-link each — the Needs-you inbox's one round
 * trip per machine (`permissions.pending`). A read of live machine state,
 * never a queue: answering uses `respondPermission`/`respondQuestion`,
 * whose stream events clear the ask everywhere.
 */
export async function listPendingApprovals(
	deviceId: string,
	{ signal }: { signal?: AbortSignal } = {}
): Promise<{ permissions: PendingPermission[]; questions: PendingQuestion[]; complete?: boolean }> {
	let complete = true;
	const items = await allPages<AgentApprovalItem, { complete: boolean }>(
		"/agents/approvals",
		where(deviceId, { limit: "100" }),
		{ signal },
		(page) => (complete &&= page.complete !== false)
	).catch((err: unknown) => {
		throw panelRefusal(err);
	});
	const permissions: PendingPermission[] = [];
	const questions: PendingQuestion[] = [];
	for (const item of items) {
		const request = item.web?.request as Record<string, unknown> | undefined;
		if (!request) continue;
		// What an answer must name: that it is for the ask as it was listed.
		const shown = item.actions.find((offered) => offered.action === "accept")?.content?.shown;
		const row = {
			sessionId: item.agentId,
			...(item.rootAgentId === item.agentId ? {} : { rootId: item.rootAgentId }),
			sessionTitle: item.agentTitle,
			workspaceId: item.workspaceId,
			request: { ...request, ...(shown ? { shown } : {}) },
		};
		if (item.kind === "question") questions.push(row as unknown as PendingQuestion);
		else permissions.push(row as unknown as PendingPermission);
	}
	return { permissions, questions, ...(complete ? {} : { complete }) };
}

export type { PendingPermission, PendingQuestion };

/** `GET /agents/messages`: one page of a session's transcript. */
type MessagePage = z.output<typeof listAgentMessagesEndpoint.response>;

const messagePage = (deviceId: string, agentId: string, before?: string, limit = 100) =>
	agentV3<MessagePage>(
		`/agents/messages?${where(deviceId, { agentId, before, limit: String(limit) })}`
	);

/**
 * One subagent's own transcript, as agent frames for the chat's fold. With `held`, only the newest
 * page is read again once the older ones are in. An older page that fails leaves what is there, and
 * `held.before` set for the next time. `turnsOnly` stops as soon as it shows whether there was a
 * second prompt.
 */
export async function fetchSubagentTimeline(
	deviceId: string,
	_agentId: string,
	subagentId: string,
	{ held, turnsOnly = false }: { held?: SubagentPages; turnsOnly?: boolean } = {}
): Promise<{ updates: AgentStreamUpdate[] }> {
	const newest = await messagePage(deviceId, subagentId);
	let items = [...newest.items];
	let before = newest.hasMore ? newest.before : undefined;
	const first = items[0]?.id;
	const at = before ? (held?.items?.findIndex((message) => message.id === first) ?? -1) : -1;
	if (held?.items && at >= 0) {
		items = [...held.items.slice(0, at), ...items];
		before = held.before;
	}
	while (before) {
		// A child starts with its one prompt, at the very top: a prompt with more above it is a
		// second one.
		if (turnsOnly && items.some((message) => message.role === "user")) break;
		try {
			const page = await messagePage(deviceId, subagentId, before);
			items.unshift(...page.items);
			before = page.hasMore ? page.before : undefined;
		} catch (err) {
			// Which prompt this is cannot be told from part of the transcript.
			if (turnsOnly) throw err;
			break;
		}
	}
	if (held) Object.assign(held, { items, before });
	const updates = pageFrames(items, newest.web?.turn);
	// Stopped early: the prompt at the top is counted without being read.
	if (turnsOnly && before) updates.unshift({ type: "user", text: "" });
	return { updates };
}

/** One older page of a session's transcript, as agent frames for the chat's
 * fold. `before` is the caller's oldest loaded message's id; the answer names
 * the next cursor in `before`, and `hasMore` says whether another page exists
 * behind it. */
export async function fetchAgentHistory(
	deviceId: string,
	agentId: string,
	before: string,
	limit: number
): Promise<{ updates: AgentStreamUpdate[]; hasMore: boolean; before?: string }> {
	const page = await messagePage(deviceId, agentId, before, Math.min(limit, 100));
	return {
		updates: pageFrames(page.items),
		hasMore: page.hasMore,
		...(page.before ? { before: page.before } : {}),
	};
}

// -- control: follow-ups and approvals (Phase 3) ----------------------------

/** How much licence a new agent starts with. Creation-time only: the live
 * switch is the mode pill on the open agent, which lists the machine's own
 * modes (ADR 0089). */
export type AgentPosture = "plan" | "build";

/** The daemon's own `permission.reply` vocabulary (spec §8), carried through
 * unmediated: "once" answers this call only, "always" grants the rest of
 * the session, "reject" denies it. */
export type PermissionDecision = "once" | "always" | "reject";

/** Send a follow-up to a running session. The reply arrives on the timeline
 * stream. No licence rides along: the agent's mode — the backend's
 * permission vocabulary — is switched live by the composer's mode pill and
 * stays until switched again (`session.setMode`), rather than a per-send
 * override. */
export async function sendFollowUp(
	deviceId: string,
	agentId: string,
	text: string,
	/** The client's own id for the user message this creates. */
	messageId: string = crypto.randomUUID(),
	/** Files already up at `/api/v3/uploads`. */
	uploads: string[] = [],
	/** Whether the text holds pasted or quoted words; absent when not known (ADR 0156). */
	pasted?: boolean,
	/** Send it although the session may be open in a terminal: the user chose to. */
	force?: boolean
): Promise<{ ok: boolean }> {
	return send(
		deviceId,
		agentId,
		messageId,
		{
			...(text ? { text } : {}),
			...(uploads.length ? { uploads } : {}),
			...(pasted === undefined ? {} : { pasted }),
			...(force ? { force } : {}),
		},
		agentsMessages.bodyError
	);
}

/** One setting of a session, changed. */
async function update(
	deviceId: string,
	agentId: string,
	change: Record<string, unknown>,
	badInput: string
): Promise<void> {
	await agentV3("/agents", {
		method: "PATCH",
		body: { computerId: deviceId, agentId, ...change },
		badInput,
	});
}

/** Switch the open agent's mode. A provider refusal comes back as the
 * notice text (null when applied without comment). */
export async function setAgentMode(
	deviceId: string,
	agentId: string,
	modeId: string
): Promise<{ ok: boolean; notice: string | null }> {
	await update(deviceId, agentId, { mode: modeId }, agentsMode.bodyError);
	return { ok: true, notice: null };
}

/** Switch the open agent's model (`null` resets to the provider's default). */
export async function setAgentModel(
	deviceId: string,
	agentId: string,
	modelId: string | null
): Promise<{ ok: boolean }> {
	// Nothing to send: a machine keeps the model until another is named.
	if (modelId) await update(deviceId, agentId, { model: modelId }, agentsModel.bodyError);
	return { ok: true };
}

/** Set the session's blanket Deny / Ask / Allow, until changed. The machine
 * decides what it means (the ceiling still caps it, the untouched set keeps its
 * own rules) and refuses a subagent's id: it follows its root. The answer is
 * only the receipt: the selector claims the new mode when the refreshed
 * agent snapshot agrees, never from this call. */
export async function setPermissionMode(
	deviceId: string,
	agentId: string,
	mode: PermissionMode,
	/** ADR 0109: `ask` with `auto` is the Auto step (Cerea adds the user's per-class map). */
	opts: { auto?: boolean } = {}
): Promise<{ ok: boolean }> {
	const permissions = opts.auto && mode === "ask" ? "auto" : mode;
	await update(deviceId, agentId, { permissions }, agentsPermissionMode.bodyError);
	return { ok: true };
}

/** An act on a session that answers nothing. */
async function act(
	path: string,
	deviceId: string,
	agentId: string,
	more: Record<string, unknown> = {}
): Promise<{ ok: boolean }> {
	await agentV3(path, { method: "POST", body: { computerId: deviceId, agentId, ...more } });
	return { ok: true };
}

/** Stop the agent's live turn — the way out of a runaway run and of a
 * permission prompt nobody wants to answer. The answer is the
 * receipt, nothing more: the turn's end (`turn_canceled`) and the denied
 * resolutions of any outstanding permission requests arrive on the
 * transcript stream, which is the source of truth. */
export async function cancelAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return act("/agents/stop", deviceId, agentId);
}

/** Withdraw a follow-up the machine is still holding for the running turn
 * (capability `queue`). `id` is the message id the composer sent it with. A
 * message that has already gone out answers 404; the `queued` frames on the
 * transcript stream are what the panel shows. */
export async function dequeueAgentMessage(
	deviceId: string,
	agentId: string,
	id: string
): Promise<{ ok: boolean }> {
	await agentV3(`/agents/messages?${where(deviceId, { agentId, messageId: id })}`, {
		method: "DELETE",
	});
	return { ok: true };
}

/** Manual context compaction ("Compact now", M3). The transcript records the
 * result (a `compaction` marker part, per the machine's own event stream);
 * this only carries the request. 404s (`CodeApiError.status === 404`) when
 * the backend has no `compact` capability — the meter hides the button in
 * that case, so a caller reaching this without checking is the exception. */
export async function compactAgent(
	deviceId: string,
	agentId: string,
	force?: boolean
): Promise<{ ok: boolean }> {
	return act("/agents/compact", deviceId, agentId, force ? { force } : {});
}

/** Set the thinking effort sent with the agent's prompts; null = the model's default. */
export async function setAgentEffort(
	deviceId: string,
	agentId: string,
	effort: string | null
): Promise<{ ok: boolean }> {
	await update(deviceId, agentId, { effort }, agentsEffort.bodyError);
	return { ok: true };
}

/** Roll the agent back to just before one of its user messages (retry and
 * rollback; capability `revert`). The transcript must re-sync afterwards. */
export async function revertAgent(
	deviceId: string,
	agentId: string,
	messageId: string
): Promise<{ ok: boolean }> {
	return act("/agents/revert", deviceId, agentId, { messageId });
}

/** The files `revertAgent` to that message would restore (capability `revertPreview`). */
export async function previewRevert(
	deviceId: string,
	agentId: string,
	messageId: string
): Promise<{ files: string[] }> {
	return agentV3("/agents/revert/preview", {
		method: "POST",
		body: { computerId: deviceId, agentId, messageId },
	});
}

/** Undo the last rollback, before any new prompt. */
export async function unrevertAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return act("/agents/revert", deviceId, agentId, { messageId: null });
}

/** One answer to an ask, or that it no longer waits. */
async function answerAsk(body: {
	computerId: string;
	agentId: string;
	id: string;
	action: "accept" | "decline";
	content?: Record<string, unknown>;
}): Promise<{ ok: boolean; alreadyResolved?: boolean }> {
	try {
		await agentV3("/agents/approvals", { method: "POST", body });
	} catch (err) {
		const code = err instanceof CodeApiError ? err.code : undefined;
		if (code === "already_answered") return { ok: true, alreadyResolved: true };
		if (code === "approval_changed") {
			// Never sent again by itself: what the user saw is not what is asked now.
			throw new CodeApiError(m["code.view.approval_changed"](), 409, code);
		}
		throw err;
	}
	return { ok: true };
}

/** Answer a waiting permission request. Blocking: the agent holds until this lands.
 * `childSessionId` answers a subagent's ask (labelled with it by the stream) in
 * that subagent's own name. */
export async function respondPermission(
	deviceId: string,
	agentId: string,
	requestId: string,
	decision: PermissionDecision,
	childSessionId?: string,
	/** A relay card's ticket (ADR 0121): binds the answer to the card the user saw. */
	ticket?: string,
	/** The digest of the ask as the user saw it: one that changed since is not allowed. */
	shown?: string
): Promise<{ ok: boolean; alreadyResolved?: boolean }> {
	return answerAsk({
		computerId: deviceId,
		agentId: childSessionId ?? agentId,
		id: requestId,
		...(decision === "reject"
			? { action: "decline" }
			: {
					action: "accept",
					content: {
						scope: decision,
						...(shown ? { shown } : {}),
						...(ticket ? { ticket } : {}),
					},
				}),
	});
}

/** The opencode rules in force for this agent's session, its mode, its
 * exceptions and the machine's ceiling. A read: what this returns is the
 * truth, whatever any write asked for. 404s (`CodeApiError.status === 404`) on a machine whose
 * galopin predates the op — the Permissions line hides in that case. */
export async function getPermissionRules(
	deviceId: string,
	agentId: string
): Promise<PermissionRulesResult> {
	const { permissions, exceptions, ...rules } = await agentV3<AgentRules>(
		`/agents/rules?${where(deviceId, { agentId })}`
	);
	return {
		...rules,
		...(permissions ? { mode: permissions } : {}),
		savedApprovals: exceptions.map(({ agentId: sessionId, ...saved }) => ({ ...saved, sessionId })),
	} as PermissionRulesResult;
}

type AgentRules = z.output<typeof getAgentRulesEndpoint.response>;

/** Forget one exception (an "Always allow" on a card), so that command asks
 * again. A tightening, like nothing else here that touches permissions. */
export async function removeSavedApproval(
	deviceId: string,
	agentId: string,
	approvalId: string
): Promise<{ ok: boolean }> {
	await agentV3(`/agents/rules?${where(deviceId, { agentId, ruleId: approvalId })}`, {
		method: "DELETE",
	});
	return { ok: true };
}

/** The user-question tool design's own approval — the SAME "accept"/
 * "decline" vocabulary AskQuestion.svelte's onanswer prop already emits;
 * answers (one array of chosen labels per question, in order) only on
 * accept. */
export async function respondQuestion(
	deviceId: string,
	agentId: string,
	requestId: string,
	decision: "accept" | "decline",
	answers?: string[][],
	childSessionId?: string,
	shown?: string
): Promise<{ ok: boolean; alreadyResolved?: boolean }> {
	return answerAsk({
		computerId: deviceId,
		agentId: childSessionId ?? agentId,
		id: requestId,
		action: decision,
		...(decision === "accept"
			? {
					content: {
						...(shown ? { shown } : {}),
						...Object.fromEntries((answers ?? []).map((chosen, i) => [`q${i}`, chosen])),
					},
				}
			: {}),
	});
}

// -- archival: leaving the daemon's active lists ------------------------------
//
// Both removals are the daemon's own archive operations. An archived session
// disappears from every daemon listing — which is where the tree reads from —
// with its transcript archived on the daemon, and nothing on the person's disk
// changes; a deleted workspace goes the same way and takes its sessions with
// it. Callers confirm first and redraw the tree from the daemon afterwards.

/** Archive one session. The row leaves the tree when the daemon is re-read.
 * The computer's archive is its delete. */
export async function archiveAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return deleteAgent(deviceId, agentId);
}

/** Delete a session for good: unlike archive, its attachments go with it.
 * The row leaves the tree when the daemon is re-read. */
export async function deleteAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	await agentV3(`/agents?${where(deviceId, { agentId })}`, { method: "DELETE" });
	return { ok: true };
}

/** Keep a session as its own: it no longer belongs to the chat that started it. */
export async function detachAgent(deviceId: string, agentId: string): Promise<void> {
	await agentV3(`/agents/conversations?${where(deviceId, { agentId })}`, { method: "DELETE" });
}

/**
 * A fork handoff (parity plan §4.2(a)): a new session — on `targetDevice`
 * when given, else the source's own device — seeded with `prompt` and,
 * when `carry`, the source transcript as a markdown attachment (curated up
 * to `uptoMessageId` when given). `deviceId` in the answer is the session's
 * own device: the caller (the "Hand off…" dialog) navigates there, which
 * differs from the source device on a cross-device handoff.
 */
export async function handoffAgent(
	deviceId: string,
	agentId: string,
	input: {
		prompt: string;
		carry: boolean;
		targetDevice?: string;
		workspaceId?: string;
		modeId?: string;
		modelId?: string;
		uptoMessageId?: string;
		pasted?: boolean;
		/** A native fork on the same computer and workspace (capability `fork`). */
		native?: boolean;
	}
): Promise<{ agent: CodeAgentSession; deviceId: string }> {
	const { targetDevice, ...rest } = input;
	const answer = await agentV3<{ computerId: string; agent: AgentRow }>("/agents/handoff", {
		method: "POST",
		body: { computerId: deviceId, agentId, targetComputerId: targetDevice, ...rest },
		badInput: agentsHandoff.bodyError,
	});
	return { agent: sessionRow(answer.agent), deviceId: answer.computerId };
}

/** Rename an agent: the daemon's updateAgent name. */
export async function renameAgent(
	deviceId: string,
	agentId: string,
	name: string
): Promise<{ ok: true }> {
	await update(deviceId, agentId, { name }, agentsName.bodyError);
	return { ok: true };
}

/** What the gateway metered for this session, and for one turn when `turn`
 * says when it began (and ended) on this page's clock — sent as durations, so
 * the gateway's clock decides. Never throws for "no figures": the answer says
 * `available: false`. */
export async function getAgentGatewayUsage(
	deviceId: string,
	agentId: string,
	turn: TurnSpan | null = null
): Promise<GatewayUsageResponse> {
	return agentV3(
		`/agents/usage?${where(deviceId, { agentId })}${turnQuery(turn, Date.now())}`
	) as Promise<GatewayUsageResponse>;
}

/** The sessions some chats own, to ask about them before the chats are deleted. */
export async function listStartedAgents(
	scope: { conversationIds: string[] } | { projectIds: string[] } | { all: true },
	signal?: AbortSignal
): Promise<StartedAgentItem[]> {
	const query = new URLSearchParams(
		"projectIds" in scope
			? { projectIds: scope.projectIds.join(",") }
			: "conversationIds" in scope
				? { conversationIds: scope.conversationIds.join(",") }
				: { all: "true" }
	);
	const { items } = await agentV3<{ items: StartedAgentItem[] }>(`/agents/started?${query}`, {
		...(signal ? { signal } : {}),
	});
	return items;
}

/** Which chat owns each session, for the sidebar (`/api/v3/agents/conversations`), those of
 * archived chats and the sessions the user kept as their own included. */
export async function listSessionChats(): Promise<{
	links: {
		deviceId: string;
		sessionId: string;
		conversationId: string;
		archived?: boolean;
		detached?: boolean;
	}[];
}> {
	const items = await allPages<AgentConversationItem>(
		"/agents/conversations",
		new URLSearchParams({ includeArchived: "true", includeDetached: "true", limit: "500" }),
		{ signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) }
	).catch((err: unknown) => {
		throw panelRefusal(err);
	});
	return {
		links: items.map(({ computerId, agentId, conversationId, archived, detached }) => ({
			deviceId: computerId,
			sessionId: agentId,
			conversationId,
			...(archived ? { archived } : {}),
			...(detached ? { detached } : {}),
		})),
	};
}
