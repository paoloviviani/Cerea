import { workspacesAgents } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(workspacesAgents, async ({ link, params }) => {
	await resolveWorkspace(link, params.id);
	const { sessions } = await callOp(() => link.sessionList({ workspaceId: params.id }));
	return { agents: sessions.map(toSession) };
});

export const fallback = codeFallback;
