/**
 * Talking to the coding-agent panel from a page, through this app's own endpoints.
 *
 * Every call goes to `/api/v2/code/<path>`. Pairing rows are brokered by Cerea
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
} from "$lib/types/machineProtocol";
import superjson from "superjson";
import { base } from "$app/paths";
import {
	applyCodeStatus,
	codeReauth,
	flagCodeReauth,
	type CodeStatus,
} from "$lib/stores/codeReauth.svelte";
import type { CodeDeviceView } from "$lib/server/codeDevices";
import type { DelegateProfiles } from "$lib/types/machineProtocol";
import type { AgentStreamUpdate } from "$lib/types/CodeAgent";
import { type GatewayUsageResponse, type TurnSpan, turnQuery } from "$lib/utils/gatewayUsage";
import { UPLOAD_CHUNK_BYTES } from "$lib/constants/transfer";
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
} from "$lib/types/CodeAgent";

import type { Recurrence, ScheduleRunView, ScheduleView } from "$lib/types/Schedule";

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
		readonly status: number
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

/** Device calls give up after this long, so a hung request surfaces as an
 * error instead of leaving a button busy until the page is reloaded. */
const DEVICE_TIMEOUT_MS = 20_000;

export async function listDevices(): Promise<{ devices: CodeDeviceView[] }> {
	return unwrap(
		await fetch(`${root()}/devices`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
}

/** Confirm a machine that connected and is waiting in `pending` — the fresh
 * human approval review C2 calls for. Pushes the `status: paired` frame
 * down the machine's live socket if it is still connected. */
export async function confirmDevice(id: string): Promise<{ confirmed: boolean }> {
	return unwrap(
		await fetch(`${root()}/devices?id=${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "confirm" }),
			signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
		})
	);
}

/** Start an upgrade of a computer's galopin from here (C159): the owner's Upgrade button.
 * Refused (409) unless the computer is online and reported it can upgrade itself in place;
 * galopin answers once its installer has detached, so this waits longer than other calls. */
export async function startUpgrade(id: string): Promise<{ started: boolean }> {
	return unwrap(
		await fetch(`${root()}/devices?id=${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "upgrade" }),
			signal: AbortSignal.timeout(70_000),
		})
	);
}

/** "Never auto review requests" (ADR 0107): stored on the device, for its owner. */
export async function setNeverReview(
	id: string,
	value: boolean
): Promise<{ neverReview: boolean }> {
	return unwrap(
		await fetch(`${root()}/devices?id=${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "never-review", value }),
			signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
		})
	);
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
		import("$lib/types/machineProtocol").PermissionClass,
		import("$lib/types/AgentReview").ReviewAnswerer
	>;
	degraded?: boolean;
	noDecisionModel?: boolean;
}> {
	return unwrap(
		await fetch(`${root()}/auto-approval`, { signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS) })
	);
}

/** Revoke a paired machine, or reject one still `pending` — the same
 * tombstoning action either way (spec §4): the row becomes `revoked` and a
 * reconnect with the same machine id is refused from then on. */
export async function revokeDevice(id: string): Promise<{ revoked: boolean }> {
	return unwrap(
		await fetch(`${root()}/devices?id=${encodeURIComponent(id)}`, {
			method: "DELETE",
			signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
		})
	);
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
	return unwrap(await fetch(`${root()}/v1/workspaces?device=${encodeURIComponent(deviceId)}`));
}

/** Directory autocomplete for the "Add workspace" dialog's path field, as
 * the daemon sees its own filesystem. */
export async function suggestWorkspaceDirectories(
	deviceId: string,
	prefix: string
): Promise<{ directories: CodeDirectory[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/suggest?prefix=${encodeURIComponent(prefix)}&device=${encodeURIComponent(deviceId)}`
		)
	);
}

/** A workspace backed by an existing directory on the daemon's machine, or
 * a fresh `git worktree` of another workspace. */
export async function createWorkspace(
	deviceId: string,
	input:
		| { path: string; title?: string }
		| { worktree: { from: string; branch: string; base?: string }; title?: string }
): Promise<{ workspace: CodeWorkspace }> {
	return unwrap(
		await fetch(`${root()}/v1/workspaces?device=${encodeURIComponent(deviceId)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		})
	);
}

/** Every session on the device, across its workspaces — the daemon groups
 * them by `workspaceId`, which is what the tree needs in one call. */
export async function listAgents(deviceId: string): Promise<{ agents: CodeAgentSession[] }> {
	return unwrap(await fetch(`${root()}/v1/agents?device=${encodeURIComponent(deviceId)}`));
}

/** Coding sessions in one workspace. Live on the daemon; never cached here. */
export async function listWorkspaceAgents(
	deviceId: string,
	workspaceId: string
): Promise<{ agents: CodeAgentSession[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/agents?device=${encodeURIComponent(deviceId)}`
		)
	);
}

