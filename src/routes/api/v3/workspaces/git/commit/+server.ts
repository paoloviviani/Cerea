import { commitGitEndpoint } from "#lib/api/v3/git.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { commitItem } from "#lib/server/api/v3/serialize/git.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { auditedGitWrite } from "#lib/server/code/panel/git.ts";

export const POST = agentRoute(
	commitGitEndpoint,
	async ({ event, device, deviceId, link, body }) => {
		const { workspaceId, message } = body;
		await requireGitAllowed(event, device, deviceId, workspaceId, true);
		const result = await callOp(() =>
			auditedGitWrite({ event, deviceId, workspaceId }, "commit", () =>
				link.gitCommit({ workspaceId, message })
			)
		);
		return commitItem(result);
	}
);

export const fallback = apiMethodNotAllowed;
