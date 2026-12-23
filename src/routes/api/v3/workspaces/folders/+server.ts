import { suggestWorkspaceFoldersEndpoint } from "#lib/api/v3/workspaces.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { folderItem } from "#lib/server/api/v3/serialize/workspace.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";

export const GET = agentRoute(
	suggestWorkspaceFoldersEndpoint,
	async ({ link, deviceId, query }) => {
		const prefix = query.prefix ?? "";
		const { directories } = await callOp(() => link.workspaceSuggest({ prefix }));
		return pageOfArray(
			`folders:${deviceId}:${prefix}`,
			directories.map(folderItem),
			(folder) => folder.path,
			query
		);
	}
);

export const fallback = apiMethodNotAllowed;
