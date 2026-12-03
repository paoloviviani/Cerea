/**
 * The proxy to a paired person's machine, for the surfaces the browser may
 * use — routed per device through the in-process machine registry
 * (`$lib/server/code/machines.ts`).
 *
 * Each allowed browser path maps to exactly one
 * typed op (`MachineLink`, spec §6), the browser never talks to the machine
 * directly, and every call is scoped to a device row owned by
 * `locals.user` and `status: "paired"` (`getPairedDevice`, C6).
 *
 * The wire speaks workspace/session/backend ops, while this route serves
 * the URLs and response shapes `$lib/codeApi.ts` expects — an "agent" in
 * the UI is a `Session`; the mapping functions below are the seam.
 *
 * Deliberately NOT offered, and why:
 * - any timeline stream: the SSE bridge (`agents/[id]/stream`) owns the
 *   subscription and calls `session.sync`/events directly.
 * - any pairing/enroll hook: pairing happens on connect (`machines.ts`), and
 *   confirm/reject/revoke live in `devices/+server.ts`.
 * - everything else a machine can do beyond one backend's sessions
 *   (workspace roots outside policy, raw backend config): the panel drives
 *   sessions, not machines.
 */

import { visiblePendingPermissions } from "$lib/server/review/wording";
import { createHash, randomUUID } from "node:crypto";
import { error, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { recordCodeAudit } from "$lib/server/code/audit";
import { UPLOAD_MAX_CHUNK_BYTES, UPLOAD_MAX_FILE_BYTES } from "$lib/constants/transfer";
import {
	codeFileWriteEnabled,
	codeFilesEnabled,
	codeTerminalEnabled,
} from "$lib/server/codeEnabled";
import { MachineLink } from "$lib/server/code/machines";
import {
	approveTicket,
	findTicket,
	rejectTicket,
	revokeTicket,
} from "$lib/server/code/relay/tickets";
import { getPairedDevice, requireCodeAgents } from "$lib/server/codeDevices";
import { sessionAuthFresh } from "$lib/server/code/stepUp";
import { mintTerminalTicket } from "$lib/server/code/terminalTickets";
import { filterModels } from "$lib/server/code/modelPolicy";
import { modelDrivable, modelRefusalMessage } from "$lib/server/code/agentSessions";
import { buildHandoffHistory } from "$lib/server/code/handoff";
import { logger } from "$lib/server/logger";
import { promptAttachments } from "$lib/server/code/promptAttachments";
import {
	MAX_TOOL_IMAGE_BYTES,
	inspectImage,
	toolImageUrl,
	withinPixelBudget,
} from "$lib/server/code/toolImages";
import { codeAttachmentKey } from "$lib/server/codeAttachments";
import { deleteAttachments, findAttachments } from "$lib/server/files/attachmentStore";
import { autoClassesFor } from "$lib/server/agentReview";
import { superjsonResponse } from "$lib/server/api/utils/superjsonResponse";
import {
	deleteSessionReviewMarks,
	listReviewMarks,
	reviewMarkSchema,
	saveReviewMark,
} from "$lib/server/code/reviewMarks";
import {
	OpError,
	delegateProfilesBody,
	parseDelegateProfiles,
	sessionChangesResultSchema,
	parsePermissionRules,
	MAX_DELEGATE_PROFILES,
	type Command,
	type Directory,
	type Session,
	type Workspace,
} from "$lib/types/machineProtocol";
import type { CodeDevice } from "$lib/types/CodeAgent";
import {
	HANDOFF_TITLE_PREFIX,
	type CodeAgentSession,
	type CodeDirectory,
	type CodeFileChange,
	type CodeChanges,
	type CodeProviderMode,
	type CodeProviderModel,
	type CodeSubagent,
	type CodeTurnState,
	type CodeWorkspace,
} from "$lib/types/CodeAgent";
import type { CodeCommand } from "$lib/codeApi";

const ID = "[A-Za-z0-9_.:~-]+";

const RULES: Array<{ method: "GET" | "POST" | "DELETE"; pattern: RegExp }> = [
	{ method: "GET", pattern: /^v1\/workspaces$/ },
	{ method: "POST", pattern: /^v1\/workspaces$/ },
	{ method: "GET", pattern: /^v1\/workspaces\/suggest$/ },
	{ method: "GET", pattern: new RegExp(`^v1/workspaces/${ID}$`) },
	{ method: "POST", pattern: new RegExp(`^v1/workspaces/${ID}/title$`) },
	{ method: "GET", pattern: new RegExp(`^v1/workspaces/${ID}/agents$`) },
	{
		method: "GET",
		pattern: new RegExp(
			`^v1/workspaces/${ID}/files(/(stat|content|raw|status|download|zip|find|grep))?$`
		),
	},
	// The small git panel (git.*, §9.3, ADR 0135): status, a file's two sides,
	// the branch list. Stage, unstage, commit and branch create/switch are POSTs
	// with the editor's save gates on top.
	{ method: "GET", pattern: new RegExp(`^v1/workspaces/${ID}/git/(status|diff|branches)$`) },
	{
		method: "POST",
		pattern: new RegExp(`^v1/workspaces/${ID}/git/(stage|unstage|commit|branch)$`),
	},
	// The editor's save (files.write, §9.3): behind the explorer's switch,
	// the deployment's write switch, the machine's policy and its capability.
	{ method: "POST", pattern: new RegExp(`^v1/workspaces/${ID}/files/content$`) },
	// The change review's revert of a file the agent created (files.delete, §9.3): the same
	// gates as a save, plus the `fileDelete` capability.
	{ method: "POST", pattern: new RegExp(`^v1/workspaces/${ID}/files/delete$`) },
	// The file browser's chunked upload (files.upload.*, §9.3): same gates, plus
	// its own capability. begin / chunk (raw bytes) / commit / abort.
	{
		method: "POST",
		pattern: new RegExp(`^v1/workspaces/${ID}/files/upload/(begin|chunk|commit|abort)$`),
	},
	{ method: "GET", pattern: new RegExp(`^v1/workspaces/${ID}/terminals$`) },
	{ method: "POST", pattern: new RegExp(`^v1/workspaces/${ID}/terminals$`) },
	{ method: "POST", pattern: new RegExp(`^v1/terminals/${ID}/name$`) },
	{ method: "POST", pattern: new RegExp(`^v1/terminals/${ID}/ticket$`) },
	{ method: "DELETE", pattern: new RegExp(`^v1/terminals/${ID}$`) },
	{ method: "GET", pattern: /^v1\/agents$/ },
	{ method: "POST", pattern: /^v1\/agents$/ },
	{ method: "GET", pattern: /^v1\/permissions\/pending$/ },
	{ method: "GET", pattern: /^v1\/providers$/ },
	// A provider is an engine the machine registered: `opencode`, or an ACP
	// engine such as `acp:@mistralai/mistral-vibe`, which holds `@` and `/`.
	// So these two routes take everything up to the last segment; `providerRoute`
	// then accepts only this device's own backend ids.
	{ method: "GET", pattern: /^v1\/providers\/.+\/modes$/ },
	{ method: "GET", pattern: /^v1\/providers\/.+\/models$/ },
	// The machine's delegate profiles (§6 "Delegate profiles"): a name and a
	// model each. Per device, and the device must be the caller's own paired
	// one (`getPairedDevice`, like every route here): its owner is the only
	// person who can read or replace them.
	{ method: "GET", pattern: /^v1\/profiles$/ },
	{ method: "POST", pattern: /^v1\/profiles$/ },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}$`) },
	{ method: "DELETE", pattern: new RegExp(`^v1/agents/${ID}$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/attachments/[0-9a-f]{64}$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/subagents$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/subagents/${ID}/timeline$`) },
	// A session's older transcript, one page at a time (§6 session.history):
	// the one read past what the stream's snapshot carried, and nothing but
	// messages — no permissions, questions or status ride an older page.
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/history$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/messages$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/commands$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/command$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/handoff$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/permissions/${ID}$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/questions/${ID}$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/mode$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/model$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/cancel$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/dequeue$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/compact$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/revert$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/effort$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/unrevert$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/name$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/archive$`) },
	{ method: "POST", pattern: new RegExp(`^v1/workspaces/${ID}/archive$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/diff$`) },
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/changes$`) },
	// Keep and Revert marks of the change review, per user (server/code/reviewMarks.ts).
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/review-marks$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/review-marks$`) },
	// opencode's rules decide and the panel shows them. The reach back into
	// them is exactly three routes: the read below, the session's blanket
	// (`session.setPermissionMode`: Deny / Ask / Allow), and DELETE of one
	// exception (tighten-only). The ceiling, the machine's own rules and
	// policy have no route at all.
	{ method: "GET", pattern: new RegExp(`^v1/agents/${ID}/permission-rules$`) },
	{ method: "POST", pattern: new RegExp(`^v1/agents/${ID}/permission-mode$`) },
	{ method: "DELETE", pattern: new RegExp(`^v1/agents/${ID}/permission-approvals/${ID}$`) },
];

/** Longest provider id the models and modes routes will compare. */
const MAX_PROVIDER_ID = 200;

/** The provider a `v1/providers/<id>/(modes|models)` path names, or null for any
 * other path. The rest param arrives decoded, so `%40`, `%2F` and `%3A` reach
 * here as `@`, `/` and `:`. The id must be exactly one of this device's
 * registered backends; anything else is a 404 and never reaches the machine. */
function providerRoute(
	device: { backends: Array<{ id: string }> },
	path: string
): { provider: string; kind: "modes" | "models" } | null {
	const match = /^v1\/providers\/(.+)\/(modes|models)$/.exec(path);
	if (!match) return null;
	const provider = match[1];
	if (provider.length > MAX_PROVIDER_ID) error(404, "This machine has no such engine.");
	if (!device.backends.some((backend) => backend.id === provider)) {
		error(404, `This machine has no engine ${provider}.`);
	}
	return { provider, kind: match[2] as "modes" | "models" };
}

/** The `?workspace=` a provider list names, or undefined when there is none. It is
 * checked against the workspace id pattern, so only an id reaches the machine. */
function providerWorkspaceId(url: URL): string | undefined {
	const raw = url.searchParams.get("workspace");
	if (raw === null || raw === "") return undefined;
	if (raw.length > 200 || !new RegExp(`^${ID}$`).test(raw)) {
		error(400, "Expected ?workspace= with a workspace id.");
	}
	return raw;
}

/** The allowlist, exposed (underscore: SvelteKit allows only these in a
 * `+server.ts`) for the stale-session guard spec, which must walk every entry
 * and fail when a new one has no coverage. Nothing else reads it. */
export const _RULES = RULES;

/** `workspace.suggest`'s `?prefix=` — a path someone is mid-typing, so it
 * needs no shape beyond a sane length cap. */
const suggestPrefixSchema = z.string().max(1024);

/** A provider list asked for the composer's folder. A machine that does not
 * know that workspace (not registered yet, removed, or another machine's)
 * answers not_found; the list is then asked once more without it, so the
 * models still come. Any other error, and a call with no workspace, pass through. */
async function withWorkspaceFallback<T>(
	workspaceId: string | undefined,
	call: (workspaceArgs: { workspaceId?: string }) => Promise<T>
): Promise<T> {
	return callOp(async () => {
		if (!workspaceId) return call({});
		try {
			return await call({ workspaceId });
		} catch (err) {
			if (err instanceof OpError && err.code === "not_found") return call({});
			throw err;
		}
	});
}

/** Every `OpError` the machine can answer with, mapped to the HTTP status
 * the browser sees. `unavailable` covers both an offline machine (the
 * registry rejects instantly, R1) and a per-op deadline expiring. */
