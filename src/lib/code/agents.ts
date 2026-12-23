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
	agentsArchive,
	agentsCancel,
	agentsChanges,
	agentsCommand,
	agentsCommands,
	agentsCompact,
	agentsCreate,
	agentsDelete,
	agentsDequeue,
	agentsDiff,
	agentsEffort,
	agentsGet,
	agentsHandoff,
	agentsHistory,
	agentsList,
	agentsMessages,
	agentsMode,
	agentsModel,
	agentsName,
	agentsPermissionMode,
	agentsPermissionReply,
	agentsPermissionRules,
	agentsQuestionReply,
	agentsRemoveApproval,
	agentsReviewMarks,
	agentsRevert,
	agentsSaveReviewMark,
	agentsSubagentTimeline,
	agentsSubagents,
	agentsUnrevert,
	permissionsPending,
	profilesGet,
	profilesSet,
	providersList,
	providersModels,
	providersModes,
	workspacesAgents,
} from "#lib/codeContract.ts";
import type {
	AgentStreamUpdate,
	CodeAgentSession,
	CodeCommand,
	CodeFileChange,
	CodeChanges,
	CodeProviderMode,
	CodeProviderModel,
	CodeSubagent,
} from "#lib/types/CodeAgent.ts";
import { type GatewayUsageResponse, type TurnSpan, turnQuery } from "#lib/utils/gatewayUsage.ts";
import { CodeApiError, STALE_SIGN_IN, call, root, unwrap } from "#lib/code/client.ts";
import { allPages } from "#lib/code/pages.ts";
import { deviceRow, runsAgents } from "#lib/code/deviceRow.ts";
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

export async function listDevices(): Promise<{ devices: CodeDeviceView[] }> {
	const signal = AbortSignal.timeout(DEVICE_TIMEOUT_MS);
	const computers = await allPages<ComputerItem>(
		"/computers",
		new URLSearchParams({ include: "agents", limit: "100" }),
		{ signal }
	);
	// The most recently heard of first, as the panel has always listed them.
	const newest = [...computers]
		.filter(runsAgents)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return { devices: newest.map(deviceRow) };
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
	const query = new URLSearchParams({
		device: deviceId,
		...(sessionId ? { session: sessionId } : {}),
	});
	return unwrap(
		await fetch(`${root()}/connectors?${query}`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
}

export async function setSessionConnectors(
	deviceId: string,
	sessionId: string,
	keys: string[]
): Promise<{ selected: string[] }> {
	return unwrap(
		await fetch(`${root()}/connectors`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ deviceId, sessionId, keys }),
			signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
		})
	);
}

