/**
 * The machine's shapes, mapped onto the panel's (`CodeAgent.ts`). The mapping exists so the wire
 * type and the UI type can drift without a silent field rename crossing the seam.
 */
import { visiblePendingPermissions } from "#lib/server/review/wording.ts";
import type { Command, Directory, Session, Workspace } from "#lib/types/machineProtocol.ts";
import type {
	CodeAgentSession,
	CodeCommand,
	CodeDirectory,
	CodeFileChange,
	CodeSubagent,
	CodeTurnState,
	CodeWorkspace,
} from "#lib/types/CodeAgent.ts";
import { hasBackgroundWork } from "#lib/utils/sessionWork.ts";

export function toWorkspace(workspace: Workspace): CodeWorkspace {
	return {
		id: workspace.id,
		name: workspace.name,
		path: workspace.path,
		isGitRepo: workspace.isGitRepo,
		...(workspace.worktreeOf ? { worktreeOf: workspace.worktreeOf } : {}),
		...(workspace.branch ? { branch: workspace.branch } : {}),
	};
}

export function toDirectory(dir: Directory): CodeDirectory {
	return {
		path: dir.path,
		name: dir.name,
		isGitRepo: dir.isGitRepo,
		...(dir.leadsToRoot ? { leadsToRoot: true } : {}),
	};
}

export function toSession(session: Session): CodeAgentSession {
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
		...(session.background ? { background: session.background } : {}),
		...(session.spawnedBy ? { spawnedBy: session.spawnedBy } : {}),
	};
}

export function toSubagent(session: Session): CodeSubagent {
	const status: CodeSubagent["status"] = hasBackgroundWork(session)
		? "running"
		: session.status === "error"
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

export function toFileChanges(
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
export function toCommand(command: Command): CodeCommand {
	return {
		name: command.name,
		...(command.description ? { description: command.description } : {}),
		source: command.source,
		...(command.origin ? { origin: command.origin } : {}),
		hints: command.hints ?? [],
		...(command.agent ? { agent: command.agent } : {}),
		...(command.model ? { model: command.model } : {}),
		...(command.subtask ? { subtask: true } : {}),
		...(command.shell != null ? { shell: command.shell } : {}),
		...(command.shellSnippets?.length ? { shellSnippets: command.shellSnippets } : {}),
		...(command.fileRefs?.length ? { fileRefs: command.fileRefs } : {}),
		...(command.templateHash ? { templateHash: command.templateHash } : {}),
	};
}