async function callOp<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof OpError) {
			switch (err.code) {
				case "not_found":
					error(404, err.message);
					break;
				case "invalid":
					error(400, err.message);
					break;
				case "forbidden":
					error(403, err.message);
					break;
				case "unsupported":
					error(404, err.message);
					break;
				case "conflict":
					error(409, err.message);
					break;
				case "too_large":
					error(413, err.message);
					break;
				default:
					error(502, err.message);
			}
		}
		throw err;
	}
}

async function resolveWorkspace(link: MachineLink, workspaceId: string): Promise<Workspace> {
	const { workspaces } = await callOp(() => link.workspaceList());
	const found = workspaces.find((workspace) => workspace.id === workspaceId);
	if (!found) error(404, "No such workspace on this computer.");
	return found;
}

/** Where an approval/question reply goes: the watched session itself, or
 * — for a subagent's ask, labelled with the child's session id by the
 * stream bridge — that child. The child must live on this same machine
 * (a `session.get` through this same link, already scoped to the caller's
 * paired device, proves it); anything else 404s rather than reaching
 * across to a session this route was never asked about. */
async function resolveReplyTarget(
	link: MachineLink,
	parentSessionId: string,
	childSessionId: string | undefined
): Promise<string> {
	if (!childSessionId || childSessionId === parentSessionId) return parentSessionId;
	// A child that lives nowhere on this machine is a 404 here, whatever
	// the machine's own error code for it would have been — this route
	// asked about a session it was never shown, not a malformed op.
	try {
		const { session } = await link.sessionGet({ sessionId: childSessionId });
		return session.id;
	} catch {
		error(404, "No such session on this computer.");
	}
}

function toWorkspace(workspace: Workspace): CodeWorkspace {
	return {
		id: workspace.id,
		name: workspace.name,
		path: workspace.path,
		isGitRepo: workspace.isGitRepo,
		...(workspace.worktreeOf ? { worktreeOf: workspace.worktreeOf } : {}),
		...(workspace.branch ? { branch: workspace.branch } : {}),
	};
}

function toDirectory(dir: Directory): CodeDirectory {
	return { path: dir.path, name: dir.name, isGitRepo: dir.isGitRepo };
}

function toSession(session: Session): CodeAgentSession {
	let state: CodeTurnState;
	switch (session.status) {
		case "busy":
			state = visiblePendingPermissions(session) > 0 ? "waiting-permission" : "running";
			break;
		case "retry":
			state = "running";
			break;
		case "error":
			state = "error";
			break;
		default:
			state = "idle";
	}
	return {
		id: session.id,
		workspaceId: session.workspaceId,
		title: session.title,
		provider: session.backend,
		state,
		updatedAt: session.updatedAt,
		modeId: session.modeId,
		modelId: session.modelId,
		parentId: session.parentId ?? null,
		effort: session.effort ?? null,
		...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
		...(session.autoClasses ? { autoClasses: session.autoClasses } : {}),
		...(session.staleDeny ? { staleDeny: true } : {}),
		...(session.stalePolicy ? { stalePolicy: true } : {}),
		...(session.cancelled ? { cancelled: true } : {}),
		...(session.rootId ? { rootId: session.rootId } : {}),
		...(session.childSummary ? { childSummary: session.childSummary } : {}),
		...(session.spawnedBy ? { spawnedBy: session.spawnedBy } : {}),
	};
}

/** The exact fix text for a machine that vetoes terminals — carried on the
 * disabled Terminal tab (ADR 0090 §2.3). */
const TERMINAL_VETO_NOTE =
	"This computer was enrolled with terminals off. Re-enroll it (terminals are on by default) to use them here.";

/**
 * The terminal's double veto (ADR 0090 §6.1): the deployment switch first
 * (404, "not enabled here" — matches `codeFilesEnabled`'s own 404 shape),
 * then the machine's own policy (403, the exact re-enroll fix, audited as a
 * refusal). Checked before every terminal.* op this route forwards; galopin
 * enforces the policy again on its side regardless.
 */
async function requireTerminalAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	scope: { workspaceId?: string; terminalId?: string } = {}
): Promise<void> {
	if (!codeTerminalEnabled()) {
		error(404, "The terminal is not turned on here.");
	}
	if (device.policy?.terminal !== "allowed") {
		await recordCodeAudit(event, { action: "terminal.refused", deviceId, ...scope });
		error(403, TERMINAL_VETO_NOTE);
	}
}

/** What the search routes answer for a galopin that predates `fileSearch`. */
const SEARCH_UNSUPPORTED =
	"galopin on this computer cannot search files yet: update it to search files here.";

function searchLimit(url: URL, fallback: number, max: number): number {
	const n = Number(url.searchParams.get("limit") ?? fallback);
	return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

/** files.write's cap (§9.3), checked here too so an oversized save never
 * crosses the machine link. */
const MAX_FILE_WRITE_BYTES = 1024 * 1024;

const FILE_WRITE_VETO_NOTE =
	"Saving files is off on this machine: run `galopin policy set --allow-file-write` on it (or re-enroll without --no-file-write) to save files here.";

/**
 * Saving a file (PROTOCOL.md §9.3 `files.write`) is live only when all three
 * hold: the deployment switch (`CODE_FILE_WRITE_ENABLED`, on with the
 * explorer unless set to `false`: 404 like the explorer's own), this galopin
 * implementing it (`hello.machine.capabilities.fileWrite`), and the machine's
 * policy (`fileWrite`, allowed unless `--no-file-write`). The
 * last two answer 403 with the fix and are audited as refusals; galopin
 * checks its policy again on its side.
 */
async function requireFileWriteAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	workspaceId: string
): Promise<void> {
	if (!codeFilesEnabled()) error(404, "The file explorer is not turned on here.");
	if (!codeFileWriteEnabled()) error(404, "Saving files is not turned on here.");
	if (device.policy?.files === "off") {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		error(
			403,
			"This machine was enrolled with --no-files: re-enroll it without that flag to save files here."
		);
	}
	if (device.machine?.capabilities.fileWrite !== true) {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		error(403, "galopin on this computer cannot save files yet: update it to save files here.");
	}
	if (device.policy?.fileWrite !== "allowed") {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		error(403, FILE_WRITE_VETO_NOTE);
	}
}

/**
 * The git panel (PROTOCOL.md §9.3 `git.*`, ADR 0135) is live only when the
 * explorer is on, the machine's `files` policy is on and this galopin has the
 * `git` capability; the writes (stage, unstage, commit, branch create and
 * switch) are also behind the save gates (deployment switch, `fileWrite`
 * capability and policy), because they change the repository the same way a
 * save changes a file. Refusals answer 403 with the fix and are audited.
 */
async function requireGitAllowed(
	event: Parameters<typeof recordCodeAudit>[0],
	device: CodeDevice,
	deviceId: string,
	workspaceId: string,
	write: boolean
): Promise<void> {
	if (write) await requireFileWriteAllowed(event, device, deviceId, workspaceId);
	else {
		if (!codeFilesEnabled()) error(404, "The file explorer is not turned on here.");
		if (device.policy?.files === "off") {
			error(
				403,
				"This machine was enrolled with --no-files: re-enroll it without that flag to use git here."
			);
		}
	}
	if (device.machine?.capabilities.git !== true) {
		await recordCodeAudit(event, { action: "git.refused", deviceId, workspaceId });
		error(403, "galopin on this computer cannot show git yet: update it to use git here.");
	}
}

const gitPathsSchema = z.object({ paths: z.array(z.string().min(1).max(4096)).min(1).max(2000) });
const gitCommitSchema = z.object({
	message: z
		.string()
		.min(1)
		.max(16 * 1024),
});
const gitBranchSchema = z.object({
	action: z.enum(["create", "switch"]),
	name: z.string().min(1).max(255),
});

function toSubagent(session: Session): CodeSubagent {
	const status: CodeSubagent["status"] =
		session.status === "error"
			? "failed"
			: session.status === "idle"
				? session.cancelled
					? "canceled"
					: "completed"
				: "running";
	return {
		id: session.id,
		parentAgentId: session.parentId ?? "",
		parentSubagentId: null,
		provider: session.backend,
		title: session.title,
		description: null,
		status,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		// The anchor in the parent transcript: without it the card has nowhere to render.
		toolCallId: session.parentToolCallId ?? null,
		cwd: null,
		subtitle: null,
	};
}

function toFileChanges(
	files: Array<{
		path: string;
		before?: string | null;
		after?: string | null;
		status?: "added" | "modified" | "deleted";
		binary?: boolean | null;
		large?: boolean | null;
		redacted?: boolean | null;
	}>
): CodeFileChange[] {
	return files.map((file) => ({
		path: file.path,
		oldText: file.before ?? "",
		newText: file.after ?? "",
		...(file.status ? { status: file.status } : {}),
		...(file.binary ? { binary: true } : {}),
		...(file.large ? { large: true } : {}),
		...(file.redacted ? { redacted: true } : {}),
	}));
}

/** The machine's Command (PROTOCOL.md §6) is the panel's shape as-is: the
 * mapping exists so the wire type and the UI type can drift without a
 * silent field rename crossing the seam. */
function toCommand(command: Command): CodeCommand {
	return {
		name: command.name,
		...(command.description ? { description: command.description } : {}),
		source: command.source,
		...(command.origin ? { origin: command.origin } : {}),
		hints: command.hints ?? [],
		...(command.agent ? { agent: command.agent } : {}),
		...(command.model ? { model: command.model } : {}),
		...(command.subtask ? { subtask: true } : {}),
		...(command.shell !== undefined ? { shell: command.shell } : {}),
		...(command.shellSnippets?.length ? { shellSnippets: command.shellSnippets } : {}),
		...(command.fileRefs?.length ? { fileRefs: command.fileRefs } : {}),
		...(command.templateHash ? { templateHash: command.templateHash } : {}),
	};
}

function requireJsonBody(request: Request): void {
	const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (contentType !== "application/json") {
		error(400, "Expected Content-Type: application/json.");
	}
}

async function readJson(request: Request): Promise<unknown> {
	return request.json().catch(() => null);
}

