import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { assertOwnVersion, ownConversation } from "$lib/server/cryptpad/access";
import {
	MAX_WORKING_COPY_BYTES,
	looksLikeOfficeZip,
	putWorkingCopy,
} from "$lib/server/cryptpad/store";

/**
 * CryptPad's autosave (`events.onSave`, posted by the page): the body is the whole file. It becomes
 * the file's working copy, not a version (see `commitWorkingCopy`). Owner only; the session was
 * opened on `sha`, which must be one of the conversation's own versions.
 */
export const POST: RequestHandler = async ({ params, locals, url, request }) => {
	const name = url.searchParams.get("name") ?? "";
	const sha = url.searchParams.get("sha") ?? "";
	const messageId = url.searchParams.get("messageId") ?? "";
	if (!/^[0-9a-f]{64}$/.test(sha) || !messageId) error(400, "Invalid request");
	const conversationId = await ownConversation(locals, params.id, name);
	const declared = Number(request.headers.get("content-length") ?? 0);
	if (declared > MAX_WORKING_COPY_BYTES) error(413, "Too large");
	const bytes = Buffer.from(await request.arrayBuffer());
	if (bytes.length > MAX_WORKING_COPY_BYTES) error(413, "Too large");
	if (!looksLikeOfficeZip(bytes)) error(400, "Not an Office file");
	await assertOwnVersion(conversationId, name, sha);
	await putWorkingCopy({
		conversationId,
		userId: locals.user?._id,
		name,
		sourceSha: sha,
		messageId,
		bytes,
	});
	return json({ ok: true, size: bytes.length });
};