/** The backend ids this machine actually runs, from `hello` (spec §5).
 * `enrollmentExpired` is the paired device row's own `credentialState`. */
export async function listProviders(
	deviceId: string
): Promise<{ providers: Array<{ id: string; available: boolean; enrollmentExpired: boolean }> }> {
	return unwrap(await fetch(`${root()}/v1/providers?device=${encodeURIComponent(deviceId)}`));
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
/** `&workspace=<id>` when a workspace is named: an engine lists what it knows for
 * that folder first (ACP engines answer per folder), and none otherwise. */
function workspaceQuery(workspaceId?: string): string {
	return workspaceId ? `&workspace=${encodeURIComponent(workspaceId)}` : "";
}

export async function listProviderModes(
	deviceId: string,
	provider: string,
	workspaceId?: string
): Promise<{ modes: CodeProviderMode[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/providers/${encodeURIComponent(provider)}/modes?device=${encodeURIComponent(deviceId)}${workspaceQuery(workspaceId)}`
		)
	);
}

/** The provider's models, as the daemon reports them (selectable only). */
export async function listProviderModels(
	deviceId: string,
	provider: string,
	workspaceId?: string
): Promise<{ models: CodeProviderModel[]; hidden?: number }> {
	return unwrap(
		await fetch(
			`${root()}/v1/providers/${encodeURIComponent(provider)}/models?device=${encodeURIComponent(deviceId)}${workspaceQuery(workspaceId)}`
		)
	);
}

/** The machine's delegate profiles (a name and a model each, one default). A
 * galopin that predates them answers 404, an offline one 502. */
export async function getDelegateProfiles(deviceId: string): Promise<DelegateProfiles> {
	return unwrap(await fetch(`${root()}/v1/profiles?device=${encodeURIComponent(deviceId)}`));
}

/** Replace the machine's delegate profiles, whole; the machine validates and
 * answers the stored set. */
export async function setDelegateProfiles(
	deviceId: string,
	set: DelegateProfiles
): Promise<DelegateProfiles> {
	return unwrap(
		await fetch(`${root()}/v1/profiles?device=${encodeURIComponent(deviceId)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(set),
		})
	);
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
	return unwrap(
		await fetch(`${root()}/v1/agents?device=${encodeURIComponent(deviceId)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		})
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}?device=${encodeURIComponent(deviceId)}`
		)
	);
}

/** The files one agent has changed, as before/after pairs for the diff viewer. */
function filesUrl(
	deviceId: string,
	workspaceId: string,
	sub: string,
	params: Record<string, string>
) {
	const query = new URLSearchParams({ device: deviceId, ...params });
	return `${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/files${sub}?${query}`;
}

/** One directory of a workspace, read-only (the /code explorer, ADR 0090). */
export async function listWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<FilesListResult> {
	return unwrap(await fetch(filesUrl(deviceId, workspaceId, "", { path })));
}

/** A range of one file; an image's bytes come from `workspaceFileRawUrl`. */
export async function readWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	offset = 0
): Promise<FilesReadResult> {
	return unwrap(
		await fetch(filesUrl(deviceId, workspaceId, "/content", { path, offset: String(offset) }))
	);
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
	const response = await fetch(filesUrl(deviceId, workspaceId, "/content", {}), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ path, content, encoding: "utf-8", baseRevision }),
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
	const phase = (name: string, query: Record<string, string> = {}) =>
		filesUrl(deviceId, workspaceId, `/upload/${name}`, query);
	const json = (body: unknown, signal?: AbortSignal) => ({
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal,
	});
	const begin = await fetch(
		phase("begin"),
		json(
			{
				dir,
				path: relPath,
				size: file.size,
				overwrite: opts.overwrite === true,
				mkdirs: opts.mkdirs === true,
			},
			opts.signal
		)
	);
	if (begin.status === 409) throw new FileConflictError("The file already exists.", null);
	const { uploadId } = await unwrap<{ uploadId: string }>(begin);
	try {
		let sent = 0;
		opts.onProgress?.(0, file.size);
		while (sent < file.size) {
			const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
			const res = await fetch(phase("chunk", { uploadId, offset: String(sent) }), {
				method: "POST",
				headers: { "content-type": "application/octet-stream" },
				body: file.slice(sent, end),
				signal: opts.signal,
			});
			await unwrap(res);
			sent = end;
			opts.onProgress?.(sent, file.size);
		}
		const commit = await fetch(phase("commit"), json({ uploadId, path: relPath }, opts.signal));
		if (commit.status === 409) throw new FileConflictError("The file already exists.", null);
		return await unwrap<{ entry: FileEntry }>(commit);
	} catch (err) {
		// Best effort, and never cancelled by the signal that stopped us.
		void fetch(phase("abort"), json({ uploadId })).catch(() => undefined);
		throw err;
	}
}

