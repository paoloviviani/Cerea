import { getGitDiffEndpoint } from "#lib/api/v3/git.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { diffItem, largeDiff } from "#lib/server/api/v3/serialize/git.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { panelRefusal } from "#lib/server/code/panel/refusal.ts";

export const GET = agentRoute(
	getGitDiffEndpoint,
	async ({ event, device, deviceId, link, query }) => {
		const { workspaceId, path, staged = false } = query;
		await requireGitAllowed(event, device, deviceId, workspaceId, false);
		try {
			return diffItem(await callOp(() => link.gitDiff({ workspaceId, path, staged })));
		} catch (thrown) {
			const refusal = panelRefusal(thrown);
			if (refusal?.code !== "file_too_large") throw thrown;
			return largeDiff(path, staged, refusal.detail);
		}
	}
);

export const fallback = apiMethodNotAllowed;