export const GET: RequestHandler = async (event) => {
	await requireCodeAgents(event.locals);
	const path = event.params.path ?? "";
	const method = "GET";
	if (!RULES.some((rule) => rule.method === method && rule.pattern.test(path))) {
		// 404 rather than 403: this proxy does not offer that path at all,
		// and "forbidden" would imply it might with other credentials.
		error(404, "Not available through this endpoint.");
	}
	const device = await getPairedDevice(event.locals, event.url.searchParams.get("device"));
	const deviceId = device._id.toString();
	const link = new MachineLink(deviceId);

	if (path === "v1/workspaces") {
		const { workspaces } = await callOp(() => link.workspaceList());
		return superjsonResponse({ workspaces: workspaces.map(toWorkspace) });
	}

	// Checked ahead of the generic single-workspace GET below — "suggest"
	// would otherwise match that route's `[^/]+` id capture and 404 as "no
	// such workspace" instead of answering the autocomplete.
	if (path === "v1/workspaces/suggest") {
		const parsed = suggestPrefixSchema.safeParse(event.url.searchParams.get("prefix") ?? "");
		if (!parsed.success) error(400, "Expected ?prefix= with a reasonable length.");
		const { directories } = await callOp(() => link.workspaceSuggest({ prefix: parsed.data }));
		return superjsonResponse({ directories: directories.map(toDirectory) });
	}

	// The read-only file explorer (ADR 0090, PROTOCOL.md §9): machine ops,
	// behind the deployment switch and the machine's own policy (checked
	// here first, and again by galopin), confined to the workspace there.
	const gitGet = new RegExp(`^v1/workspaces/(${ID})/git/(status|diff|branches)$`).exec(path);
	if (gitGet) {
		const workspaceId = decodeURIComponent(gitGet[1]);
		await requireGitAllowed(event, device, deviceId, workspaceId, false);
		const noStore = { headers: { "Cache-Control": "private, no-store" } };
		switch (gitGet[2]) {
			case "status":
				return superjsonResponse(await callOp(() => link.gitStatus({ workspaceId })), noStore);
			case "branches":
				return superjsonResponse(
					await callOp(() => link.gitBranch({ workspaceId, action: "list" })),
					noStore
				);
			default: {
				const relPath = event.url.searchParams.get("path") ?? "";
				if (!relPath || relPath.length > 4096) error(400, "Expected ?path=.");
				return superjsonResponse(
					await callOp(() =>
						link.gitDiff({
							workspaceId,
							path: relPath,
							staged: event.url.searchParams.get("staged") === "true",
						})
					),
					noStore
				);
			}
		}
	}

	const filesMatch = new RegExp(
		`^v1/workspaces/(${ID})/files(?:/(stat|content|raw|status|download|zip|find|grep))?$`
	).exec(path);
	if (filesMatch) {
		if (!codeFilesEnabled()) error(404, "The file explorer is not turned on here.");
		const workspaceId = decodeURIComponent(filesMatch[1]);
		if (device.policy?.files === "off") {
			await recordCodeAudit(event, { action: "files.refused", deviceId, workspaceId });
			error(
				403,
				"This machine was enrolled with --no-files: re-enroll without it to browse files here."
			);
		}
		const relPath = event.url.searchParams.get("path") ?? ".";
		if (relPath.length > 4096) error(400, "That path is too long.");
		switch (filesMatch[2] ?? "list") {
			case "list": {
				const ignored = event.url.searchParams.get("ignored") !== "false";
				return superjsonResponse(
					await callOp(() => link.filesList({ workspaceId, path: relPath, ignored }))
				);
			}
			case "stat":
				return superjsonResponse(
					await callOp(() => link.filesStat({ workspaceId, path: relPath }))
				);
			case "status":
				return superjsonResponse(await callOp(() => link.filesStatus({ workspaceId })));
			case "find": {
				// Quick open (ADR 0135): fuzzy file names. Same policy, deny list and
				// root as the explorer, enforced by galopin; the capability is its own.
				if (device.machine?.capabilities.fileSearch !== true) {
					await recordCodeAudit(event, { action: "files.search.refused", deviceId, workspaceId });
					error(403, SEARCH_UNSUPPORTED);
				}
				const query = (event.url.searchParams.get("q") ?? "").trim();
				if (!query || query.length > 1000) error(400, "Expected ?q= with 1 to 1000 characters.");
				return superjsonResponse(
					await callOp(() =>
						link.filesFind({ workspaceId, query, limit: searchLimit(event.url, 50, 200) })
					),
					{ headers: { "Cache-Control": "private, no-store" } }
				);
			}
			case "grep": {
				// Search in files (ADR 0135): the lines are file content, so never cached.
				if (device.machine?.capabilities.fileSearch !== true) {
					await recordCodeAudit(event, { action: "files.search.refused", deviceId, workspaceId });
					error(403, SEARCH_UNSUPPORTED);
				}
				const pattern = event.url.searchParams.get("q") ?? "";
				if (!pattern || pattern.length > 1000)
					error(400, "Expected ?q= with 1 to 1000 characters.");
				const glob = event.url.searchParams.get("glob") ?? "";
				if (glob.length > 256) error(400, "That glob is too long.");
				return superjsonResponse(
					await callOp(() =>
						link.filesGrep({
							workspaceId,
							pattern,
							regex: event.url.searchParams.get("regex") === "true",
							caseSensitive: event.url.searchParams.get("case") === "true",
							...(glob ? { glob } : {}),
							limit: searchLimit(event.url, 200, 1000),
						})
					),
					{ headers: { "Cache-Control": "private, no-store" } }
				);
			}
			case "content": {
				const offset = Number(event.url.searchParams.get("offset") ?? 0);
				const length = Number(event.url.searchParams.get("length") ?? 0);
				if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
					error(400, "offset and length must be whole numbers.");
				}
				const read = await callOp(() =>
					link.filesRead({ workspaceId, path: relPath, offset, length })
				);
				// An image comes back through /raw, never as base64 JSON here. A file's
				// content is never cached by the browser or anything between (a .env
				// file can be opened here).
				return superjsonResponse(
					read.kind === "image" ? { ...read, content: undefined, encoding: "none" } : read,
					{ headers: { "Cache-Control": "private, no-store" } }
				);
			}
			case "download": {
				// Any file's bytes, as a download: owner-only, files on (reading is
				// enough, not fileWrite), the deny list and the workspace root
				// enforced by galopin, which also refuses a file over 500 MiB.
				if (device.machine?.capabilities.fileDownload !== true) {
					await recordCodeAudit(event, { action: "files.download.refused", deviceId, workspaceId });
					error(
						403,
						"galopin on this computer cannot send downloads yet: update it to download files here."
					);
				}
				const first = await callOp(() =>
					link.filesDownload({ workspaceId, path: relPath, offset: 0 })
				);
				await recordCodeAudit(event, {
					action: "files.download",
					deviceId,
					workspaceId,
					path: relPath,
					bytes: first.size,
				});
				let chunk = first;
				let sent = false;
				const stream = new ReadableStream<Uint8Array>({
					async pull(controller) {
						try {
							if (sent) {
								const next = await link.filesDownload({
									workspaceId,
									path: relPath,
									offset: chunk.offset + chunk.length,
								});
								// The file changed under the download: stop, never splice versions.
								if (next.revision !== first.revision) throw new Error("changed on disk");
								chunk = next;
							}
							sent = true;
							if (chunk.content) controller.enqueue(Buffer.from(chunk.content, "base64"));
							if (chunk.eof || chunk.length === 0) controller.close();
						} catch (err) {
							controller.error(err);
						}
					},
				});
				const name = relPath.split("/").pop() || "download";
				return new Response(stream, {
					headers: {
						"content-type": downloadContentType(first.mime),
						"content-disposition": contentDisposition(name),
						"content-length": String(first.size),
						"x-content-type-options": "nosniff",
						"content-security-policy": "sandbox; default-src 'none'",
						"cache-control": "private, no-store",
					},
				});
			}
			case "zip": {
				// A folder as a zip, built by galopin while it streams (never whole in
				// memory or on disk): files policy only, the deny list and the root
				// enforced there, caps checked by a pre-walk before the first byte.
				if (device.machine?.capabilities.folderDownload !== true) {
					await recordCodeAudit(event, { action: "files.zip.refused", deviceId, workspaceId });
					error(
						403,
						"galopin on this computer cannot send folders yet: update it to download folders here."
					);
				}
				const begun = await callOp(() => link.filesZipBegin({ workspaceId, path: relPath }));
				await recordCodeAudit(event, {
					action: "files.zip",
					deviceId,
					workspaceId,
					path: relPath,
					bytes: begun.bytes,
				});
				let done = false;
				const stream = new ReadableStream<Uint8Array>({
					async pull(controller) {
						try {
							const chunk = await link.filesZipRead({ zipId: begun.zipId });
							if (chunk.content) controller.enqueue(Buffer.from(chunk.content, "base64"));
							if (chunk.eof) {
								done = true;
								controller.close();
							}
						} catch (err) {
							done = true;
							controller.error(err);
						}
					},
					async cancel() {
						if (!done) await link.filesZipAbort({ zipId: begun.zipId }).catch(() => undefined);
					},
				});
				return new Response(stream, {
					headers: {
						"content-type": "application/zip",
						"content-disposition": contentDisposition(`${begun.name || "folder"}.zip`),
						"x-content-type-options": "nosniff",
						"content-security-policy": "sandbox; default-src 'none'",
						"cache-control": "private, no-store",
					},
				});
			}
			case "raw": {
				const read = await callOp(() => link.filesRead({ workspaceId, path: relPath }));
				// Only raster images, only inline as themselves: a repository
				// file must never become script (HTML, SVG) on this origin.
				if (read.kind !== "image" || !RAW_IMAGE_TYPES.has(read.mime) || !read.content) {
					error(415, "Only raster images are served raw.");
				}
				const bytes = Buffer.from(read.content, "base64");
				await recordCodeAudit(event, {
					action: "files.raw",
					deviceId,
					workspaceId,
					path: relPath,
					bytes: bytes.length,
				});
				return new Response(bytes, {
					headers: {
						"content-type": read.mime,
						"content-disposition": "inline",
						"x-content-type-options": "nosniff",
						"content-security-policy": "sandbox; default-src 'none'",
						"cache-control": "private, no-store",
					},
				});
			}
		}
	}

	// The terminal (ADR 0090, PROTOCOL.md §9): a machine op behind the double
	// veto (the deployment switch, checked here; the machine's own policy,
	// checked here and again by galopin) — `requireTerminalAllowed` above.
	const terminalsListMatch = new RegExp(`^v1/workspaces/(${ID})/terminals$`).exec(path);
	if (terminalsListMatch) {
		const workspaceId = decodeURIComponent(terminalsListMatch[1]);
		await requireTerminalAllowed(event, device, deviceId, { workspaceId });
		const { terminals } = await callOp(() => link.terminalList({ workspaceId }));
		return superjsonResponse({ terminals });
	}

	const workspaceMatch = /^v1\/workspaces\/([^/]+)$/.exec(path);
	if (workspaceMatch) {
		const workspace = await resolveWorkspace(link, decodeURIComponent(workspaceMatch[1]));
		return superjsonResponse({ workspace: toWorkspace(workspace) });
	}

	const workspaceAgentsMatch = /^v1\/workspaces\/([^/]+)\/agents$/.exec(path);
	if (workspaceAgentsMatch) {
		const workspaceId = decodeURIComponent(workspaceAgentsMatch[1]);
		await resolveWorkspace(link, workspaceId);
		const { sessions } = await callOp(() => link.sessionList({ workspaceId }));
		return superjsonResponse({ agents: sessions.map(toSession) });
	}

	if (path === "v1/agents") {
		const { sessions } = await callOp(() => link.sessionList());
		return superjsonResponse({ agents: sessions.map(toSession) });
	}

	// The Needs-you inbox's one round trip per machine (`permissions.pending`,
	// PROTOCOL.md §6): every pending permission and question with the session
	// context to render and deep-link it. Passed through as the machine
	// answered — a read of live machine state, never a queue.
	if (path === "v1/permissions/pending") {
		const pending = await callOp(() => link.permissionsPending());
		// A relay ask renders from Cerea's record: load the ones this process has not seen.
		const { primeRelayCards } = await import("$lib/server/code/relay/cards");
		await primeRelayCards(
			deviceId,
			(pending.permissions ?? []).map((p) => p.request)
		);
		const { withReviewNote } = await import("$lib/server/code/machineTimeline");
		const { isAskHeld } = await import("$lib/server/review/wording");
		return superjsonResponse({
			// An ask the reviewer is still deciding is not the user's yet: it is not listed (and
			// so not counted, badged or notified) until it escalates or the watchdog hands it over.
			permissions: (pending.permissions ?? [])
				.filter((p) => !isAskHeld(p.request.id))
				.map((p) => ({
					...p,
					request: withReviewNote(p.request),
				})),
			questions: pending.questions ?? [],
		});
	}

	// The Permissions line: opencode's effective rules for this session's
	// agent plus the "always" approvals it is holding. A read, passed through
	// as the machine answered (parsed leniently, never trusted as shaped).
	const rulesMatch = new RegExp(`^v1/agents/(${ID})/permission-rules$`).exec(path);
	if (rulesMatch) {
		const raw = await callOp(() =>
			link.permissionRules({ sessionId: decodeURIComponent(rulesMatch[1]) })
		);
		return superjsonResponse(parsePermissionRules(raw));
	}

	if (path === "v1/providers") {
		const expired = device.credentialState === "expired";
		return superjsonResponse({
			providers: device.backends.map((backend) => ({
				id: backend.id,
				available: true,
				enrollmentExpired: expired,
			})),
		});
	}

	// The machine's delegate profiles: list as the machine stores them. A
	// galopin without the capability answers `unsupported` (404, with its
	// own sentence), an offline machine 502, like every other read here.
	if (path === "v1/profiles") {
		return superjsonResponse(parseDelegateProfiles(await callOp(() => link.profilesList())));
	}

	// The two live option lists for the composer's pills: the backend's
	// modes and models, exactly as the machine defines them. The provider
	// id in the path must be one of this device's registered backends.
	const providerPath = providerRoute(device, path);
	// The folder the composer is in, when it knows one: ACP engines list a folder's
	// models only once a session has opened there. Absent, the call is unchanged.
	const providerWorkspace = providerPath ? providerWorkspaceId(event.url) : undefined;
	if (providerPath?.kind === "modes") {
		const { modes } = await withWorkspaceFallback(providerWorkspace, (workspaceArgs) =>
			link.backendModes({ backend: providerPath.provider, ...workspaceArgs })
		);
		const mapped: CodeProviderMode[] = modes.map((mode) => ({
			id: mode.id,
			label: mode.label,
			...(mode.description ? { description: mode.description } : {}),
		}));
		return superjsonResponse({ modes: mapped });
	}

	if (providerPath?.kind === "models") {
		const listed = await withWorkspaceFallback(providerWorkspace, (workspaceArgs) =>
			link.backendModels({ backend: providerPath.provider, ...workspaceArgs })
		);
		const { models, hidden: hiddenHere } = filterModels(device, listed.models);
		// The agent filters by its own policy first and reports what it removed;
		// whatever Cerea removes on top is the defence-in-depth remainder.
		const hidden = (listed.hidden ?? 0) + hiddenHere;
		const mapped: CodeProviderModel[] = models.map((model) => ({
			id: model.id,
			label: model.label,
			...(model.isDefault ? { isDefault: true } : {}),
			// Only an affirmed true maps: absent or false means unknown or
			// not multimodal, and the composer's image affordance fails closed.
			...(model.images ? { images: true } : {}),
			...(model.efforts?.length ? { efforts: model.efforts } : {}),
		}));
		// `hidden` lets the pill say why the list is short rather than look broken.
		return superjsonResponse({ models: mapped, hidden });
	}

	const agentMatch = new RegExp(`^v1/agents/(${ID})$`).exec(path);
	if (agentMatch) {
		const sessionId = decodeURIComponent(agentMatch[1]);
		const { session } = await callOp(() => link.sessionGet({ sessionId }));
		const workspace = await resolveWorkspace(link, session.workspaceId).catch(() => null);
		return superjsonResponse({
			agent: toSession(session),
			cwd: workspace?.path ?? "",
			enrollmentExpired: device.credentialState === "expired",
		});
	}

	// The subagent surfaces, polled by the transcript on turn boundaries
	// (never on an interval): the roster is session.children, and its own
	// transcript is the ordinary agent-stream history (`session.sync`),
	// mapped through the same `machineTimeline` the parent's stream uses.
	// A tool call's image (PROTOCOL.md §6 session.attachment, §7): raw bytes,
	// fetched from the machine on each view and never persisted here. The
	// machine is untrusted, so the bytes are judged on their own — magic
	// numbers decide the type (its claimed mime is ignored), the header's
	// pixel count must fit the budget, and the content must hash to the sha
	// asked for (which is what makes the immutable caching below sound). The
	// sha in the URL is not a capability: the op answers only for a session
	// of this person's paired machine, and only for an image that session
	// itself listed.
	const attachmentMatch = new RegExp(`^v1/agents/(${ID})/attachments/([0-9a-f]{64})$`).exec(path);
	if (attachmentMatch) {
		const sessionId = decodeURIComponent(attachmentMatch[1]);
		const sha256 = attachmentMatch[2];
		const { data } = await callOp(() => link.sessionAttachment({ sessionId, sha256 }));
		// Refuse before decoding what could not be served anyway.
		if (typeof data !== "string" || data.length > Math.ceil((MAX_TOOL_IMAGE_BYTES * 4) / 3) + 4) {
			error(413, "That image is too large to show.");
		}
		const bytes = Buffer.from(data, "base64");
		if (bytes.length === 0 || bytes.length > MAX_TOOL_IMAGE_BYTES) {
			error(413, "That image is too large to show.");
		}
		const image = inspectImage(bytes);
		if (!image) error(415, "Only raster images (PNG, JPEG, GIF, WebP) are shown.");
		if (!withinPixelBudget(image)) error(413, "That image has too many pixels to show.");
		if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
			logger.warn({ deviceId, sessionId }, "code: attachment bytes do not match their sha256");
			error(502, "The machine sent a different image than it listed.");
		}
		await recordCodeAudit(event, {
			action: "attachment.raw",
			deviceId,
			path: `${sessionId}/${sha256}`,
			bytes: bytes.length,
		});
		return new Response(bytes, {
			headers: {
				"content-type": image.mime,
				"content-disposition": "inline",
				"x-content-type-options": "nosniff",
				"content-security-policy": "sandbox; default-src 'none'",
				// Keyed by sha, so the answer never changes; private because a
				// shared cache must not keep a person's screenshots.
				"cache-control": "private, max-age=31536000, immutable",
			},
		});
	}

	const subagentsMatch = new RegExp(`^v1/agents/(${ID})/subagents$`).exec(path);
	if (subagentsMatch) {
		const sessionId = decodeURIComponent(subagentsMatch[1]);
		const { sessions } = await callOp(() => link.sessionChildren({ sessionId }));
		return superjsonResponse({ subagents: sessions.map(toSubagent) });
	}

	// The `/` menu's backend half (PROTOCOL.md §6 backend.commands): the
	// session's workspace's slash commands with their origins, shell facts
	// and template hashes — and never a template. A backend without the
	// capability answers unsupported, which maps to the 404 the composer
	// reads as "panel commands only".
	const commandsMatch = new RegExp(`^v1/agents/(${ID})/commands$`).exec(path);
	if (commandsMatch) {
		const sessionId = decodeURIComponent(commandsMatch[1]);
		const { commands } = await callOp(() => link.backendCommands({ sessionId }));
		return superjsonResponse({ commands: commands.map(toCommand) });
	}

	const subagentTimelineMatch = new RegExp(`^v1/agents/(${ID})/subagents/(${ID})/timeline$`).exec(
		path
	);
	if (subagentTimelineMatch) {
		const { snapshotToUpdates } = await import("$lib/server/code/machineTimeline");
		const childId = decodeURIComponent(subagentTimelineMatch[2]);
		const sync = await callOp(() => link.sessionSync({ sessionId: childId }));
		const updates =
			"snapshot" in sync
				? snapshotToUpdates(
						sync.snapshot,
						(sha256) => toolImageUrl(deviceId, childId, sha256),
						childId
					)
				: [];
		return superjsonResponse({ updates });
	}

	// One older page of the session's transcript (§6 session.history),
	// converted with the same per-message code path the snapshot uses so the
	// frames fold identically — and the same tool-image urls the stream
	// rides. The machine answers `unsupported` without the historyPaging
	// capability, which maps to the 404 the view reads as "nothing to page".
	const historyMatch = new RegExp(`^v1/agents/(${ID})/history$`).exec(path);
	if (historyMatch) {
		const sessionId = decodeURIComponent(historyMatch[1]);
		const before = z
			.string()
			.trim()
			.min(1)
			.max(128)
			.safeParse(event.url.searchParams.get("before") ?? "");
		if (!before.success) error(400, "Expected ?before= with a message id.");
		const limit = z.coerce
			.number()
			.int()
			.min(1)
			.max(500)
			.safeParse(event.url.searchParams.get("limit") ?? "");
		if (!limit.success) error(400, "Expected ?limit= between 1 and 500.");
		const page = await callOp(() =>
			link.sessionHistory({ sessionId, before: before.data, limit: limit.data })
		);
		const { transcriptMessagesToUpdates } = await import("$lib/server/code/machineTimeline");
		const updates = transcriptMessagesToUpdates({ messages: page.messages }, (sha256) =>
			toolImageUrl(deviceId, sessionId, sha256)
		);
		// A user frame's files ride the frame so the transcript renders them,
		// after a reload as much as live — the stream bridge does the same
		// for its replay. Looked up once per message, by the client message
		// id the attachment store keys.
		const ownerKey = codeAttachmentKey(deviceId, sessionId);
		for (const update of updates) {
			if (update.type !== "user" || !update.messageId) continue;
			const found = await findAttachments(ownerKey, update.messageId).catch(() => []);
			if (found.length) update.files = found;
		}
		return superjsonResponse({
			updates,
			hasMore: page.hasMore,
			...(page.before ? { before: page.before } : {}),
		});
	}

	const diffMatch = new RegExp(`^v1/agents/(${ID})/diff$`).exec(path);
	if (diffMatch) {
		const { files } = await callOp(() =>
			link.sessionDiff({ sessionId: decodeURIComponent(diffMatch[1]) })
		);
		return superjsonResponse({ files: toFileChanges(files) });
	}

	// The user's Keep/Revert marks for one reviewed turn ("session" for the whole session).
	const marksMatch = new RegExp(`^v1/agents/(${ID})/review-marks$`).exec(path);
	if (marksMatch) {
		const turn = z.string().trim().min(1).max(256).safeParse(event.url.searchParams.get("turn"));
		if (!turn.success) error(400, "Expected ?turn=.");
		const marks = await listReviewMarks(
			device.userId,
			deviceId,
			decodeURIComponent(marksMatch[1]),
			turn.data
		);
		return superjsonResponse({ marks }, { headers: { "Cache-Control": "private, no-store" } });
	}

	// What the agent changed in one turn (§6 session.changes). A galopin without the
	// capability answers the checkout's uncommitted changes, flagged `legacy`, so
	// the review still lists files and says to update.
	const changesMatch = new RegExp(`^v1/agents/(${ID})/changes$`).exec(path);
	if (changesMatch) {
		const sessionId = decodeURIComponent(changesMatch[1]);
		const messageId = z
			.string()
			.trim()
			.min(1)
			.max(256)
			.optional()
			.safeParse(event.url.searchParams.get("messageId") ?? undefined);
		if (!messageId.success) error(400, "Expected ?messageId= to be a message id.");
		if (device.machine?.capabilities.sessionChanges !== true) {
			const { files } = await callOp(() => link.sessionDiff({ sessionId }));
			return superjsonResponse({
				source: "uncommitted",
				scope: "workspace",
				running: false,
				legacy: true,
				files: toFileChanges(files),
			});
		}
		const raw = await callOp(() => link.sessionChanges({ sessionId, messageId: messageId.data }));
		const parsed = sessionChangesResultSchema.safeParse(raw);
		if (!parsed.success) error(502, "The machine sent a change list this version cannot read.");
		const res = parsed.data;
		const out: CodeChanges = {
			source: res.source,
			scope: res.scope,
			running: res.running === true,
			files: toFileChanges(res.files ?? []),
			...(res.since ? { since: res.since } : {}),
			...(res.truncated ? { truncated: true } : {}),
		};
		return superjsonResponse(out);
	}

	error(404, "Not available through this endpoint.");
};

