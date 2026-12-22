import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { requestSnapshot } from "#lib/server/euroOffice/commandService.ts";
import { officeExtension } from "#lib/server/euroOffice/store.ts";

const body = z.object({
	name: z.string().min(1).max(512),
	/** An optional name for the version ("Before the budget changes"). */
	label: z.string().trim().max(120).optional(),
});

/**
 * "Save a version" (ADR 0135 §1): keep what the live document holds now as a snapshot, named when the
 * user named it. The owner of the conversation only. The editors are asked to save first, so the
 * snapshot has what is on screen; with no editor open, the working copy is the snapshot.
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!euroOfficeConfig()) error(404, "Not available");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const { name, label } = parsed.data;
	if (!officeExtension(name)) error(400, "Not a Word, Excel or PowerPoint file");
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");
	const result = await requestSnapshot({
		conversationId,
		name,
		...(label ? { label } : {}),
		...(locals.user ? { userId: locals.user._id } : {}),
	});
	return json({ result });
};