/** Whether a reviewer stands behind Auto here, and the user's own rows. */
export async function getAutoApproval(): Promise<{
	available: boolean;
	perClass: Record<
		import("#lib/types/machineProtocol.ts").PermissionClass,
		import("#lib/types/AgentReview.ts").ReviewAnswerer
	>;
	degraded?: boolean;
	noDecisionModel?: boolean;
	/** "New coding sessions" in Settings: where a new session begins and with which model (null: the computer's default). */
	sessionStart?: {
		step: import("#lib/types/machineProtocol.ts").PermissionStep;
		modelId: string | null;
	};
}> {
	return unwrap(
		await fetch(`${root()}/auto-approval`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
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
	return call(agentsList, { query: { device: deviceId } });
}

/** Coding sessions in one workspace. Live on the daemon; never cached here. */
export async function listWorkspaceAgents(
	deviceId: string,
	workspaceId: string
): Promise<{ agents: CodeAgentSession[] }> {
	return call(workspacesAgents, { params: { id: workspaceId }, query: { device: deviceId } });
}

/** The backend ids this machine actually runs, from `hello` (spec §5).
 * `enrollmentExpired` is the paired device row's own `credentialState`. */
export async function listProviders(
	deviceId: string
): Promise<{ providers: Array<{ id: string; available: boolean; enrollmentExpired: boolean }> }> {
	return call(providersList, { query: { device: deviceId } });
}

/** Whether a device's credential is answering as good: `"ok"` when the
 * paired row's `credentialState` (kept live by every `hello`/`credential`
 * frame the machine sends, spec §5) is not `"expired"`, `"expired"` when it
 * is, and `"unreachable"` for a device this deployment cannot currently read
 * at all. Nothing here makes a network call: the device row already
 * carries the answer. */
export type EnrollmentCheck = "ok" | "expired" | "unreachable";

/** The backend's modes — its own permission vocabulary (opencode: plan,
 * build, …), as the machine lists it. */
/** The backend's modes, as the machine lists them. With a workspace named, an engine lists what
 * it knows for that folder first (ACP engines answer per folder); none otherwise. */
export async function listProviderModes(
	deviceId: string,
	provider: string,
	workspaceId?: string
): Promise<{ modes: CodeProviderMode[] }> {
	return call(providersModes, {
		params: { provider },
		query: { device: deviceId, workspace: workspaceId || undefined },
	});
}

/** The provider's models, as the daemon reports them (selectable only). */
export async function listProviderModels(
	deviceId: string,
	provider: string,
	workspaceId?: string
): Promise<{ models: CodeProviderModel[]; hidden?: number }> {
	return call(providersModels, {
		params: { provider },
		query: { device: deviceId, workspace: workspaceId || undefined },
	});
}

/** The machine's delegate profiles (a name and a model each, one default). A
 * galopin that predates them answers 404, an offline one 502. */
export async function getDelegateProfiles(deviceId: string): Promise<DelegateProfiles> {
	return call(profilesGet, { query: { device: deviceId } });
}

/** Replace the machine's delegate profiles, whole; the machine validates and
 * answers the stored set. */
export async function setDelegateProfiles(
	deviceId: string,
	set: DelegateProfiles
): Promise<DelegateProfiles> {
	return call(profilesSet, { query: { device: deviceId }, body: set });
}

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
	return call(agentsCreate, { query: { device: deviceId }, body: input });
}

/** One agent's current record (title, provider, state, the session's
 * `permissionMode`), with the working directory beside it. */
export async function getAgent(
	deviceId: string,
	agentId: string
): Promise<{
	agent: CodeAgentSession;
	cwd: string;
	/** The paired device row's own `credentialState === "expired"` (spec §5),
	 * read fresh alongside this snapshot. */
	enrollmentExpired: boolean;
}> {
	return call(agentsGet, { params: { id: agentId }, query: { device: deviceId } });
}

export async function getAgentDiff(
	deviceId: string,
	agentId: string
): Promise<{ files: CodeFileChange[] }> {
	return call(agentsDiff, { params: { id: agentId }, query: { device: deviceId } });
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
	return call(agentsReviewMarks, { params: { id: agentId }, query: { device: deviceId, turn } });
}

export async function saveReviewMark(
	deviceId: string,
	agentId: string,
	turn: string,
	path: string,
	mark: CodeReviewMark
): Promise<void> {
	await call(agentsSaveReviewMark, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { turn, path, ...mark },
	});
}

/** What the agent changed in one turn (the turn holding `messageId`), or, with none, since the
 * machine first saw the session. */
export async function getAgentChanges(
	deviceId: string,
	agentId: string,
	messageId?: string
): Promise<CodeChanges> {
	return call(agentsChanges, {
		params: { id: agentId },
		query: { device: deviceId, messageId },
	});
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
	return call(agentsSubagents, { params: { id: agentId }, query: { device: deviceId } });
}

/** The open agent's slash commands from the machine (PROTOCOL.md §6
 * backend.commands): origins, shell facts and template hashes — and never
 * a template. A backend without the capability 404s; the composer reads
 * that as "panel commands only". */
export async function listAgentCommands(
	deviceId: string,
	agentId: string
): Promise<{ commands: CodeCommand[] }> {
	return call(agentsCommands, { params: { id: agentId }, query: { device: deviceId } });
}

/** Run one slash command in the open agent (PROTOCOL.md §6
 * session.command): accepted at once, the turn streams as events. The
 * machine's gates answer 404 (unknown), 409 (the template changed since it
 * was reviewed), 403 (a policy veto — the shell one names the enroll flag)
 * and 400 (a busy session, malformed arguments). */