const messageSchema = z.object({
	text: z.string().trim().min(1).max(16_000),
	// The key attachments (images/files) will key off once the attachment
	// store lands (spec's `session.prompt`, always carries one) — minted
	// here when the caller does not supply its own.
	messageId: z.string().trim().min(1).max(128).optional(),
});

/** `session.command`'s shape (PROTOCOL.md §6): the name is the command's
 * own, the arguments are the raw string the person typed (the same cap the
 * messages route applies — the expansion can only be shorter), and the
 * templateHash is what a confirmed first run carries back. The attachments
 * travel exactly as `messages` carries them, keyed under messageId. */
const commandSchema = z.object({
	name: z.string().regex(/^[A-Za-z0-9][\w.:-]{0,63}$/),
	arguments: z.string().max(16_000),
	messageId: z.string().trim().min(1).max(128).optional(),
	templateHash: z.string().trim().min(1).max(128).optional(),
});

// A fork handoff (parity plan §4.2(a)): a new session, on the caller's own
// source device by default or another of their own paired devices, seeded
// with a prompt and — when `carry` — the source transcript as a markdown
// attachment. `targetDevice` and `workspaceId` are ids the machine(s) issued;
// their own `${ID}`-shaped validation happens where they are used, same as
// every other id this route decodes from a path segment.
const handoffSchema = z.object({
	prompt: z.string().trim().min(1).max(16_000),
	targetDevice: z.string().trim().min(1).max(200).optional(),
	workspaceId: z.string().trim().min(1).max(200).optional(),
	modeId: z.string().trim().min(1).max(120).optional(),
	modelId: z.string().trim().min(1).max(200).optional(),
	carry: z.boolean(),
	uptoMessageId: z.string().trim().min(1).max(128).optional(),
	// Ask the machine for a native fork (capability `fork`: Mistral Vibe copies the session
	// itself, up to the turn) instead of seeding a new session with a chat-history file. Only
	// within one computer and workspace; a machine without it falls back to the handoff.
	native: z.boolean().optional(),
});

