import { agentsRemoveApproval } from "#lib/codeContract.ts";
import { forgetApproval } from "#lib/server/code/panel/approvals.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const DELETE = codeRoute(agentsRemoveApproval, (ctx) =>
	forgetApproval(ctx, ctx.params.id, ctx.params.approvalId)
);

export const fallback = codeFallback;
