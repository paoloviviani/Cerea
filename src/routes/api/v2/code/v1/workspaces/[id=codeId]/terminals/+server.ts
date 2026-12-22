import { terminalsList, terminalsOpen } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The terminal (ADR 0090, PROTOCOL.md §9): a machine op behind the double veto (the deployment
// switch, checked here; the machine's own policy, checked here and again by galopin).
export const GET = codeRoute(terminalsList, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireTerminalAllowed(ctx.event, ctx.device, ctx.deviceId, { workspaceId });
	const { terminals } = await callOp(() => ctx.link.terminalList({ workspaceId }));
	return { terminals };
});

export const POST = codeRoute(terminalsOpen, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireTerminalAllowed(ctx.event, ctx.device, ctx.deviceId, { workspaceId });
	const body = await ctx.body();
	const { terminal } = await callOp(() => ctx.link.terminalOpen({ workspaceId, ...body }));
	await recordCodeAudit(ctx.event, {
		action: "terminal.open",
		deviceId: ctx.deviceId,
		workspaceId,
		terminalId: terminal.id,
	});
	return { terminal };
});

export const fallback = codeFallback;
