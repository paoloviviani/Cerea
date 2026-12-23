import type { RequestHandler } from "./$types";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { wakeTurn } from "#lib/server/generation/parkedSweeper.ts";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";

const bodySchema = z.object({ messageId: z.string().min(1) });

/**
 * "Check now": the user would rather not sit out the rest of a parked turn's
 * timer. Separate from the generation stream for the same reason answering an
 * elicitation is — by now no run is holding the turn at all, and the pod that
 * parked it need not be this one.
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");

	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid wake request");

	if (!(await wakeTurn(conversationId, parsed.data.messageId))) {
		error(409, "That turn is not waiting on a timer");
	}

	return json({ ok: true });
};