/** A folder as a zip (files.zip.*, §9.3): an attachment, streamed. Use as an
 * `<a href download>`. */
export function workspaceFileZipUrl(deviceId: string, workspaceId: string, path: string): string {
	return filesUrl(deviceId, workspaceId, "/zip", { path });
}

/** The workspace's git status, for the tree's badges. */
export async function workspaceFileStatus(
	deviceId: string,
	workspaceId: string
): Promise<FilesStatusResult> {
	return unwrap(await fetch(filesUrl(deviceId, workspaceId, "/status", {})));
}

/** One file's entry (its `revision` among it): what the editor compares to
 * learn whether a file changed on disk without reading it. */
export async function statWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<{ entry: FileEntry }> {
	return unwrap(await fetch(filesUrl(deviceId, workspaceId, "/stat", { path })));
}

/** Quick open (files.find, ADR 0135): paths best match first. A galopin that
 * predates `fileSearch` answers 403 (`CodeApiError.status`). */
export async function findWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	signal?: AbortSignal
): Promise<FilesFindResult> {
	return unwrap(await fetch(filesUrl(deviceId, workspaceId, "/find", { q: query }), { signal }));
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
	const params: Record<string, string> = { q: query };
	if (options.regex) params.regex = "true";
	if (options.caseSensitive) params.case = "true";
	if (options.glob) params.glob = options.glob;
	return unwrap(await fetch(filesUrl(deviceId, workspaceId, "/grep", params), { signal }));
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
	const response = await fetch(filesUrl(deviceId, workspaceId, "/delete", {}), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ path, baseRevision }),
	});
	if (response.status === 409) {
		throw new FileConflictError("The file changed on disk.", null);
	}
	await unwrap(response);
}

// -- The small git panel (git.*, §9.3, ADR 0135) ----------------------------------

function gitUrl(
	deviceId: string,
	workspaceId: string,
	sub: string,
	params: Record<string, string> = {}
) {
	const query = new URLSearchParams({ device: deviceId, ...params });
	return `${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/git/${sub}?${query}`;
}

async function gitPost<T>(url: string, body: unknown): Promise<T> {
	return unwrap(
		await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		})
	);
}

/** Changed, staged and untracked files plus the branch. A folder that is not a
 * git repository answers 400 with a plain message; a galopin without the `git`
 * capability answers 403 (`CodeApiError.status`). */
export async function gitStatus(deviceId: string, workspaceId: string): Promise<GitStatusResult> {
	return unwrap(await fetch(gitUrl(deviceId, workspaceId, "status")));
}

/** The two sides of one file as text: the index against the working file, or
 * (`staged`) HEAD against the index. */
export async function gitDiff(
	deviceId: string,
	workspaceId: string,
	path: string,
	staged: boolean
): Promise<GitDiffResult> {
	return unwrap(
		await fetch(gitUrl(deviceId, workspaceId, "diff", { path, staged: String(staged) }))
	);
}

export async function gitBranches(deviceId: string, workspaceId: string): Promise<GitBranchResult> {
	return unwrap(await fetch(gitUrl(deviceId, workspaceId, "branches")));
}

export async function gitStage(deviceId: string, workspaceId: string, paths: string[]) {
	return gitPost<Record<string, never>>(gitUrl(deviceId, workspaceId, "stage"), { paths });
}

export async function gitUnstage(deviceId: string, workspaceId: string, paths: string[]) {
	return gitPost<Record<string, never>>(gitUrl(deviceId, workspaceId, "unstage"), { paths });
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
	const response = await fetch(gitUrl(deviceId, workspaceId, "commit"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ message }),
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
	return gitPost(gitUrl(deviceId, workspaceId, "branch"), { action, name });
}

