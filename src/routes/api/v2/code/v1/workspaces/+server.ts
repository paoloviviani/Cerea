import { workspacesCreate, workspacesList } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toWorkspace } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(workspacesList, async ({ link }) => {
	const { workspaces } = await callOp(() => link.workspaceList());
	return { workspaces: workspaces.map(toWorkspace) };
});

export const POST = codeRoute(workspacesCreate, async (ctx) => {
	const body = await ctx.body();
	const { workspace } = await callOp(() => ctx.link.workspaceCreate(body));
	return { workspace: toWorkspace(workspace) };
});

export const fallback = codeFallback;