export async function runAgentCommand(
	deviceId: string,
	agentId: string,
	input: { name: string; arguments: string; messageId?: string; templateHash?: string }
): Promise<{ ok: boolean }> {
	return call(agentsCommand, { params: { id: agentId }, query: { device: deviceId }, body: input });
}

/**
 * Every pending permission and question on one machine, with the session
 * context to render and deep-link each — the Needs-you inbox's one round
 * trip per machine (`permissions.pending`). A read of live machine state,
 * never a queue: answering uses `respondPermission`/`respondQuestion`,
 * whose stream events clear the ask everywhere.
 */
export async function listPendingApprovals(
	deviceId: string
): Promise<{ permissions: PendingPermission[]; questions: PendingQuestion[] }> {
	return call(permissionsPending, { query: { device: deviceId } });
}

export type { PendingPermission, PendingQuestion };

/** One subagent's own transcript, as agent frames for the chat's fold. */
export async function fetchSubagentTimeline(
	deviceId: string,
	agentId: string,
	subagentId: string
): Promise<{ updates: AgentStreamUpdate[] }> {
	return call(agentsSubagentTimeline, {
		params: { id: agentId, subId: subagentId },
		query: { device: deviceId },
	});
}

/** One older page of a session's transcript (§6 `session.history`), as
 * agent frames for the chat's fold. `before` is the caller's oldest loaded
 * message's id; the answer names the next cursor in `before`, and `hasMore`
 * says whether another page exists behind it. */
export async function fetchAgentHistory(
	deviceId: string,
	agentId: string,
	before: string,
	limit: number
): Promise<{ updates: AgentStreamUpdate[]; hasMore: boolean; before?: string }> {
	return call(agentsHistory, {
		params: { id: agentId },
		query: { device: deviceId, before, limit: String(limit) },
	});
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
	/** The client's own id for the user message this creates — the key
	 * attachments (images/files) will key off once the attachment store
	 * lands. Left unset, the server mints one. */
	messageId?: string
): Promise<{ ok: boolean }> {
	return call(agentsMessages, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { text, ...(messageId ? { messageId } : {}) },
	});
}

/** Switch the open agent's mode. A provider refusal comes back as the
 * notice text (null when applied without comment). */
export async function setAgentMode(
	deviceId: string,
	agentId: string,
	modeId: string
): Promise<{ ok: boolean; notice: string | null }> {
	return call(agentsMode, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { modeId },
	});
}

/** Switch the open agent's model (`null` resets to the provider's default). */
export async function setAgentModel(
	deviceId: string,
	agentId: string,
	modelId: string | null
): Promise<{ ok: boolean }> {
	return call(agentsModel, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { modelId },
	});
}

/** Set the session's blanket Deny / Ask / Allow, until changed. The machine
 * decides what it means (the ceiling still caps it, the untouched set keeps its
 * own rules) and refuses a subagent's id: it follows its root. The answer is
 * only the POST's receipt: the selector claims the new mode when the refreshed
 * agent snapshot agrees, never from this call. */
export async function setPermissionMode(
	deviceId: string,
	agentId: string,
	mode: PermissionMode,
	/** ADR 0109: `ask` with `auto` is the Auto step (Cerea adds the user's per-class map). */
	opts: { auto?: boolean } = {}
): Promise<{ ok: boolean }> {
	return call(agentsPermissionMode, {
		params: { id: agentId },
		query: { device: deviceId },
		body: opts.auto ? { mode, auto: true } : { mode },
	});
}

/** Stop the agent's live turn — the way out of a runaway run and of a
 * permission prompt nobody wants to answer. The answer is the POST's
 * receipt, nothing more: the turn's end (`turn_canceled`) and the denied
 * resolutions of any outstanding permission requests arrive on the
 * transcript stream, which is the source of truth. */
export async function cancelAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return call(agentsCancel, { params: { id: agentId }, query: { device: deviceId }, body: {} });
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
	return call(agentsDequeue, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { id },
	});
}

/** Manual context compaction ("Compact now", M3). The transcript records the
 * result (a `compaction` marker part, per the machine's own event stream);
 * this only carries the request. 404s (`CodeApiError.status === 404`) when
 * the backend has no `compact` capability — the meter hides the button in
 * that case, so a caller reaching this without checking is the exception. */
