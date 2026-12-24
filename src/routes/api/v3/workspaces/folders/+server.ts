import { suggestWorkspaceFoldersEndpoint } from "#lib/api/v3/workspaces.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { folderItem } from "#lib/server/api/v3/serialize/workspace.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";

export const GET = agentRoute(suggestWorkspaceFoldersEndpoint, async ({ link, query }) => {
	const prefix = query.prefix ?? "";
	const { directories } = await callOp(() => link.workspaceSuggest({ prefix }));
	return { items: directories.map(folderItem) };
});

export const fallback = apiMethodNotAllowed;
