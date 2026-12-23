/**
 * `GET /api/v2/conversations/:id/message/:messageId/cost`: what the gateway
 * charged for this assistant turn (`turnCost.ts`), read when the user opens
 * the turn details unless the turn already stored its settled cost
 * (`turnCostSettle.ts` does that when the turn ends). This is the fallback for
 * a cost that is still provisional or missing; a settled cost is stored with
 * `stats.costSource = "gateway"`, so it is asked for once.
 */
import { type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { messageCost } from "#lib/server/conversation/manage.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);
	const conversation = await resolveConversation(params.id ?? "", locals);
	return superjsonResponse(await messageCost(locals, conversation, params.messageId ?? ""));
};
