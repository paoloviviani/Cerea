import { agentsCreate, agentsList } from "#lib/codeContract.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { createSession, listSessions } from "#lib/server/code/panel/sessions.ts";

export const GET = codeRoute(agentsList, async ({ link }) => {
	const { sessions, partial } = await listSessions(link);
	return { agents: sessions.map(toSession), ...(partial ? { complete: false } : {}) };
});

export const POST = codeRoute(agentsCreate, async (ctx) => {
	const body = await ctx.body();
	const session = await createSession(ctx.link, ctx.deviceId, ctx.device, {
		workspaceId: body.workspaceId,
		provider: body.provider,
		// A live mode id from the machine's list wins; the posture pair is the
		// fallback for callers that only know plan/build (opencode's ids).
		modeId: body.modeId ?? (body.posture === "build" ? "build" : "plan"),
		modelId: body.modelId,
		title: body.title,
		plugins: body.plugins,
	});
	return { agent: toSession(session) };
});

export const fallback = codeFallback;
