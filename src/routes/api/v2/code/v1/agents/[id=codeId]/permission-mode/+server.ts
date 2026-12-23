import { agentsPermissionMode } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { setPermissionMode } from "#lib/server/code/panel/sessions.ts";

// The answer says only that the machine took it; the client re-reads the session for the truth.
// The machine answers `invalid` for a subagent's id, which `callOp` surfaces as a 400.
export const POST = codeRoute(agentsPermissionMode, async (ctx) => {
	const body = await ctx.body();
	await setPermissionMode(ctx.event, ctx.link, ctx.deviceId, ctx.params.id, body);
	return { ok: true };
});

export const fallback = codeFallback;
