/**
 * Talking to the coding-agent panel from a page, through this app's own endpoints.
 *
 * Changing a computer (confirm, remove, upgrade, its switches) goes to `/api/v3/computers`; every
 * other call goes to `/api/v2/code/<path>`. Pairing rows are brokered by Cerea
 * itself (per-user Mongo records); live agent state is forwarded to the
 * paired machine over the socket it dialled out on (spec §8). Either way
 * the browser holds no secret — putting one on the page would make every
 * extension a machine client.
 *
 * Responses from these endpoints use the superjson wire format (Dates stay
 * Dates); errors carry the server's own message, written for whoever caused
 * them, and are not replaced with a generic "request failed".
 */

import type {
	FileEntry,
	FilesFindResult,
	FilesGrepResult,
	FilesListResult,
	FilesReadResult,
	FilesStatusResult,
	GitBranchResult,
	GitCommitResult,
	GitDiffResult,
	GitStatusResult,
	PendingPermission,
	PendingQuestion,
	PermissionMode,
	PermissionRulesResult,
	Terminal,
} from "#lib/types/machineProtocol.ts";
import superjson from "superjson";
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
	filesContent,
	filesDelete,
	filesDownload,
	filesFind,
	filesGrep,
	filesList,
	filesRaw,
	filesStat,
	filesStatus,
	filesUploadAbort,
	filesUploadBegin,
	filesUploadChunk,
	filesUploadCommit,
	filesWrite,
	filesZip,
	gitBranch as gitBranchEntry,
	gitBranches as gitBranchesEntry,
	gitCommit as gitCommitEntry,
	gitDiff as gitDiffEntry,
	gitStage as gitStageEntry,
	gitStatus as gitStatusEntry,
	gitUnstage as gitUnstageEntry,
	permissionsPending,
	profilesGet,
	profilesSet,
	providersList,
	providersModels,
	providersModes,
	terminalsClose,
	terminalsList,
	terminalsOpen,
	terminalsRename,
	terminalsTicket,
	workspacesAgents,
	workspacesArchive,
	workspacesCreate,
	workspacesList,
	workspacesSuggest,
	workspacesTitle,
	type CodeEndpoint,
	type CodeInput,
	type CodeResponse,
} from "#lib/codeContract.ts";
import type { DelegateProfiles } from "#lib/types/machineProtocol.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import { type GatewayUsageResponse, type TurnSpan, turnQuery } from "#lib/utils/gatewayUsage.ts";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import type {
	CodeAgentSession,
	CodeCommand,
	CodeDirectory,
	CodeFileChange,
	CodeChanges,
	CodeProviderMode,
	CodeProviderModel,
	CodeSubagent,
	CodeWorkspace,
} from "#lib/types/CodeAgent.ts";

import type { Recurrence, ScheduleRunView, ScheduleView } from "#lib/types/Schedule.ts";

export type { CodeCommand, CodeProviderMode, CodeProviderModel };
export type { Recurrence, ScheduleRunView, ScheduleView };

export type { CodeDeviceView };

/** `/status`: whether this page may use /code right now, and where to sign in
 * again if not. The one /code call a stale session may make. Folds the answer
 * into the shared `codeReauth` store; a failure to ask leaves the page
 * proceeding (the first real call will say if it is stale). */
let statusInflight: Promise<void> | null = null;
export function loadCodeStatus(force = false): Promise<void> {
	// Asked once per page: later callers (the sidebar and the panel both ask)
	// share the answer, which `codeReauth.checked` records.
	if (!force && codeReauth.checked) return Promise.resolve();
	if (!force && statusInflight) return statusInflight;
	statusInflight = (async () => {
		try {
			const response = await fetch(`${root()}/status`);
			if (response.ok) {
				applyCodeStatus(superjson.parse<CodeStatus>(await response.text()));
				return;
			}
		} catch {
			/* offline or a transient failure: proceed, a real call will say */
		}
		applyCodeStatus({ enabled: true, fresh: true, reauthPath: codeReauthPathFallback() });
	})().finally(() => {
		statusInflight = null;
	});
	return statusInflight;
}

