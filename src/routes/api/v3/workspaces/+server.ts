import {
	archiveWorkspaceEndpoint,
	listWorkspacesEndpoint,
	openWorkspaceEndpoint,
	updateWorkspaceEndpoint,
} from "#lib/api/v3/workspaces.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { workspaceItem } from "#lib/server/api/v3/serialize/workspace.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { archiveWorkspace } from "#lib/server/code/panel/workspaces.ts";

export const GET = agentRoute(listWorkspacesEndpoint, async ({ link, deviceId, query }) => {
	const { workspaces } = await callOp(() => link.workspaceList());
	return pageOfArray(`workspaces:${deviceId}`, workspaces.map(workspaceItem), (w) => w.id, query);
});

export const POST = agentRoute(openWorkspaceEndpoint, async ({ link, body }) => {
	const { path, worktree, title } = body;
	const { workspace } = await callOp(() => link.workspaceCreate({ path, worktree, title }));
	return workspaceItem(workspace);
});

export const PATCH = agentRoute(updateWorkspaceEndpoint, async ({ link, body }) => {
	const { workspaceId, name } = body;
	const { workspace } = await callOp(() => link.workspaceRename({ workspaceId, title: name }));
	return workspaceItem(workspace);
});

export const DELETE = agentRoute(archiveWorkspaceEndpoint, async ({ link, query }) => {
	await archiveWorkspace(link, query.workspaceId, query);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