const modeSchema = z.object({
	modeId: z.string().trim().min(1).max(120),
});

const modelSchema = z.object({
	modelId: z.string().trim().min(1).max(200).nullable(),
});

const titleSchema = z.object({
	title: z.string().trim().max(120).nullable(),
});

const cancelSchema = z.unknown();

/** The only types the raw file route serves inline. */
/** A download is never rendered by this origin: raster images and plain text
 * keep their type (the attachment disposition still saves them), everything
 * else, scripts and HTML and SVG included, is an opaque byte stream. */
function downloadContentType(mime: string): string {
	return RAW_IMAGE_TYPES.has(mime) || mime.split(";")[0] === "text/plain"
		? mime
		: "application/octet-stream";
}

/** `attachment` with an ASCII fallback and the RFC 5987 UTF-8 name. */
function contentDisposition(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	)}`;
}

const RAW_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The blanket for one session. Anything but one of the three words is a 400
 * here; the machine still judges the session (unknown, or a subagent that
 * follows its root). */
const permissionModeSchema = z.object({
	mode: z.enum(["deny", "ask", "allow"]),
	/** ADR 0109: `ask` with `auto: true` is Auto (the user's per-class map, worked out here, never
	 * trusted from the browser); `allow` alone is Allow, hands off. */
	auto: z.boolean().optional(),
});

const createSchema = z.object({
	provider: z.string().trim().min(1).max(64).default("opencode"),
	posture: z.enum(["plan", "build"]).default("plan"),
	modeId: z.string().trim().min(1).max(120).optional(),
	modelId: z.string().trim().min(1).max(200).optional(),
	title: z.string().trim().max(120).optional(),
	workspaceId: z.string().trim().min(1).max(120),
});

// An absolute directory on the machine (a checkout the person can see
// there). Relative paths would resolve against whatever cwd the machine
// process was born with — unguessable from here, so refused.
const absolutePathSchema = z
	.string()
	.trim()
	.min(1)
	.max(1024)
	.refine(
		(p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p),
		"Expected an absolute path on the machine."
	);

const worktreeSchema = z.object({
	from: z.string().trim().min(1).max(120),
	branch: z.string().trim().min(1).max(200),
	base: z.string().trim().min(1).max(200).optional(),
});

// Either an existing directory, or a git worktree of an existing workspace
// — mirrors workspace.create's two forms (PROTOCOL.md §6).
const workspaceSchema = z.union([
	z.object({ path: absolutePathSchema, title: z.string().trim().max(120).optional() }),
	z.object({ worktree: worktreeSchema, title: z.string().trim().max(120).optional() }),
]);

const archiveWorkspaceSchema = z.object({
	removeWorktree: z.boolean().optional(),
	force: z.boolean().optional(),
});

const terminalOpenSchema = z.object({
	cols: z.number().int().min(1).max(2000),
	rows: z.number().int().min(1).max(2000),
	cwd: z.string().trim().max(4096).optional(),
	title: z.string().trim().max(120).optional(),
});

const profilesSetSchema = z.object({
	default: z.string().max(64).nullish(),
	profiles: z
		.array(z.object({ name: z.string().max(64), model: z.string().min(1).max(256) }))
		.max(MAX_DELEGATE_PROFILES),
});

const terminalNameSchema = z.object({ title: z.string().trim().min(1).max(120) });

const uploadBeginSchema = z.object({
	dir: z.string().max(4096).default("."),
	path: z.string().min(1).max(4096),
	size: z.number().int().min(0),
	overwrite: z.boolean().default(false),
	mkdirs: z.boolean().default(false),
});
const uploadIdSchema = z.object({ uploadId: z.string().min(1).max(128) });
/** Commit may carry the file's path, only so the audit row can name it. */
const uploadCommitMetaSchema = z.object({ path: z.string().max(4096) });

const fileWriteSchema = z.object({
	path: z.string().min(1).max(4096),
	// Base64 of 1 MiB is 1.4 MB; anything longer cannot be within the cap.
	content: z.string().max(2 * MAX_FILE_WRITE_BYTES),
	encoding: z.enum(["utf-8", "base64"]).default("utf-8"),
	baseRevision: z.string().max(256).nullable(),
});

const fileDeleteSchema = z.object({
	path: z.string().min(1).max(4096),
	baseRevision: z.string().min(1).max(256),
});

export const POST: RequestHandler = async (event) => {
	await requireCodeAgents(event.locals);
	const path = event.params.path ?? "";
	// A chunk is raw bytes; every other POST here is JSON.
	const isChunk = new RegExp(`^v1/workspaces/${ID}/files/upload/chunk$`).test(path);
	if (!isChunk) requireJsonBody(event.request);
	const method = "POST";
	if (!RULES.some((rule) => rule.method === method && rule.pattern.test(path))) {
		error(404, "Not available through this endpoint.");
	}
	const device = await getPairedDevice(event.locals, event.url.searchParams.get("device"));
	const deviceId = device._id.toString();
	const link = new MachineLink(deviceId);

	// The file browser's chunked upload (§9.3): the same rules as a save, one
	// file at a time in 8 MiB chunks, up to 200 MiB, any type. Each chunk
	// request carries raw bytes; this route forwards them as base64. The audit
	// row (path, size, outcome) is written at the commit or at a refusal,
	// never the content.
	const uploadMatch = new RegExp(
		`^v1/workspaces/(${ID})/files/upload/(begin|chunk|commit|abort)$`
	).exec(path);
	if (uploadMatch) {
		const workspaceId = decodeURIComponent(uploadMatch[1]);
		const phase = uploadMatch[2];
		await requireFileWriteAllowed(event, device, deviceId, workspaceId);
		if (device.machine?.capabilities.fileUpload !== true) {
			await recordCodeAudit(event, { action: "files.upload.refused", deviceId, workspaceId });
			error(
				403,
				"galopin on this computer cannot take uploads yet: update it to upload files here."
			);
		}
		const uploadId = event.url.searchParams.get("uploadId") ?? "";
		const fail = async (err: unknown, audit?: (outcome: string) => Promise<void>) => {
			if (!(err instanceof OpError)) throw err;
			await audit?.(err.code);
			if (err.code === "conflict") {
				return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
			}
			return callOp(() => Promise.reject(err));
		};
		if (phase === "chunk") {
			const declared = Number(event.request.headers.get("content-length") ?? "0");
			if (declared > UPLOAD_MAX_CHUNK_BYTES) error(413, "A chunk is at most 16 MiB.");
			const offset = Number(event.url.searchParams.get("offset"));
			if (!uploadId || !Number.isInteger(offset) || offset < 0)
				error(400, "Expected uploadId and offset.");
			const bytes = Buffer.from(await event.request.arrayBuffer());
			if (bytes.length > UPLOAD_MAX_CHUNK_BYTES) error(413, "A chunk is at most 16 MiB.");
			try {
				const { received } = await link.filesUploadChunk({
					uploadId,
					offset,
					content: bytes.toString("base64"),
				});
				return superjsonResponse(
					{ received },
					{ headers: { "Cache-Control": "private, no-store" } }
				);
			} catch (err) {
				return fail(err);
			}
		}
		const form = await readJson(event.request);
		if (phase === "begin") {
			const parsed = uploadBeginSchema.safeParse(form);
			if (!parsed.success) error(400, "Expected { dir?, path, size, overwrite?, mkdirs? }.");
			const { dir, path: relPath, size, overwrite, mkdirs } = parsed.data;
			if (size > UPLOAD_MAX_FILE_BYTES) {
				await recordCodeAudit(event, {
					action: "files.upload",
					deviceId,
					workspaceId,
					path: dir === "." ? relPath : `${dir}/${relPath}`,
					bytes: size,
					outcome: "too_large",
				});
				error(413, `A file is uploaded up to ${UPLOAD_MAX_FILE_BYTES / 1024 / 1024} MiB.`);
			}
			const audited = dir === "." ? relPath : `${dir}/${relPath}`;
			try {
				const { uploadId: id } = await link.filesUploadBegin({
					workspaceId,
					dir,
					path: relPath,
					size,
					overwrite,
					mkdirs,
				});
				return superjsonResponse(
					{ uploadId: id },
					{ headers: { "Cache-Control": "private, no-store" } }
				);
			} catch (err) {
				return fail(err, (outcome) =>
					recordCodeAudit(event, {
						action: "files.upload",
						deviceId,
						workspaceId,
						path: audited,
						bytes: size,
						outcome,
					})
				);
			}
		}
		const idParsed = uploadIdSchema.safeParse(form);
		if (!idParsed.success) error(400, "Expected { uploadId }.");
		if (phase === "abort") {
			await callOp(() => link.filesUploadAbort({ uploadId: idParsed.data.uploadId }));
			return superjsonResponse({}, { headers: { "Cache-Control": "private, no-store" } });
		}
		// commit
		const meta = uploadCommitMetaSchema.safeParse(form);
		const auditCommit = (outcome: string, bytes?: number) =>
			recordCodeAudit(event, {
				action: "files.upload",
				deviceId,
				workspaceId,
				path: meta.success ? meta.data.path : undefined,
				bytes,
				outcome,
			});
		try {
			const { entry } = await link.filesUploadCommit({ uploadId: idParsed.data.uploadId });
			await auditCommit("ok", entry.size);
			return superjsonResponse({ entry }, { headers: { "Cache-Control": "private, no-store" } });
		} catch (err) {
			return fail(err, (outcome) => auditCommit(outcome));
		}
	}

	const body = await readJson(event.request);

	// The editor's save (§9.3). A conflict answers 409 with the revision now on
	// disk, so the editor can offer to overwrite against it; the audit row has
	// the path and the size, never the content.
	const fileWriteMatch = new RegExp(`^v1/workspaces/(${ID})/files/content$`).exec(path);
	if (fileWriteMatch) {
		const workspaceId = decodeURIComponent(fileWriteMatch[1]);
		await requireFileWriteAllowed(event, device, deviceId, workspaceId);
		const parsed = fileWriteSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { path, content, encoding?, baseRevision }.");
		const { path: relPath, content, encoding, baseRevision } = parsed.data;
		const bytes =
			encoding === "base64"
				? Buffer.from(content, "base64").length
				: Buffer.byteLength(content, "utf8");
		const audit = (outcome: string) =>
			recordCodeAudit(event, {
				action: "files.write",
				deviceId,
				workspaceId,
				path: relPath,
				bytes,
				outcome,
			});
		if (bytes > MAX_FILE_WRITE_BYTES) {
			await audit("too_large");
			error(413, "A file can be saved here up to 1 MiB.");
		}
		try {
			const { entry } = await link.filesWrite({
				workspaceId,
				path: relPath,
				content,
				encoding,
				baseRevision,
			});
			await audit("ok");
			return superjsonResponse({ entry }, { headers: { "Cache-Control": "private, no-store" } });
		} catch (err) {
			if (!(err instanceof OpError)) throw err;
			await audit(err.code);
			if (err.code === "conflict") {
				const revision = err.details?.revision;
				return superjsonResponse(
					{
						code: "conflict",
						message: err.message,
						revision: typeof revision === "string" ? revision : null,
					},
					{ status: 409 }
				);
			}
			return callOp(() => Promise.reject(err));
		}
	}

	// Save one file's review marks (replaces the row).
	const marksSaveMatch = new RegExp(`^v1/agents/(${ID})/review-marks$`).exec(path);
	if (marksSaveMatch) {
		const parsed = reviewMarkSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { turn, path, pair, kept, keptHunks, reverted }.");
		const saved = await saveReviewMark(
			device.userId,
			deviceId,
			decodeURIComponent(marksSaveMatch[1]),
			parsed.data
		);
		if (!saved) error(429, "This session already holds as many review marks as it may.");
		return superjsonResponse({ ok: true });
	}

	// Delete one file (§9.3 files.delete): a conflict is the same 409 as a save's.
	const fileDeleteMatch = new RegExp(`^v1/workspaces/(${ID})/files/delete$`).exec(path);
	if (fileDeleteMatch) {
		const workspaceId = decodeURIComponent(fileDeleteMatch[1]);
		await requireFileWriteAllowed(event, device, deviceId, workspaceId);
		if (device.machine?.capabilities.fileDelete !== true) {
			await recordCodeAudit(event, { action: "files.delete.refused", deviceId, workspaceId });
			error(
				403,
				"galopin on this computer cannot delete files yet: update it to delete files here."
			);
		}
		const parsed = fileDeleteSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { path, baseRevision }.");
		const { path: relPath, baseRevision } = parsed.data;
		const audit = (outcome: string) =>
			recordCodeAudit(event, {
				action: "files.delete",
				deviceId,
				workspaceId,
				path: relPath,
				outcome,
			});
		try {
			await link.filesDelete({ workspaceId, path: relPath, baseRevision });
			await audit("ok");
			return superjsonResponse({}, { headers: { "Cache-Control": "private, no-store" } });
		} catch (err) {
			if (!(err instanceof OpError)) throw err;
			await audit(err.code);
			if (err.code === "conflict") {
				return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
			}
			return callOp(() => Promise.reject(err));
		}
	}

	// The git panel's writes (§9.3, ADR 0135). The audit row names the op and
	// the outcome, never a path, a message or a diff.
	const gitPost = new RegExp(`^v1/workspaces/(${ID})/git/(stage|unstage|commit|branch)$`).exec(
		path
	);
	if (gitPost) {
		const workspaceId = decodeURIComponent(gitPost[1]);
		const op = gitPost[2];
		await requireGitAllowed(event, device, deviceId, workspaceId, true);
		const schema =
			op === "commit" ? gitCommitSchema : op === "branch" ? gitBranchSchema : gitPathsSchema;
		const parsed = schema.safeParse(body);
		if (!parsed.success) {
			error(
				400,
				op === "commit"
					? "Expected { message }."
					: op === "branch"
						? "Expected { action: create|switch, name }."
						: "Expected { paths }."
			);
		}
		const audit = (outcome: string) =>
			recordCodeAudit(event, { action: `git.${op}`, deviceId, workspaceId, outcome });
		const noStore = { headers: { "Cache-Control": "private, no-store" } };
		try {
			let result: unknown;
			if (op === "stage") {
				result = await link.gitStage({
					workspaceId,
					...(parsed.data as z.infer<typeof gitPathsSchema>),
				});
			} else if (op === "unstage") {
				result = await link.gitUnstage({
					workspaceId,
					...(parsed.data as z.infer<typeof gitPathsSchema>),
				});
			} else if (op === "commit") {
				result = await link.gitCommit({
					workspaceId,
					...(parsed.data as z.infer<typeof gitCommitSchema>),
				});
			} else {
				result = await link.gitBranch({
					workspaceId,
					...(parsed.data as z.infer<typeof gitBranchSchema>),
				});
			}
			await audit("ok");
			return superjsonResponse(result, noStore);
		} catch (err) {
			if (!(err instanceof OpError)) throw err;
			await audit(err.code);
			// A hook that failed or timed out: its output goes to the panel with the message.
			const output = err.details?.output;
			if (op === "commit" && typeof output === "string") {
				return superjsonResponse(
					{
						code: err.code,
						message: err.message,
						reason: err.details?.reason === "timeout" ? "timeout" : "failed",
						output,
					},
					{ status: 400, headers: { "Cache-Control": "private, no-store" } }
				);
			}
			return callOp(() => Promise.reject(err));
		}
	}

	const terminalOpenMatch = new RegExp(`^v1/workspaces/(${ID})/terminals$`).exec(path);
	if (terminalOpenMatch) {
		const workspaceId = decodeURIComponent(terminalOpenMatch[1]);
		await requireTerminalAllowed(event, device, deviceId, { workspaceId });
		const parsed = terminalOpenSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { cols, rows, cwd?, title? }.");
		const { terminal } = await callOp(() => link.terminalOpen({ workspaceId, ...parsed.data }));
		await recordCodeAudit(event, {
			action: "terminal.open",
			deviceId,
			workspaceId,
			terminalId: terminal.id,
		});
		return superjsonResponse({ terminal });
	}

	const terminalNameMatch = new RegExp(`^v1/terminals/(${ID})/name$`).exec(path);
	if (terminalNameMatch) {
		const terminalId = decodeURIComponent(terminalNameMatch[1]);
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		const parsed = terminalNameSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { title }.");
		const { terminal } = await callOp(() =>
			link.terminalRename({ terminalId, title: parsed.data.title })
		);
		return superjsonResponse({ terminal });
	}

	// The terminal connect ticket (ADR 0090 §5, PROTOCOL.md §9.6): minted
	// only through the ordinary hooks (this route), never at the WebSocket
	// upgrade itself. Step-up (D6) gates minting on the session's OIDC
	// auth_time; a stale or missing one answers 401 with a reauth hint
	// rather than the veto's 403, so the UI can tell "sign in again" apart
	// from "this machine doesn't allow terminals".
	const terminalTicketMatch = new RegExp(`^v1/terminals/(${ID})/ticket$`).exec(path);
	if (terminalTicketMatch) {
		const terminalId = decodeURIComponent(terminalTicketMatch[1]);
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		if (!(await sessionAuthFresh(event.locals.sessionId))) {
			await recordCodeAudit(event, { action: "terminal.ticket_failed", deviceId, terminalId });
			return superjsonResponse(
				{ code: "reauth_required", message: "Sign in again to open a terminal." },
				{ status: 401 }
			);
		}
		// `locals.user` is guaranteed by requireCodeAgents (called at the top
		// of this handler); this re-check is only to satisfy the type checker.
		if (!event.locals.user) error(401, "Login required");
		const ticket = mintTerminalTicket({
			userId: event.locals.user._id.toString(),
			sessionId: event.locals.sessionId,
			deviceId,
			terminalId,
		});
		await recordCodeAudit(event, { action: "terminal.ticket_minted", deviceId, terminalId });
		return superjsonResponse({ ticket });
	}

	if (path === "v1/workspaces") {
		const parsed = workspaceSchema.safeParse(body);
		if (!parsed.success) {
			error(
				400,
				"Expected { path, title? } with an absolute path, or { worktree: { from, branch, base? }, title? }."
			);
		}
		const { workspace } = await callOp(() => link.workspaceCreate(parsed.data));
		return superjsonResponse({ workspace: toWorkspace(workspace) });
	}

	if (path === "v1/agents") {
		const parsed = createSchema.safeParse(body);
		if (!parsed.success) {
			error(400, "Expected { workspaceId, provider?, posture?, modeId?, modelId?, title? }.");
		}
		if (parsed.data.modelId) {
			const check = await modelDrivable(link, device, parsed.data.modelId, parsed.data.workspaceId);
			if (!check.ok) error(403, modelRefusalMessage(check.reason));
		}
		const { session } = await callOp(() =>
			link.sessionCreate({
				workspaceId: parsed.data.workspaceId,
				backend: parsed.data.provider,
				// A live mode id from the machine's list wins; the posture pair is the
				// fallback for callers that only know plan/build (opencode's ids).
				modeId: parsed.data.modeId ?? (parsed.data.posture === "build" ? "build" : "plan"),
				...(parsed.data.modelId ? { modelId: parsed.data.modelId } : {}),
				...(parsed.data.title ? { title: parsed.data.title } : {}),
			})
		);
		return superjsonResponse({ agent: toSession(session) });
	}

	const messageMatch = new RegExp(`^v1/agents/(${ID})/messages$`).exec(path);
	if (messageMatch) {
		const parsed = messageSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { text }.");
		const sessionId = decodeURIComponent(messageMatch[1]);
		// Files the composer uploaded under this message id travel with the prompt. With no
		// messageId there can be none: the browser uploads under the id it then sends.
		const attachments = parsed.data.messageId
			? await promptAttachments(
					codeAttachmentKey(device._id.toHexString(), sessionId),
					parsed.data.messageId
				)
			: [];
		await callOp(() =>
			link.sessionPrompt({
				sessionId,
				text: parsed.data.text,
				clientMessageId: parsed.data.messageId ?? randomUUID(),
				...(attachments.length ? { attachments } : {}),
			})
		);
		return superjsonResponse({ ok: true });
	}

	// A slash command run (PROTOCOL.md §6 session.command): accepted at
	// once, the turn streams as events. The machine owns every gate — the
	// shell veto, fileDeny, the model policy, the agent-escalation rule —
	// and answers not_found / conflict / forbidden / invalid, which callOp
	// maps onto their statuses. This side re-lists once so its own audit row
	// can carry the command's origin and shell fact, and never its
	// arguments; a name the machine no longer lists is refused here with
	// the same not_found the machine would give.
	const commandMatch = new RegExp(`^v1/agents/(${ID})/command$`).exec(path);
	if (commandMatch) {
		const parsed = commandSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { name, arguments, messageId?, templateHash? }.");
		const sessionId = decodeURIComponent(commandMatch[1]);
		const listed = await callOp(() => link.backendCommands({ sessionId }));
		const command = listed.commands.find((candidate) => candidate.name === parsed.data.name);
		if (!command) error(404, `No command named "${parsed.data.name}" on this machine.`);
		// Wire-null and field-absent both mean unknown: the machine never
		// affirmed anything about this command's shell.
		const shell = command.shell == null ? "unknown" : command.shell ? "true" : "false";
		const auditCommand = (outcome: string) =>
			recordCodeAudit(event, {
				action: "code.command",
				deviceId,
				name: command.name,
				origin: command.origin ?? "unknown",
				shell,
				outcome,
			});
		const attachments = parsed.data.messageId
			? await promptAttachments(
					codeAttachmentKey(device._id.toHexString(), sessionId),
					parsed.data.messageId
				)
			: [];
		try {
			await callOp(() =>
				link.sessionCommand({
					sessionId,
					name: parsed.data.name,
					arguments: parsed.data.arguments,
					clientMessageId: parsed.data.messageId ?? randomUUID(),
					...(parsed.data.templateHash ? { templateHash: parsed.data.templateHash } : {}),
					...(attachments.length ? { attachments } : {}),
				})
			);
		} catch (err) {
			// The row records the refusal too. callOp already mapped the
			// machine's OpError onto its HTTP status by now, so the outcome
			// reads back off the status (SvelteKit's HttpError carries it).
			const status =
				typeof err === "object" && err !== null && "status" in err
					? (err as { status?: unknown }).status
					: undefined;
			await auditCommand(
				status === 409
					? "conflict"
					: status === 403
						? "forbidden"
						: status === 404
							? "not_found"
							: status === 400
								? "invalid"
								: "error"
			);
			throw err;
		}
		await auditCommand("run");
		return superjsonResponse({ ok: true });
	}

	// A fork handoff (parity plan §4.2(a)): sync the source for its snapshot,
	// curate it into a "chat history" attachment when carrying, create the
	// child on the chosen (default: source) device/workspace, and send the
	// prompt with that attachment. No lineage label exists on this wire — the
	// child's header instead reads its own title (`AgentView`'s "Handed off
	// from ‹title›", a title-based link, per the spec's "keep it simple").
	const handoffMatch = new RegExp(`^v1/agents/(${ID})/handoff$`).exec(path);
	if (handoffMatch) {
		const parsed = handoffSchema.safeParse(body);
		if (!parsed.success) {
			error(
				400,
				"Expected { prompt, carry, targetDevice?, workspaceId?, modeId?, modelId?, uptoMessageId? }."
			);
		}
		const sourceSessionId = decodeURIComponent(handoffMatch[1]);
		const targetDevice = parsed.data.targetDevice
			? await getPairedDevice(event.locals, parsed.data.targetDevice)
			: device;
		const targetLink =
			targetDevice._id.toString() === device._id.toString()
				? link
				: new MachineLink(targetDevice._id.toString());

		const { session: sourceSession } = await callOp(() =>
			link.sessionGet({ sessionId: sourceSessionId })
		);
		// The child lands in the requested workspace, else the source session's: the
		// model is checked against that workspace's offer, as the panel's lists are.
		const childWorkspaceId = parsed.data.workspaceId ?? sourceSession.workspaceId;
		if (parsed.data.modelId) {
			const check = await modelDrivable(
				targetLink,
				targetDevice,
				parsed.data.modelId,
				childWorkspaceId
			);
			if (!check.ok) error(403, modelRefusalMessage(check.reason, "The target computer"));
		}

		if (
			parsed.data.native &&
			targetLink === link &&
			(!parsed.data.workspaceId || parsed.data.workspaceId === sourceSession.workspaceId)
		) {
			// Only the fork itself may fall back (404: this machine cannot fork natively). Once
			// a fork exists, a later step that fails removes it again, so no second session is
			// ever made by the handoff below.
			let forked: { session: Session } | null = null;
			try {
				forked = await callOp(() =>
					link.sessionFork({
						sessionId: sourceSessionId,
						...(parsed.data.uptoMessageId ? { messageId: parsed.data.uptoMessageId } : {}),
						title: `${HANDOFF_TITLE_PREFIX}${sourceSession.title}`.slice(0, 120),
					})
				);
			} catch (err) {
				const status = (err as { status?: unknown } | null)?.status;
				if (status !== 404) throw err;
			}
			if (forked) {
				const fork = forked.session;
				try {
					if (parsed.data.modeId && parsed.data.modeId !== fork.modeId) {
						await callOp(() =>
							link.sessionSetMode({ sessionId: fork.id, modeId: parsed.data.modeId as string })
						);
					}
					if (parsed.data.modelId && parsed.data.modelId !== fork.modelId) {
						await callOp(() =>
							link.sessionSetModel({ sessionId: fork.id, modelId: parsed.data.modelId as string })
						);
					}
					await callOp(() => link.sessionPrompt({ sessionId: fork.id, text: parsed.data.prompt }));
				} catch (err) {
					await link.sessionArchive({ sessionId: fork.id }).catch(() => undefined);
					throw err;
				}
				return superjsonResponse({
					agent: toSession(fork),
					deviceId: targetDevice._id.toString(),
				});
			}
		}

		let attachments: Array<{ type: "file"; mime: string; filename: string; url: string }> = [];
		if (parsed.data.carry) {
			const sync = await callOp(() => link.sessionSync({ sessionId: sourceSessionId }));
			if ("snapshot" in sync) {
				const { markdown } = buildHandoffHistory(sync.snapshot, parsed.data.uptoMessageId);
				if (markdown.trim()) {
					const base64 = Buffer.from(markdown, "utf8").toString("base64");
					attachments = [
						{
							type: "file",
							mime: "text/markdown",
							filename: "chat-history.md",
							url: `data:text/markdown;base64,${base64}`,
						},
					];
				}
			}
		}

		const { session } = await callOp(() =>
			targetLink.sessionCreate({
				workspaceId: parsed.data.workspaceId ?? sourceSession.workspaceId,
				backend: sourceSession.backend,
				title: `${HANDOFF_TITLE_PREFIX}${sourceSession.title}`.slice(0, 120),
				...(parsed.data.modeId ? { modeId: parsed.data.modeId } : {}),
				...(parsed.data.modelId ? { modelId: parsed.data.modelId } : {}),
			})
		);

		await callOp(() =>
			targetLink.sessionPrompt({
				sessionId: session.id,
				text: parsed.data.prompt,
				...(attachments.length ? { attachments } : {}),
			})
		);

		return superjsonResponse({
			agent: toSession(session),
			deviceId: targetDevice._id.toString(),
		});
	}

	const modeMatch = new RegExp(`^v1/agents/(${ID})/mode$`).exec(path);
	if (modeMatch) {
		const parsed = modeSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { modeId }.");
		await callOp(() =>
			link.sessionSetMode({
				sessionId: decodeURIComponent(modeMatch[1]),
				modeId: parsed.data.modeId,
			})
		);
		return superjsonResponse({ ok: true, notice: null });
	}

	const modelMatch = new RegExp(`^v1/agents/(${ID})/model$`).exec(path);
	if (modelMatch) {
		const parsed = modelSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { modelId: string | null }.");
		if (parsed.data.modelId) {
			const sessionId = decodeURIComponent(modelMatch[1]);
			// The offer is per workspace: check the model against the session's own.
			const { session } = await callOp(() => link.sessionGet({ sessionId }));
			const check = await modelDrivable(link, device, parsed.data.modelId, session.workspaceId);
			if (!check.ok) error(403, modelRefusalMessage(check.reason));
			await callOp(() =>
				link.sessionSetModel({
					sessionId,
					modelId: parsed.data.modelId as string,
				})
			);
		}
		return superjsonResponse({ ok: true });
	}

	const cancelMatch = new RegExp(`^v1/agents/(${ID})/cancel$`).exec(path);
	if (cancelMatch) {
		cancelSchema.parse(body);
		await callOp(() => link.sessionCancel({ sessionId: decodeURIComponent(cancelMatch[1]) }));
		return superjsonResponse({ ok: true });
	}

	// Withdraw a follow-up that is still waiting for the running turn (capability
	// `queue`): `id` is the clientMessageId it was sent with. A prompt already sent
	// is a 404, like any capability the machine lacks.
	const dequeueMatch = new RegExp(`^v1/agents/(${ID})/dequeue$`).exec(path);
	if (dequeueMatch) {
		const parsed = z.object({ id: z.string().trim().min(1).max(128) }).safeParse(body);
		if (!parsed.success) error(400, "Expected { id }.");
		await callOp(() =>
			link.sessionDequeue({
				sessionId: decodeURIComponent(dequeueMatch[1]),
				id: parsed.data.id,
			})
		);
		return superjsonResponse({ ok: true });
	}

	// Manual context compaction ("Compact now", M3). `unsupported` (the
	// backend has no `compact` capability) surfaces as a 404 through
	// `callOp`, same as any other capability the machine lacks.
	const compactMatch = new RegExp(`^v1/agents/(${ID})/compact$`).exec(path);
	if (compactMatch) {
		cancelSchema.parse(body);
		await callOp(() => link.sessionCompact({ sessionId: decodeURIComponent(compactMatch[1]) }));
		return superjsonResponse({ ok: true });
	}

	// Thinking effort (capability `efforts`): one of the model's levels, or
	// null for its default; the machine sends it with every prompt.
	const effortMatch = new RegExp(`^v1/agents/(${ID})/effort$`).exec(path);
	if (effortMatch) {
		const parsed = z
			.object({ effort: z.string().trim().min(1).max(32).nullable() })
			.safeParse(body);
		if (!parsed.success) error(400, "Expected { effort: string | null }.");
		await callOp(() =>
			link.sessionSetEffort({
				sessionId: decodeURIComponent(effortMatch[1]),
				effort: parsed.data.effort,
			})
		);
		return superjsonResponse({ ok: true });
	}

	// Retry and rollback (capability `revert`): roll the session back to just
	// before one of its user messages, or undo that before the next prompt.
	// `unsupported` surfaces as a 404 and a mid-turn session as a 400,
	// through `callOp` like every other op.
	const revertMatch = new RegExp(`^v1/agents/(${ID})/revert$`).exec(path);
	if (revertMatch) {
		const parsed = z.object({ messageId: z.string().trim().min(1).max(200) }).safeParse(body);
		if (!parsed.success) error(400, "Expected { messageId }.");
		await callOp(() =>
			link.sessionRevert({
				sessionId: decodeURIComponent(revertMatch[1]),
				messageId: parsed.data.messageId,
			})
		);
		return superjsonResponse({ ok: true });
	}
	const unrevertMatch = new RegExp(`^v1/agents/(${ID})/unrevert$`).exec(path);
	if (unrevertMatch) {
		cancelSchema.parse(body);
		await callOp(() => link.sessionUnrevert({ sessionId: decodeURIComponent(unrevertMatch[1]) }));
		return superjsonResponse({ ok: true });
	}

	// Replace the machine's delegate profiles, whole. The machine validates
	// everything that matters (names, count, that each model is one it
	// offers, the default); this only shapes the body. Audited by device,
	// the default's name and the outcome, never the model ids.
	if (path === "v1/profiles") {
		const parsed = profilesSetSchema.safeParse(body);
		if (!parsed.success) {
			error(
				400,
				"Expected { default: string | null, profiles: [{ name, model }] } with each name once."
			);
		}
		const names = parsed.data.profiles.map((p) => p.name);
		if (new Set(names).size !== names.length) error(400, "Each profile name may appear once.");
		const set = { default: parsed.data.default ?? null, profiles: parsed.data.profiles };
		const audit = {
			action: "profiles.set",
			deviceId,
			...(set.default ? { name: set.default } : {}),
		};
		try {
			const stored = await callOp(() => link.profilesSet(delegateProfilesBody(set)));
			await recordCodeAudit(event, { ...audit, outcome: "sent" });
			return superjsonResponse(parseDelegateProfiles(stored));
		} catch (err) {
			await recordCodeAudit(event, { ...audit, outcome: "refused" });
			throw err;
		}
	}

	// The session's blanket: Deny / Ask / Allow, until changed. The machine
	// decides what that means (the untouched set, the ceiling, subagents
	// following their root) and answers `invalid` for a subagent's id, which
	// `callOp` surfaces as a 400. The answer says only that the machine took
	// it; the client re-reads the session for the truth. Audited by session
	// and mode.
	const permissionModeMatch = new RegExp(`^v1/agents/(${ID})/permission-mode$`).exec(path);
	if (permissionModeMatch) {
		const parsed = permissionModeSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { mode: 'deny' | 'ask' | 'allow', auto?: boolean }.");
		const sessionId = decodeURIComponent(permissionModeMatch[1]);
		const auto = parsed.data.mode === "ask" && parsed.data.auto === true;
		const audit = {
			action: "permission.mode",
			deviceId,
			sessionId,
			mode: auto ? "auto" : parsed.data.mode,
		};
		const owner = event.locals.user;
		if (auto && !owner) error(401, "Login required");
		const autoClasses = auto && owner ? await autoClassesFor(owner._id) : undefined;
		try {
			await callOp(() =>
				link.sessionSetPermissionMode({
					sessionId,
					mode: parsed.data.mode,
					...(autoClasses ? { autoClasses } : {}),
				})
			);
		} catch (err) {
			await recordCodeAudit(event, { ...audit, outcome: "refused" });
			throw err;
		}
		await recordCodeAudit(event, { ...audit, outcome: "sent" });
		return superjsonResponse({ ok: true });
	}

	const agentNameMatch = new RegExp(`^v1/agents/(${ID})/name$`).exec(path);
	if (agentNameMatch) {
		const parsed = z.object({ name: z.string().trim().min(1).max(120) }).safeParse(body);
		if (!parsed.success) error(400, "Expected { name }.");
		await callOp(() =>
			link.sessionRename({
				sessionId: decodeURIComponent(agentNameMatch[1]),
				title: parsed.data.name,
			})
		);
		return superjsonResponse({ ok: true });
	}

	const titleMatch = new RegExp(`^v1/workspaces/(${ID})/title$`).exec(path);
	if (titleMatch) {
		const parsed = titleSchema.safeParse(body);
		if (!parsed.success) error(400, "Expected { title: string | null }.");
		const workspaceId = decodeURIComponent(titleMatch[1]);
		if (!parsed.data.title) return superjsonResponse({ title: null });
		const { workspace } = await callOp(() =>
			link.workspaceRename({ workspaceId, title: parsed.data.title as string })
		);
		return superjsonResponse({ title: workspace.name });
	}

	const permissionMatch = new RegExp(`^v1/agents/(${ID})/permissions/(${ID})$`).exec(path);
	if (permissionMatch) {
		// The card's own three buttons, unmediated: "once" and "always" both
		// answer through the same call the agent's tool is waiting on, and
		// only differ in whether the grant outlives this one call
		// (`permission.reply`, spec §8). There is no fourth option to invent
		// here — the machine owns the scoping, not this route.
		//
		// `childSessionId` carries a subagent's ask: the card's elicitation
		// id is only unique per session, so the parent's stream labels the
		// child's asks with the session the reply must reach. It is
		// validated to live on this same machine (a `session.get` on this
		// link — the link itself is already scoped to the caller's paired
		// device) before anything is forwarded to it.
		const parsed = z
			.object({
				decision: z.enum(["once", "always", "reject"]),
				childSessionId: z.string().trim().min(1).max(200).optional(),
				/** A relay card's ticket hash (ADR 0121): the answer is for the card the user saw. */
				ticket: z.string().trim().min(1).max(128).optional(),
			})
			.safeParse(body);
		if (!parsed.success)
			error(400, "Expected { decision: 'once' | 'always' | 'reject', childSessionId?, ticket? }.");
		const parentSessionId = decodeURIComponent(permissionMatch[1]);
		const targetSessionId = await resolveReplyTarget(
			link,
			parentSessionId,
			parsed.data.childSessionId
		);
		const requestId = decodeURIComponent(permissionMatch[2]);
		const owner = event.locals.user;
		if (!owner) error(401, "Login required");
		// Relayed coordination (ADR 0121 section 5): this route, and only this one, mints the
		// approval ticket of a relay card, for the signed-in owner answering once. The reviewer's
		// and the rules' replies go through `MachineLink.permissionReply` directly and never pass
		// here, so they cannot mint. Order matters: mint (an atomic asked to approved), forward,
		// and revoke the ticket if forwarding fails or the machine says the ask was already
		// answered. "Always" is once for a relay card: nothing is stored for it.
		let decision = parsed.data.decision;
		let minted = false;
		if (decision !== "reject") {
			// A ticket on this very ask (same computer, id AND session) binds the answer to the card
			// the user saw: no ticket hash, a stale one or a tombstone is refused and nothing is
			// forwarded, so a card changed under the user's eyes can never be approved by it. A reply
			// for another session's ask of the same id never touches this ticket.
			const held = await findTicket(deviceId, requestId);
			if (held && held.callerSessionId === targetSessionId) {
				if (
					held.state === "spoiled" ||
					(held.state === "asked" && held.hash !== parsed.data.ticket)
				) {
					error(
						409,
						"This request changed after it was shown. Reload the page to see it as it is now."
					);
				}
			}
			minted =
				(await approveTicket(
					owner._id,
					deviceId,
					requestId,
					targetSessionId,
					parsed.data.ticket
				)) !== null;
			if (minted) decision = "once";
		}
		let replied;
		try {
			replied = await callOp(() =>
				link.permissionReply({
					sessionId: targetSessionId,
					requestId,
					decision,
					// This route is a human's click; the machine stores an "always"
					// even where the class is limited to ask only for this actor.
					actor: { kind: "user" },
				})
			);
		} catch (err) {
			if (minted) await revokeTicket(deviceId, requestId);
			throw err;
		}
		if (minted && (replied as { alreadyResolved?: boolean } | undefined)?.alreadyResolved) {
			await revokeTicket(deviceId, requestId);
		}
		if (decision === "reject") await rejectTicket(owner._id, deviceId, requestId);
		// The machine answers "already resolved" for an ask something else
		// answered first: not an error, and the card says so.
		return superjsonResponse({
			ok: true,
			...((replied as { alreadyResolved?: boolean } | undefined)?.alreadyResolved
				? { alreadyResolved: true }
				: {}),
		});
	}

	// The user-question tool design: the SAME "accept"/"decline" vocabulary
	// AskQuestion.svelte's own onanswer prop already emits (chat's own
	// ask_user_question answers through the same two actions), translated
	// here into question.reply's "answer"/"reject".
	const questionMatch = new RegExp(`^v1/agents/(${ID})/questions/(${ID})$`).exec(path);
	if (questionMatch) {
		const parsed = z
			.object({
				decision: z.enum(["accept", "decline"]),
				answers: z.array(z.array(z.string())).optional(),
				childSessionId: z.string().trim().min(1).max(200).optional(),
			})
			.safeParse(body);
		if (!parsed.success)
			error(
				400,
				"Expected { decision: 'accept' | 'decline', answers?: string[][], childSessionId? }."
			);
		const parentSessionId = decodeURIComponent(questionMatch[1]);
		const targetSessionId = await resolveReplyTarget(
			link,
			parentSessionId,
			parsed.data.childSessionId
		);
		await callOp(() =>
			link.questionReply({
				sessionId: targetSessionId,
				requestId: decodeURIComponent(questionMatch[2]),
				decision: parsed.data.decision === "accept" ? "answer" : "reject",
				...(parsed.data.answers ? { answers: parsed.data.answers } : {}),
			})
		);
		return superjsonResponse({ ok: true });
	}

	const archiveAgentMatch = new RegExp(`^v1/agents/(${ID})/archive$`).exec(path);
	if (archiveAgentMatch) {
		await callOp(() =>
			link.sessionArchive({ sessionId: decodeURIComponent(archiveAgentMatch[1]) })
		);
		return superjsonResponse({ ok: true });
	}

	const archiveWorkspaceMatch = new RegExp(`^v1/workspaces/(${ID})/archive$`).exec(path);
	if (archiveWorkspaceMatch) {
		const parsed = archiveWorkspaceSchema.safeParse(body ?? {});
		if (!parsed.success) error(400, "Expected { removeWorktree?, force? }.");
		await callOp(() =>
			link.workspaceArchive({
				workspaceId: decodeURIComponent(archiveWorkspaceMatch[1]),
				...(parsed.data.removeWorktree ? { removeWorktree: true } : {}),
				...(parsed.data.force ? { force: true } : {}),
			})
		);
		return superjsonResponse({ ok: true });
	}

	error(404, "Not available through this endpoint.");
};

export const DELETE: RequestHandler = async (event) => {
	await requireCodeAgents(event.locals);
	const path = event.params.path ?? "";
	const agentMatch = new RegExp(`^v1/agents/(${ID})$`).exec(path);
	const terminalMatch = new RegExp(`^v1/terminals/(${ID})$`).exec(path);
	const approvalMatch = new RegExp(`^v1/agents/(${ID})/permission-approvals/(${ID})$`).exec(path);
	if (
		!RULES.some((rule) => rule.method === "DELETE" && rule.pattern.test(path)) &&
		!agentMatch &&
		!terminalMatch
	) {
		error(404, "Not available through this endpoint.");
	}
	const device = await getPairedDevice(event.locals, event.url.searchParams.get("device"));
	const deviceId = device._id.toString();
	const link = new MachineLink(deviceId);

	// Forget one exception (what "Always allow" left behind) — a tightening:
	// that command asks again. The exception's patterns (for bash, the command
	// text) are never read here and never audited; the row says who removed
	// which exception, where.
	if (approvalMatch) {
		const sessionId = decodeURIComponent(approvalMatch[1]);
		const approvalId = decodeURIComponent(approvalMatch[2]);
		try {
			await callOp(() => link.permissionSavedRemove({ id: approvalId, sessionId }));
		} catch (err) {
			await recordCodeAudit(event, {
				action: "permission.saved.remove",
				deviceId,
				sessionId,
				approvalId,
				outcome: "refused",
			});
			throw err;
		}
		await recordCodeAudit(event, {
			action: "permission.saved.remove",
			deviceId,
			sessionId,
			approvalId,
			outcome: "removed",
		});
		return superjsonResponse({ ok: true });
	}

	if (terminalMatch) {
		const terminalId = decodeURIComponent(terminalMatch[1]);
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		const force = event.url.searchParams.get("force") === "true";
		await callOp(() => link.terminalClose({ terminalId, ...(force ? { force: true } : {}) }));
		await recordCodeAudit(event, { action: "terminal.close", deviceId, terminalId });
		return superjsonResponse({ ok: true });
	}

	// agentMatch is guaranteed here: the guard above requires one of the two.
	const sessionId = decodeURIComponent((agentMatch as RegExpExecArray)[1]);
	await callOp(() => link.sessionDelete({ sessionId }));
	// The session is gone on the machine; what it was sent goes with it.
	await deleteAttachments(codeAttachmentKey(device._id.toHexString(), sessionId)).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's attachments")
	);
	await deleteSessionReviewMarks(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's review marks")
	);
	return superjsonResponse({ ok: true });
};
