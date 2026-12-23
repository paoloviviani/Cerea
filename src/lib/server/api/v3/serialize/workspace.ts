/** A computer's workspaces and folders, as `/api/v3/workspaces` answers them. */
import type { WorkspaceFolderItem, WorkspaceItem } from "#lib/api/v3/workspaces.ts";
import type { Directory, Workspace } from "#lib/types/machineProtocol.ts";

/* Every wire field is sent or named here as left out, so that a new one fails `npm run check`. */
type AssertNever<T extends never> = T;
export type WorkspaceIsMapped = AssertNever<Exclude<keyof Workspace, keyof WorkspaceItem>>;
export type DirectoryIsMapped = AssertNever<Exclude<keyof Directory, keyof WorkspaceFolderItem>>;

export function workspaceItem(w: Workspace): WorkspaceItem {
	return {
		id: w.id,
		name: w.name,
		path: w.path,
		createdAt: w.createdAt,
		isGitRepo: w.isGitRepo,
		...(w.worktreeOf ? { worktreeOf: w.worktreeOf } : {}),
		...(w.branch ? { branch: w.branch } : {}),
	};
}

export function folderItem(d: Directory): WorkspaceFolderItem {
	return {
		path: d.path,
		name: d.name,
		isGitRepo: d.isGitRepo,
		...(d.leadsToRoot ? { leadsToRoot: true } : {}),
	};
}
