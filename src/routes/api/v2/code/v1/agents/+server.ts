import { agentsCreate, agentsList } from "#lib/codeContract.ts";
import { modelDrivable, modelRefusalMessage } from "#lib/server/code/agentSessions.ts";
import { recordSessionCreated } from "#lib/server/code/messageOrigins.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { error } from "@sveltejs/kit";

export const GET = codeRoute(agentsList, async ({ link }) => {
	const { sessions, complete, fromMemory } = await callOp(() => link.sessionList());
	// Either way a session missing here is not known to be gone.
	const partial = complete === false || fromMemory === true;
	return { agents: sessions.map(toSession), ...(partial ? { complete: false } : {}) };
});

export const POST = codeRoute(agentsCreate, async (ctx) => {
	const body = await ctx.body();
	if (body.modelId) {
		const check = await modelDrivable(ctx.link, ctx.device, body.modelId, body.workspaceId);
		if (!check.ok) error(403, modelRefusalMessage(check.reason));
	}
	const { session } = await callOp(() =>
		ctx.link.sessionCreate({
			workspaceId: body.workspaceId,
			backend: body.provider,
			// A live mode id from the machine's list wins; the posture pair is the
			// fallback for callers that only know plan/build (opencode's ids).
			modeId: body.modeId ?? (body.posture === "build" ? "build" : "plan"),
			...(body.modelId ? { modelId: body.modelId } : {}),
			...(body.title ? { title: body.title } : {}),
		})
	);
	// Cerea created it: the reviewer then knows no words reached it before Cerea's (ADR 0156).
	await recordSessionCreated({
		userId: ctx.device.userId,
		deviceId: ctx.deviceId,
		sessionId: session.id,
	});
	return { agent: toSession(session) };
});

export const fallback = codeFallback;
