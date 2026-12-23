import { stageGitFilesEndpoint } from "#lib/api/v3/git.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { auditedGitWrite } from "#lib/server/code/panel/git.ts";

export const POST = agentRoute(
	stageGitFilesEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const { workspaceId, paths, staged } = body;
		await requireGitAllowed(event, device, deviceId, workspaceId, true);
		await callOp(() =>
			auditedGitWrite({ event, deviceId, workspaceId }, staged ? "stage" : "unstage", () =>
				staged ? link.gitStage({ workspaceId, paths }) : link.gitUnstage({ workspaceId, paths })
			)
		);
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
