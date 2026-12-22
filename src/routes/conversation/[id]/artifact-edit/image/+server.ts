import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
	writeAttachment,
} from "#lib/server/files/uploadFile.ts";
import { fileRef } from "#lib/utils/documentFiles.ts";
import { error, json } from "@sveltejs/kit";
import { fileTypeFromBuffer } from "file-type";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "./$types";

/** What can be placed in a document: pictures a browser and the exports both show. */
const PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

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
	// What the bytes are decides, not what the browser said.
	const sniffed = (await fileTypeFromBuffer(new Uint8Array(await file.arrayBuffer())))?.mime;
	if (!sniffed || !PICTURES.has(sniffed)) error(415, "Only pictures can be added here.");
	try {
		const stored = await writeAttachment(
			new File([file], file.name || "picture", { type: sniffed }),
			conversationId.toString(),
			locals.token
		);
		return json({ ref: fileRef(stored.value), sha256: stored.value, mime: stored.mime });
	} catch (err) {
		if (err instanceof AttachmentTooLargeError) error(413, err.message);
		if (err instanceof UnsupportedAttachmentError) error(415, err.message);
		throw err;
	}
};
