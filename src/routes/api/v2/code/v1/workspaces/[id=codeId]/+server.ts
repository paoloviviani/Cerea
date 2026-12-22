import { workspacesGet } from "#lib/codeContract.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import { toWorkspace } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(workspacesGet, async ({ link, params }) => {
	const workspace = await resolveWorkspace(link, params.id);
	return { workspace: toWorkspace(workspace) };
});

export const fallback = codeFallback;