/** An image served as itself (raster types only, sandboxed). */
export function workspaceFileRawUrl(deviceId: string, workspaceId: string, path: string): string {
	return filesUrl(deviceId, workspaceId, "/raw", { path });
}

/** A file as a download (files.download, §9.3): any type, served as an
 * attachment, never rendered. Use as an `<a href download>`. */
export function workspaceFileDownloadUrl(
	deviceId: string,
	workspaceId: string,
	path: string
): string {
	return filesUrl(deviceId, workspaceId, "/download", { path });
}

export async function getAgentDiff(
	deviceId: string,
	agentId: string
): Promise<{ files: CodeFileChange[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/diff?device=${encodeURIComponent(deviceId)}`
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/review-marks?device=${encodeURIComponent(deviceId)}&turn=${encodeURIComponent(turn)}`
		)
	);
}

export async function saveReviewMark(
	deviceId: string,
	agentId: string,
	turn: string,
	path: string,
	mark: CodeReviewMark
): Promise<void> {
	await unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/review-marks?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ turn, path, ...mark }),
			}
		)
	);
}

/** What the agent changed in one turn (the turn holding `messageId`), or, with none, since the
 * machine first saw the session. */
export async function getAgentChanges(
	deviceId: string,
	agentId: string,
	messageId?: string
): Promise<CodeChanges> {
	const q = messageId ? `&messageId=${encodeURIComponent(messageId)}` : "";
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/changes?device=${encodeURIComponent(deviceId)}${q}`
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/subagents?device=${encodeURIComponent(deviceId)}`
		)
	);
}

/** The open agent's slash commands from the machine (PROTOCOL.md §6
 * backend.commands): origins, shell facts and template hashes — and never
 * a template. A backend without the capability 404s; the composer reads
 * that as "panel commands only". */
export async function listAgentCommands(
	deviceId: string,
	agentId: string
): Promise<{ commands: CodeCommand[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/commands?device=${encodeURIComponent(deviceId)}`
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/command?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			}
		)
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
	deviceId: string
): Promise<{ permissions: PendingPermission[]; questions: PendingQuestion[] }> {
	return unwrap(
		await fetch(`${root()}/v1/permissions/pending?device=${encodeURIComponent(deviceId)}`)
	);
}

export type { PendingPermission, PendingQuestion };

/** One subagent's own transcript, as agent frames for the chat's fold. */
export async function fetchSubagentTimeline(
	deviceId: string,
	agentId: string,
	subagentId: string
): Promise<{ updates: AgentStreamUpdate[] }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/subagents/${encodeURIComponent(subagentId)}/timeline?device=${encodeURIComponent(deviceId)}`
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/history?device=${encodeURIComponent(deviceId)}&before=${encodeURIComponent(before)}&limit=${limit}`
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/messages?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text, ...(messageId ? { messageId } : {}) }),
			}
		)
	);
}

/** Switch the open agent's mode. A provider refusal comes back as the
 * notice text (null when applied without comment). */
export async function setAgentMode(
	deviceId: string,
	agentId: string,
	modeId: string
): Promise<{ ok: boolean; notice: string | null }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/mode?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ modeId }),
			}
		)
	);
}

/** Switch the open agent's model (`null` resets to the provider's default). */
export async function setAgentModel(
	deviceId: string,
	agentId: string,
	modelId: string | null
): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/model?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ modelId }),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/permission-mode?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(opts.auto ? { mode, auto: true } : { mode }),
			}
		)
	);
}

/** Stop the agent's live turn — the way out of a runaway run and of a
 * permission prompt nobody wants to answer. The answer is the POST's
 * receipt, nothing more: the turn's end (`turn_canceled`) and the denied
 * resolutions of any outstanding permission requests arrive on the
 * transcript stream, which is the source of truth. */
export async function cancelAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/cancel?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/dequeue?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id }),
			}
		)
	);
}

/** Manual context compaction ("Compact now", M3). The transcript records the
 * result (a `compaction` marker part, per the machine's own event stream);
 * this only carries the request. 404s (`CodeApiError.status === 404`) when
 * the backend has no `compact` capability — the meter hides the button in
 * that case, so a caller reaching this without checking is the exception. */
export async function compactAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/compact?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}
		)
	);
}

/** Set the thinking effort sent with the agent's prompts; null = the model's default. */
export async function setAgentEffort(
	deviceId: string,
	agentId: string,
	effort: string | null
): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/effort?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ effort }),
			}
		)
	);
}

/** Roll the agent back to just before one of its user messages (retry and
 * rollback; capability `revert`). The transcript must re-sync afterwards. */
export async function revertAgent(
	deviceId: string,
	agentId: string,
	messageId: string
): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/revert?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messageId }),
			}
		)
	);
}

/** Undo the last rollback, before any new prompt. */
export async function unrevertAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/unrevert?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({}),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/permissions/${encodeURIComponent(requestId)}?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					decision,
					...(childSessionId ? { childSessionId } : {}),
					...(ticket ? { ticket } : {}),
				}),
			}
		)
	);
}

/** The opencode rules in force for this agent's session, its mode, its
 * exceptions and the machine's ceiling. A read: what this returns is the
 * truth, whatever any write asked for. 404s (`CodeApiError.status === 404`) on a machine whose
 * galopin predates the op — the Permissions line hides in that case. */
export async function getPermissionRules(
	deviceId: string,
	agentId: string
): Promise<PermissionRulesResult> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/permission-rules?device=${encodeURIComponent(deviceId)}`
		)
	);
}