export async function compactAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return call(agentsCompact, { params: { id: agentId }, query: { device: deviceId }, body: {} });
}

/** Set the thinking effort sent with the agent's prompts; null = the model's default. */
export async function setAgentEffort(
	deviceId: string,
	agentId: string,
	effort: string | null
): Promise<{ ok: boolean }> {
	return call(agentsEffort, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { effort },
	});
}

/** Roll the agent back to just before one of its user messages (retry and
 * rollback; capability `revert`). The transcript must re-sync afterwards. */
export async function revertAgent(
	deviceId: string,
	agentId: string,
	messageId: string
): Promise<{ ok: boolean }> {
	return call(agentsRevert, {
		params: { id: agentId },
		query: { device: deviceId },
		body: { messageId },
	});
}

/** Undo the last rollback, before any new prompt. */
export async function unrevertAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return call(agentsUnrevert, { params: { id: agentId }, query: { device: deviceId }, body: {} });
}

/** Answer a waiting permission request. Blocking: the agent holds until this lands.
 * `childSessionId` answers a subagent's ask (labelled with it by the stream
 * bridge) — the reply is forwarded to the child's own request. */
export async function respondPermission(
	deviceId: string,
	agentId: string,
	requestId: string,
	decision: PermissionDecision,
	childSessionId?: string,
	/** A relay card's ticket (ADR 0121): binds the answer to the card the user saw. */
	ticket?: string
): Promise<{ ok: boolean; alreadyResolved?: boolean }> {
	return call(agentsPermissionReply, {
		params: { id: agentId, requestId },
		query: { device: deviceId },
		body: {
			decision,
			...(childSessionId ? { childSessionId } : {}),
			...(ticket ? { ticket } : {}),
		},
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
	return call(agentsPermissionRules, { params: { id: agentId }, query: { device: deviceId } });
}

/** Forget one exception (an "Always allow" on a card), so that command asks
 * again. A tightening, like nothing else here that touches permissions. */
export async function removeSavedApproval(
	deviceId: string,
	agentId: string,
	approvalId: string
): Promise<{ ok: boolean }> {
	return call(agentsRemoveApproval, {
		params: { id: agentId, approvalId },
		query: { device: deviceId },
	});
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
	childSessionId?: string
): Promise<{ ok: boolean }> {
	return call(agentsQuestionReply, {
		params: { id: agentId, requestId },
		query: { device: deviceId },
		body: {
			decision,
			...(answers ? { answers } : {}),
			...(childSessionId ? { childSessionId } : {}),
		},
	});
}

// -- archival: leaving the daemon's active lists ------------------------------
//
// Both removals are the daemon's own archive operations, named by the path
// alone (no body). An archived session disappears from every daemon listing
// — which is where the tree reads from — with its transcript archived on the
// daemon, and nothing on the person's disk changes; a deleted workspace goes
// the same way and takes its sessions with it. Callers confirm first and
// redraw the tree from the daemon afterwards.

/** Archive one session. The row leaves the tree when the daemon is re-read. */
export async function archiveAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return call(agentsArchive, { params: { id: agentId }, query: { device: deviceId } });
}

/** Delete a session for good: unlike archive, its attachments go with it.
 * The row leaves the tree when the daemon is re-read. */
export async function deleteAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return call(agentsDelete, { params: { id: agentId }, query: { device: deviceId } });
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
		/** A native fork on the same computer and workspace (capability `fork`). */
		native?: boolean;
	}
): Promise<{ agent: CodeAgentSession; deviceId: string }> {
	return call(agentsHandoff, { params: { id: agentId }, query: { device: deviceId }, body: input });
}

/** Rename an agent: the daemon's updateAgent name. */
export async function renameAgent(
	deviceId: string,
	agentId: string,
	name: string
): Promise<{ ok: true }> {
	return call(agentsName, { params: { id: agentId }, query: { device: deviceId }, body: { name } });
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
	return unwrap(
		await fetch(
			`${root()}/agents/${encodeURIComponent(agentId)}/usage?device=${encodeURIComponent(deviceId)}${turnQuery(turn, Date.now())}`
		)
	);
}
