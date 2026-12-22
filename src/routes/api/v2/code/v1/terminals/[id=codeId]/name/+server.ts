import { terminalsRename } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(terminalsRename, async (ctx) => {
	const terminalId = ctx.params.id;
	await requireTerminalAllowed(ctx.event, ctx.device, ctx.deviceId, { terminalId });
	const { title } = await ctx.body();
	const { terminal } = await callOp(() => ctx.link.terminalRename({ terminalId, title }));
	return { terminal };
});

export const fallback = codeFallback;
