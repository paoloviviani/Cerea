import { agentsRemoveApproval } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Forget one exception (what "Always allow" left behind): a tightening, that command asks again.
// The exception's patterns (for bash, the command text) are never read here and never audited; the
// row says who removed which exception, where.
export const DELETE = codeRoute(agentsRemoveApproval, async (ctx) => {
	const sessionId = ctx.params.id;
	const approvalId = ctx.params.approvalId;
	const { deviceId } = ctx;
	try {
		await callOp(() => ctx.link.permissionSavedRemove({ id: approvalId, sessionId }));
	} catch (err) {
		await recordCodeAudit(ctx.event, {
			action: "permission.saved.remove",
			deviceId,
			sessionId,
			approvalId,
			outcome: "refused",
		});
		throw err;
	}
	await recordCodeAudit(ctx.event, {
		action: "permission.saved.remove",
		deviceId,
		sessionId,
		approvalId,
		outcome: "removed",
	});
	return { ok: true };
});

export const fallback = codeFallback;