function codeReauthPathFallback(): string {
	return `${base}/login?reauth=1&next=${base}/code`;
}

export class CodeApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** The API's error code, where the answer had one. */
		readonly code?: string
	) {
		super(message);
		this.name = "CodeApiError";
	}
}

/** Whether a 401's body is the /code guard's `reauth_required` (a superjson
 * body, like every other answer from these routes). */
function isReauthBody(text: string): boolean {
	try {
		return (superjson.parse(text) as { code?: string } | null)?.code === "reauth_required";
	} catch {
		return false;
	}
}

async function unwrap<T>(response: Response): Promise<T> {
	const text = await response.text();
	// The sign-in is too old for /code: flip the shared flag so the whole panel
	// drops what it holds and shows the one card, whichever call noticed first.
	if (response.status === 401 && isReauthBody(text)) {
		flagCodeReauth();
		throw new CodeApiError("Your sign-in is older than 7 days. Sign in again.", 401);
	}
	if (!response.ok) {
		let message = text || `The request failed with status ${response.status}.`;
		try {
			const parsed = JSON.parse(text) as { message?: string; error?: { message?: string } };
			message = parsed.message ?? parsed.error?.message ?? message;
		} catch {
			/* not JSON — the raw text is the best available */
		}
		throw new CodeApiError(message, response.status);
	}
	return (text ? superjson.parse<T>(text) : null) as T;
}

const root = () => `${base}/api/v2/code`;

// -- the contract's client (ADR 0165) -------------------------------------------------------------
//
// Every `/v1/` call below is `call(entry, input)`: the path, the query and the body are the
// contract entry's (`#lib/codeContract.ts`), so a route that changes its shape fails type checking
// here as well as in its own file. `request` answers the `Response` for the few callers that read
// a status themselves (a save's 409, a commit's refused hook); `urlFor` is the URL of an answer
// that is bytes (a download, an image) and is used as a link.

type CallInput<E extends CodeEndpoint> =
	// eslint-disable-next-line @typescript-eslint/no-empty-object-type
	({} extends CodeInput<E>["params"]
		? { params?: undefined }
		: { params: CodeInput<E>["params"] }) & {
		query: CodeInput<E>["query"];
	} & (E["body"] extends undefined ? { body?: undefined } : { body: CodeInput<E>["body"] });

interface CallOptions {
	signal?: AbortSignal;
	/** The raw bytes of an upload chunk. */
	bytes?: Blob;
}

/** The URL of an endpoint for these inputs, under this app's base. */
function urlFor<E extends CodeEndpoint>(entry: E, input: CallInput<E>): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(input.query as Record<string, unknown>)) {
		if (value !== undefined && value !== null) query.append(key, String(value));
	}
	return `${root()}/${entry.path((input.params ?? {}) as never)}?${query}`;
}

/** Send the request and answer the response, whatever its status. */
function request<E extends CodeEndpoint>(
	entry: E,
	input: CallInput<E>,
	options: CallOptions = {}
): Promise<Response> {
	const url = urlFor(entry, input);
	if (entry.method === "GET")
		return options.signal ? fetch(url, { signal: options.signal }) : fetch(url);
	const init: RequestInit = { method: entry.method };
	if (entry.method === "POST") {
		init.headers = {
			"content-type": entry.raw ? "application/octet-stream" : "application/json",
		};
		if (entry.raw) init.body = options.bytes;
		else if (input.body !== undefined) init.body = JSON.stringify(input.body);
	}
	if (options.signal) init.signal = options.signal;
	return fetch(url, init);
}

/** In a development build the answer is checked against the contract and a mismatch is logged;
 * tests check every route's answer on the server, and a production build never checks. */
