import { terminalsClose } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const DELETE = codeRoute(terminalsClose, async (ctx) => {
	const terminalId = ctx.params.id;
	await requireTerminalAllowed(ctx.event, ctx.device, ctx.deviceId, { terminalId });
	const { force } = ctx.query(["force"]);
	await callOp(() => ctx.link.terminalClose({ terminalId, ...(force ? { force: true } : {}) }));
	await recordCodeAudit(ctx.event, {
		action: "terminal.close",
		deviceId: ctx.deviceId,
		terminalId,
	});
	return { ok: true as const };
});

export const fallback = codeFallback;
