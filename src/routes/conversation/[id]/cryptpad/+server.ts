import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { z } from "zod";
import { base } from "$app/paths";
import { cryptpadConfig, sessionKey } from "$lib/server/cryptpad/config";
import { assertOwnVersion, ownConversation } from "$lib/server/cryptpad/access";
import { attachmentShaOf, latestVersionOf, officeExtension } from "$lib/server/euroOffice/store";
import { collections } from "$lib/server/database";

const body = z.object({
	name: z.string().min(1).max(512),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** The message that holds the file. */
	messageId: z.string().min(1).max(128),
	lang: z.enum(["en", "it"]).default("en"),
});

const DOCUMENT_TYPE = { docx: "doc", xlsx: "sheet", pptx: "presentation" } as const;
/** Seconds between CryptPad's autosaves to Cerea (it saves only when something changed). */
export const AUTOSAVE_SECONDS = 5;

/**
 * What the page needs to open one file in CryptPad: the script URL, the collaborative session key
 * and the document link CryptPad's API fetches the bytes from (Cerea's own, same origin, behind the
 * user's session). Only the file's newest version, only the owner: older versions open in the
 * preview. Nothing is stored for the session: the key is derived (see `sessionKey`).
 */
export const POST: RequestHandler = async ({ params, locals, request, url }) => {
	const cfg = cryptpadConfig();
	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const { name, sha256, messageId, lang } = parsed.data;
	const conversationId = await ownConversation(locals, params.id, name);
	const ext = officeExtension(name);
	if (!cfg || !ext) error(404, "Not available");

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: { $elemMatch: { id: messageId } } } }
	);
	if (!conversation?.messages?.[0]) error(404, "Message not found");
	await assertOwnVersion(conversationId, name, sha256);
	const latest = await latestVersionOf(conversationId, name);
	const newest = latest ? latest.sha256 : await attachmentShaOf(conversationId, name);
	if (newest !== sha256) error(409, "Only the newest version opens in the editor");

	const key = sessionKey({ cid: conversationId.toString(), name, sha: sha256 });
	const query = new URLSearchParams({ name, sha: sha256 });
	return json({
		apiUrl: `${cfg.publicUrl}/cryptpad-api.js`,
		publicUrl: cfg.publicUrl,
		key,
		config: {
			document: {
				url: `${url.origin}${base}/conversation/${conversationId}/cryptpad/file?${query}`,
				fileType: ext,
				key,
				title: name,
			},
			documentType: DOCUMENT_TYPE[ext],
			editorConfig: { lang, mode: "edit" },
			autosave: AUTOSAVE_SECONDS,
		},
	});
};
