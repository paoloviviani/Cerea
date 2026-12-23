import { terminalsClose } from "#lib/codeContract.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { closeTerminal } from "#lib/server/code/panel/terminals.ts";

export const DELETE = codeRoute(terminalsClose, async (ctx) => {
	const terminalId = ctx.params.id;
	await requireTerminalAllowed(ctx.event, ctx.device, ctx.deviceId, { terminalId });
	const { force } = ctx.query(["force"]);
	await closeTerminal(ctx.event, ctx.deviceId, ctx.link, terminalId, Boolean(force));
	return { ok: true as const };
});

export const fallback = codeFallback;