const CHECK_RESPONSES = import.meta.env.DEV && import.meta.env.MODE !== "test";

async function call<E extends CodeEndpoint>(
	entry: E,
	input: CallInput<E>,
	options?: CallOptions
): Promise<CodeResponse<E>> {
	const data = await unwrap<CodeResponse<E>>(await request(entry, input, options));
	if (CHECK_RESPONSES) {
		const checked = entry.response.safeParse(data);
		if (!checked.success) {
			console.error(
				`The ${entry.name} answer is not what its contract says.`,
				checked.error.issues
			);
		}
	}
	return data;
}

/** Which chat started each session, for the sidebar (`/api/v2/code/session-chats`). */
export async function listSessionChats(): Promise<{
	links: { deviceId: string; sessionId: string; conversationId: string }[];
}> {
	return unwrap(
		await fetch(`${root()}/session-chats`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
}

/** Device calls give up after this long, so a hung request surfaces as an
 * error instead of leaving a button busy until the page is reloaded. */
const DEVICE_TIMEOUT_MS = 20_000;

export async function listDevices(): Promise<{ devices: CodeDeviceView[] }> {
	return unwrap(
		await fetch(`${root()}/devices`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
}

const STALE_SIGN_IN = "Your sign-in is older than 7 days. Sign in again.";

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

/** Working directories the daemon serves agents from. */
export async function listWorkspaces(deviceId: string): Promise<{ workspaces: CodeWorkspace[] }> {
	return call(workspacesList, { query: { device: deviceId } });
}

/** Directory autocomplete for the "Add workspace" dialog's path field, as
 * the daemon sees its own filesystem. */
export async function suggestWorkspaceDirectories(
	deviceId: string,
	prefix: string
): Promise<{ directories: CodeDirectory[] }> {
	return call(workspacesSuggest, { query: { prefix, device: deviceId } });
}

/** A workspace backed by an existing directory on the daemon's machine, or
 * a fresh `git worktree` of another workspace. */
export async function createWorkspace(
	deviceId: string,
	input:
		| { path: string; title?: string }
		| { worktree: { from: string; branch: string; base?: string }; title?: string }
): Promise<{ workspace: CodeWorkspace }> {
	return call(workspacesCreate, { query: { device: deviceId }, body: input });
}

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

/** One directory of a workspace, read-only (the /code explorer, ADR 0090). */
export async function listWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<FilesListResult> {
	return call(filesList, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** A range of one file; an image's bytes come from `workspaceFileRawUrl`. */
export async function readWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	offset = 0
): Promise<FilesReadResult> {
	return call(filesContent, {
		params: { id: workspaceId },
		query: { device: deviceId, path, offset: String(offset) },
	});
}

/** files.write's conflict (409): the file changed on disk since it was read
 * (or appeared, or went). `revision` is what is on disk now (null: no file),
 * the base to save against to overwrite it. */
export class FileConflictError extends CodeApiError {
	constructor(
		message: string,
		readonly revision: string | null
	) {
		super(message, 409);
		this.name = "FileConflictError";
	}
}

/** Save a text file from the editor (files.write, §9.3): only while the file
 * is still at `baseRevision` (null: must not exist yet). Answers the entry as
 * written, with its new revision; throws `FileConflictError` on a 409. */
export async function writeWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	content: string,
	baseRevision: string | null
): Promise<{ entry: FileEntry }> {
	const response = await request(filesWrite, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { path, content, encoding: "utf-8", baseRevision },
	});
	if (response.status === 409) {
		let body: { message?: string; revision?: string | null } = {};
		try {
			body = superjson.parse(await response.text()) ?? {};
		} catch {
			/* not ours: the generic conflict below */
		}
		throw new FileConflictError(
			body.message ?? "The file changed on disk.",
			typeof body.revision === "string" ? body.revision : null
		);
	}
	return unwrap(response);
}

/**
 * Upload one file of any type, up to 200 MiB, in 8 MiB chunks (files.upload.*,
 * §9.3): begin names `relPath` (it may hold "/", the folders made with
 * `mkdirs`) under the workspace folder `dir`; the chunks follow in order; the
 * commit puts the file in place. An existing file throws `FileConflictError`
 * (at begin, or at commit if it changed meanwhile) unless `overwrite`.
 * Aborting (the signal, or any failure) tells galopin to drop the partial file.
 */
export async function uploadWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	dir: string,
	relPath: string,
	file: File,
	opts: {
		overwrite?: boolean;
		mkdirs?: boolean;
		signal?: AbortSignal;
		onProgress?: (sent: number, total: number) => void;
	} = {}
): Promise<{ entry: FileEntry }> {
	const params = { id: workspaceId };
	const query = { device: deviceId };
	const begin = await request(
		filesUploadBegin,
		{
			params,
			query,
			body: {
				dir,
				path: relPath,
				size: file.size,
				overwrite: opts.overwrite === true,
				mkdirs: opts.mkdirs === true,
			},
		},
		{ signal: opts.signal }
	);
	if (begin.status === 409) throw new FileConflictError("The file already exists.", null);
	const { uploadId } = await unwrap<{ uploadId: string }>(begin);
	try {
		let sent = 0;
		opts.onProgress?.(0, file.size);
		while (sent < file.size) {
			const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
			const res = await request(
				filesUploadChunk,
				{ params, query: { ...query, uploadId, offset: String(sent) } },
				{ signal: opts.signal, bytes: file.slice(sent, end) }
			);
			await unwrap(res);
			sent = end;
			opts.onProgress?.(sent, file.size);
		}
		const commit = await request(
			filesUploadCommit,
			{ params, query, body: { uploadId, path: relPath } },
			{ signal: opts.signal }
		);
		if (commit.status === 409) throw new FileConflictError("The file already exists.", null);
		return await unwrap<{ entry: FileEntry }>(commit);
	} catch (err) {
		// Best effort, and never cancelled by the signal that stopped us.
		void request(filesUploadAbort, { params, query, body: { uploadId } }).catch(() => undefined);
		throw err;
	}
}

/** A folder as a zip (files.zip.*, §9.3): an attachment, streamed. Use as an
 * `<a href download>`. */
export function workspaceFileZipUrl(deviceId: string, workspaceId: string, path: string): string {
	return urlFor(filesZip, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** The workspace's git status, for the tree's badges. */
export async function workspaceFileStatus(
	deviceId: string,
	workspaceId: string
): Promise<FilesStatusResult> {
	return call(filesStatus, { params: { id: workspaceId }, query: { device: deviceId } });
}

/** One file's entry (its `revision` among it): what the editor compares to
 * learn whether a file changed on disk without reading it. */
export async function statWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<{ entry: FileEntry }> {
	return call(filesStat, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** Quick open (files.find, ADR 0135): paths best match first. A galopin that
 * predates `fileSearch` answers 403 (`CodeApiError.status`). */
export async function findWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	signal?: AbortSignal
): Promise<FilesFindResult> {
	return call(
		filesFind,
		{ params: { id: workspaceId }, query: { device: deviceId, q: query } },
		{ signal }
	);
}

export interface GrepOptions {
	regex?: boolean;
	caseSensitive?: boolean;
	/** Only files matching this glob ("*.ts", "src/**"). */
	glob?: string;
}

/** Search in files (files.grep, ADR 0135): matching lines, in path order. */
export async function grepWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	options: GrepOptions = {},
	signal?: AbortSignal
): Promise<FilesGrepResult> {
	return call(
		filesGrep,
		{
			params: { id: workspaceId },
			query: {
				device: deviceId,
				q: query,
				regex: options.regex ? "true" : undefined,
				case: options.caseSensitive ? "true" : undefined,
				glob: options.glob || undefined,
			},
		},
		{ signal }
	);
}

/** The live-refresh stream (ADR 0135): server-sent `changed` events naming
 * the paths that changed under the folders of `paths`. Not `filesUrl`: its
 * own route, since it is a stream, not a request. */
export function workspaceFilesEventsUrl(
	deviceId: string,
	workspaceId: string,
	paths: string[]
): string {
	const query = new URLSearchParams({ device: deviceId });
	for (const p of paths) query.append("path", p);
	return `${root()}/workspaces/${encodeURIComponent(workspaceId)}/files-events?${query}`;
}

/** Deletes a file against the revision read (files.delete, §9.3): the change review's revert of a
 * file the agent created. A changed or missing file is a FileConflictError and nothing is removed. */
export async function deleteWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	baseRevision: string
): Promise<void> {
	const response = await request(filesDelete, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { path, baseRevision },
	});
	if (response.status === 409) {
		throw new FileConflictError("The file changed on disk.", null);
	}
	await unwrap(response);
}

// -- The small git panel (git.*, §9.3, ADR 0135) ----------------------------------

/** Changed, staged and untracked files plus the branch. A folder that is not a
 * git repository answers 400 with a plain message; a galopin without the `git`
 * capability answers 403 (`CodeApiError.status`). */
export async function gitStatus(deviceId: string, workspaceId: string): Promise<GitStatusResult> {
	return call(gitStatusEntry, { params: { id: workspaceId }, query: { device: deviceId } });
}

/** The two sides of one file as text: the index against the working file, or
 * (`staged`) HEAD against the index. */
export async function gitDiff(
	deviceId: string,
	workspaceId: string,
	path: string,
	staged: boolean
): Promise<GitDiffResult> {
	return call(gitDiffEntry, {
		params: { id: workspaceId },
		query: { device: deviceId, path, staged: String(staged) },
	});
}

export async function gitBranches(deviceId: string, workspaceId: string): Promise<GitBranchResult> {
	return call(gitBranchesEntry, { params: { id: workspaceId }, query: { device: deviceId } });
}

export async function gitStage(deviceId: string, workspaceId: string, paths: string[]) {
	return call(gitStageEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { paths },
	});
}

export async function gitUnstage(deviceId: string, workspaceId: string, paths: string[]) {
	return call(gitUnstageEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { paths },
	});
}

