import { agentsModel } from "#lib/codeContract.ts";
import { modelDrivable, modelRefusalMessage } from "#lib/server/code/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { error } from "@sveltejs/kit";

export const POST = codeRoute(agentsModel, async (ctx) => {
	const { modelId } = await ctx.body();
	if (modelId) {
		const sessionId = ctx.params.id;
		// The offer is per workspace: check the model against the session's own.
		const { session } = await callOp(() => ctx.link.sessionGet({ sessionId }));
		const check = await modelDrivable(ctx.link, ctx.device, modelId, session.workspaceId);
		if (!check.ok) error(403, modelRefusalMessage(check.reason));
		await callOp(() => ctx.link.sessionSetModel({ sessionId, modelId }));
	}
	return { ok: true };
});

export const fallback = codeFallback;