/** Forget one exception (an "Always allow" on a card), so that command asks
 * again. A tightening, like nothing else here that touches permissions. */
export async function removeSavedApproval(
	deviceId: string,
	agentId: string,
	approvalId: string
): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/permission-approvals/${encodeURIComponent(approvalId)}?device=${encodeURIComponent(deviceId)}`,
			{ method: "DELETE" }
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/questions/${encodeURIComponent(requestId)}?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					decision,
					...(answers ? { answers } : {}),
					...(childSessionId ? { childSessionId } : {}),
				}),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/archive?device=${encodeURIComponent(deviceId)}`,
			{ method: "POST", headers: { "content-type": "application/json" } }
		)
	);
}

/** Delete a session for good: unlike archive, its attachments go with it.
 * The row leaves the tree when the daemon is re-read. */
export async function deleteAgent(deviceId: string, agentId: string): Promise<{ ok: boolean }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}?device=${encodeURIComponent(deviceId)}`,
			{
				method: "DELETE",
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/archive?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(options ?? {}),
			}
		)
	);
}

/** Rename a workspace: the daemon's setWorkspaceTitle, answering the title
 * as the daemon recorded it (`null` clears the custom name). */
export async function renameWorkspace(
	deviceId: string,
	workspaceId: string,
	title: string | null
): Promise<{ title: string | null }> {
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/title?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title }),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/handoff?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			}
		)
	);
}

/** Rename an agent: the daemon's updateAgent name. */
export async function renameAgent(
	deviceId: string,
	agentId: string,
	name: string
): Promise<{ ok: true }> {
	return unwrap(
		await fetch(
			`${root()}/v1/agents/${encodeURIComponent(agentId)}/name?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name }),
			}
		)
	);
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
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/terminals?device=${encodeURIComponent(deviceId)}`
		)
	);
}

export async function openTerminal(
	deviceId: string,
	workspaceId: string,
	input: { cols: number; rows: number; cwd?: string; title?: string }
): Promise<{ terminal: Terminal }> {
	return unwrap(
		await fetch(
			`${root()}/v1/workspaces/${encodeURIComponent(workspaceId)}/terminals?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			}
		)
	);
}

export async function renameTerminal(
	deviceId: string,
	terminalId: string,
	title: string
): Promise<{ terminal: Terminal }> {
	return unwrap(
		await fetch(
			`${root()}/v1/terminals/${encodeURIComponent(terminalId)}/name?device=${encodeURIComponent(deviceId)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title }),
			}
		)
	);
}

export async function closeTerminal(
	deviceId: string,
	terminalId: string,
	force = false
): Promise<{ ok: true }> {
	const query = new URLSearchParams({ device: deviceId, ...(force ? { force: "true" } : {}) });
	return unwrap(
		await fetch(`${root()}/v1/terminals/${encodeURIComponent(terminalId)}?${query}`, {
			method: "DELETE",
		})
	);
}

/**
 * Mints a single-use, 30s terminal connect ticket. Throws
 * `TerminalReauthRequired` when the session's `auth_time` is stale — the
 * caller sends the person through `${base}/login?next=<here>` and retries
 * once they're back, rather than showing this as an ordinary failure.
 */
export async function mintTerminalTicket(deviceId: string, terminalId: string): Promise<string> {
	const response = await fetch(
		`${root()}/v1/terminals/${encodeURIComponent(terminalId)}/ticket?device=${encodeURIComponent(deviceId)}`,
		{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
	);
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