/** A commit that did not happen because a hook failed or ran too long:
 * `output` is the end of what git and the hooks printed. */
export class GitCommitError extends Error {
	constructor(
		message: string,
		readonly reason: "failed" | "timeout",
		readonly output: string
	) {
		super(message);
		this.name = "GitCommitError";
	}
}

/** Commits what is staged; the repository's hooks run (a failing one throws a `GitCommitError`). */
export async function gitCommit(
	deviceId: string,
	workspaceId: string,
	message: string
): Promise<GitCommitResult> {
	const response = await request(gitCommitEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { message },
	});
	if (response.status === 400) {
		const text = await response.clone().text();
		try {
			const body = superjson.parse<{ message?: string; reason?: string; output?: string }>(text);
			if (body && typeof body.output === "string") {
				throw new GitCommitError(
					body.message ?? "The commit did not happen.",
					body.reason === "timeout" ? "timeout" : "failed",
					body.output
				);
			}
		} catch (err) {
			if (err instanceof GitCommitError) throw err;
			/* not ours: the generic error below */
		}
	}
	return unwrap(response);
}

/** Creates a branch from HEAD and switches to it, or switches to an existing one. */
export async function gitSwitchBranch(
	deviceId: string,
	workspaceId: string,
	action: "create" | "switch",
	name: string
): Promise<GitBranchResult> {
	return call(gitBranchEntry, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { action, name },
	});
}

