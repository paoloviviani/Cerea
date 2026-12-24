import { changeGitBranchEndpoint, listGitBranchesEndpoint } from "#lib/api/v3/git.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { branchesItem } from "#lib/server/api/v3/serialize/git.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { auditedGitWrite } from "#lib/server/code/panel/git.ts";

export const GET = agentRoute(
	listGitBranchesEndpoint,
	async ({ event, device, deviceId, link, query }) => {
		const { workspaceId } = query;
		await requireGitAllowed(event, device, deviceId, workspaceId, false);
		return branchesItem(await callOp(() => link.gitBranch({ workspaceId, action: "list" })));
	}
);

export const POST = agentRoute(
	changeGitBranchEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const { workspaceId, action, name } = body;
		await requireGitAllowed(event, device, deviceId, workspaceId, true);
		const result = await callOp(() =>
			auditedGitWrite({ event, deviceId, workspaceId }, "branch", () =>
				link.gitBranch({ workspaceId, action, name })
			)
		);
		return branchesItem(result);
	}
);

export const fallback = apiMethodNotAllowed;
