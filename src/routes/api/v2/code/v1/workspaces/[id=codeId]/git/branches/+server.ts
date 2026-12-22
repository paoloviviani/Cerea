import { gitBranches } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { NO_STORE } from "#lib/server/code/panel/git.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(gitBranches, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireGitAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId, false);
	return ctx.json(
		await callOp(() => ctx.link.gitBranch({ workspaceId, action: "list" })),
		NO_STORE
	);
});

export const fallback = codeFallback;
