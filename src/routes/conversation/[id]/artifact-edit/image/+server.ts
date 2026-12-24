import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { storeDocumentPicture } from "#lib/server/artifactEdits/documentFile.ts";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "./$types";

/**
 * A picture added in the document editor (insert, paste, drop): stored as a file of the chat, the
 * same store and limits as an upload, and answered as the reference the Markdown holds
 * (`![alt](cerea-file:<sha256>)`, see `utils/documentFiles.ts`). Always as the chat's owner.
 */
export const POST: RequestHandler = async ({ locals, params, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const form = await request.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File) || file.size === 0) error(400, "No picture provided");
	return json(await storeDocumentPicture(conversationId, file, locals.token));
};
