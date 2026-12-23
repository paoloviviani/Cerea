import { getGitStatusEndpoint } from "#lib/api/v3/git.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { statusItem } from "#lib/server/api/v3/serialize/git.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";

export const GET = agentRoute(
	getGitStatusEndpoint,
	async ({ event, device, deviceId, link, query }) => {
		const { workspaceId } = query;
		await requireGitAllowed(event, device, deviceId, workspaceId, false);
		return statusItem(await callOp(() => link.gitStatus({ workspaceId })));
	}
);

export const fallback = apiMethodNotAllowed;