/** An image served as itself (raster types only, sandboxed). */
export function workspaceFileRawUrl(deviceId: string, workspaceId: string, path: string): string {
	return urlFor(filesRaw, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** A file as a download (files.download, §9.3): any type, served as an
 * attachment, never rendered. Use as an `<a href download>`. */
export function workspaceFileDownloadUrl(
	deviceId: string,
	workspaceId: string,
	path: string
): string {
	return urlFor(filesDownload, { params: { id: workspaceId }, query: { device: deviceId, path } });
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

/** Delete (archive) a workspace: its sessions go with it, local files stay.
 * `removeWorktree` additionally runs `git worktree remove` on the daemon
 * (only meaningful for a workspace that is itself a worktree); `force`
 * overrides git's own refusal when it has uncommitted changes. */
export async function archiveWorkspace(
	deviceId: string,
	workspaceId: string,
	options?: { removeWorktree?: boolean; force?: boolean }
): Promise<{ ok: boolean }> {
	return call(workspacesArchive, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: options ?? {},
	});
}

/** Rename a workspace: the daemon's setWorkspaceTitle, answering the title
 * as the daemon recorded it (`null` clears the custom name). */
export async function renameWorkspace(
	deviceId: string,
	workspaceId: string,
	title: string | null
): Promise<{ title: string | null }> {
	return call(workspacesTitle, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { title },
	});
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

// -- the terminal (ADR 0090, PROTOCOL.md §9) ----------------------------------

/** Raised only by `mintTerminalTicket`, when the session's OIDC `auth_time`
 * is stale or missing (ADR 0090 D6): the UI's cue to send the person
 * through the existing login (with a return URL) instead of showing a
 * generic failure. */
export class TerminalReauthRequired extends Error {
	constructor() {
		super("Sign in again to open a terminal.");
		this.name = "TerminalReauthRequired";
	}
}

export async function listWorkspaceTerminals(
	deviceId: string,
	workspaceId: string
): Promise<{ terminals: Terminal[] }> {
	return call(terminalsList, { params: { id: workspaceId }, query: { device: deviceId } });
}

export async function openTerminal(
	deviceId: string,
	workspaceId: string,
	input: { cols: number; rows: number; cwd?: string; title?: string }
): Promise<{ terminal: Terminal }> {
	return call(terminalsOpen, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: input,
	});
}

export async function renameTerminal(
	deviceId: string,
	terminalId: string,
	title: string
): Promise<{ terminal: Terminal }> {
	return call(terminalsRename, {
		params: { id: terminalId },
		query: { device: deviceId },
		body: { title },
	});
}

export async function closeTerminal(
	deviceId: string,
	terminalId: string,
	force = false
): Promise<{ ok: true }> {
	return call(terminalsClose, {
		params: { id: terminalId },
		query: { device: deviceId, force: force ? "true" : undefined },
	});
}

/**
 * Mints a single-use, 30s terminal connect ticket. Throws
 * `TerminalReauthRequired` when the session's `auth_time` is stale — the
 * caller sends the person through `${base}/login?next=<here>` and retries
 * once they're back, rather than showing this as an ordinary failure.
 */
export async function mintTerminalTicket(deviceId: string, terminalId: string): Promise<string> {
	const response = await request(terminalsTicket, {
		params: { id: terminalId },
		query: { device: deviceId },
		body: {},
	});
	// A body's response stream can only be read once — `response.text()`
	// below is the one read for this whole function, branch-independent, so
	// a 401 that isn't the reauth shape still falls through to a normal
	// CodeApiError instead of crashing on a second read.
	const text = await response.text();
	if (response.status === 401) {
		// The reauth body is a normal superjsonResponse (like every other
		// success-shaped payload from this forwarder — it's a 401 status
		// with an ordinary body, not a SvelteKit `error()` throw), so it
		// needs superjson.parse, not a bare JSON.parse.
		let code: string | undefined;
		try {
			code = (superjson.parse(text) as { code?: string }).code;
		} catch {
			/* not the reauth shape — falls through to the generic failure below */
		}
		if (code === "reauth_required") {
			// Older than the terminal's own window is older than /code's: the
			// whole panel is stale, not just this ticket.
			flagCodeReauth();
			throw new TerminalReauthRequired();
		}
	}
	if (!response.ok) {
		// Every other non-2xx here is a SvelteKit `error()` throw (plain
		// JSON `{message}`), same as `unwrap`'s own error branch.
		let message = text || `The request failed with status ${response.status}.`;
		try {
			message = (JSON.parse(text) as { message?: string }).message ?? message;
		} catch {
			/* not JSON — the raw text is the best available */
		}
		throw new CodeApiError(message, response.status);
	}
	const { ticket } = (text ? superjson.parse(text) : null) as { ticket: string };
	return ticket;
}

/**
 * The WebSocket URL for one terminal ticket, built the same base-aware way
 * the machine link's own endpoint is (ADR 0090 §5): `wss:`/`ws:` swapped in
 * for the page's own scheme, so it survives `APP_BASE=/chat` and a proxied
 * `https:` origin without any separate configuration.
 */
export function terminalSocketUrl(ticket: string, from?: number): string {
	const url = new URL(`${base}/api/v2/code/terminal`, location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("ticket", ticket);
	if (from !== undefined) url.searchParams.set("from", String(from));
	return url.toString();
}

// ── Scheduled actions ─────────────────────────────────────────────────────
// `/api/v2/code/schedules`: the caller's own timetable. Under the /code prefix,
// so a stale sign-in answers `reauth_required` here like everywhere else.

/** What the editor sends; the server validates all of it again. */
export interface ScheduleInput {
	/** What runs it; absent means a coding agent (every body before chat had none). */
	kind?: "agent" | "chat";
	name: string;
	prompt: string;
	recurrence: Recurrence;
	timezone: string;
	enabled?: boolean;
	/** Stop after this many runs; `null` clears the cap (absent leaves it as it is). */
	maxOccurrences?: number | null;
	target: Record<string, unknown>;
}

const jsonInit = (method: string, body?: unknown): RequestInit => ({
	method,
	headers: { "content-type": "application/json" },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export async function listSchedules(): Promise<{ schedules: ScheduleView[]; limit: number }> {
	return unwrap(await fetch(`${root()}/schedules`));
}

export async function createSchedule(input: ScheduleInput): Promise<{ schedule: ScheduleView }> {
	return unwrap(await fetch(`${root()}/schedules`, jsonInit("POST", input)));
}

export async function updateSchedule(
	id: string,
	patch: Partial<ScheduleInput>
): Promise<{ schedule: ScheduleView }> {
	return unwrap(
		await fetch(`${root()}/schedules/${encodeURIComponent(id)}`, jsonInit("PATCH", patch))
	);
}

export async function deleteSchedule(id: string): Promise<{ deleted: boolean }> {
	return unwrap(await fetch(`${root()}/schedules/${encodeURIComponent(id)}`, jsonInit("DELETE")));
}

/** One immediate run; the executor's overlap rule applies, so the answer may be a skip. */
export async function runScheduleNow(id: string): Promise<{ run: ScheduleRunView }> {
	return unwrap(
		await fetch(`${root()}/schedules/${encodeURIComponent(id)}/run`, jsonInit("POST", {}))
	);
}

export async function listScheduleRuns(
	id: string
): Promise<{ schedule: ScheduleView; runs: ScheduleRunView[] }> {
	return unwrap(await fetch(`${root()}/schedules/${encodeURIComponent(id)}/runs`));
}

/** The editor's preview: the next three run times, or why the recurrence is refused. */
export async function previewRecurrence(
	recurrence: Recurrence,
	timezone: string
): Promise<{ ok: true; description: string; next: Date[] } | { ok: false; error: string }> {
	return unwrap(
		await fetch(`${root()}/schedules/preview`, jsonInit("POST", { recurrence, timezone }))
	);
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
