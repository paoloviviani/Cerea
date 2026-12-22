import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { MAX_DELIVERABLE_BYTES } from "#lib/server/execution/deliverables.ts";
import { PDF_TOO_LARGE_MESSAGE, commitPdfSave } from "#lib/server/pdfEditor/save.ts";

/** The file plus the multipart framing and the three short fields. */
const MAX_BODY_BYTES = MAX_DELIVERABLE_BYTES + 64 * 1024;

const answer = (status: number, message: string, reason?: string) =>
	json({ message, ...(reason ? { reason } : {}) }, { status });

/** The body up to the cap, or null past it: nothing larger is ever held. */
async function readCapped(request: Request): Promise<Buffer | null> {
	if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
	if (!request.body) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_BODY_BYTES) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

/**
 * A save from the PDF viewer (ADR 0168): `file` (the PDF pdf.js wrote), `name`, `baseSha` (the
 * version that was open) and `messageId`. The owner of the conversation only; the rules are in
 * `server/pdfEditor/save.ts`.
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

	const body = await readCapped(request);
	if (!body) return answer(413, PDF_TOO_LARGE_MESSAGE, "too_large");
	const form = await new Response(new Uint8Array(body), {
		headers: { "content-type": request.headers.get("content-type") ?? "" },
	})
		.formData()
		.catch(() => null);
	const file = form?.get("file");
	const name = form?.get("name");
	const baseSha = form?.get("baseSha");
	const messageId = form?.get("messageId");
	if (
		!(file instanceof File) ||
		typeof name !== "string" ||
		typeof baseSha !== "string" ||
		typeof messageId !== "string" ||
		!/^[0-9a-f]{64}$/.test(baseSha)
	) {
		return answer(400, "Invalid request");
	}
	// eslint-disable-next-line no-control-regex -- control bytes are not part of a file name
	if (name.length > 512 || !/\.pdf$/i.test(name) || /[/\\\u0000-\u001f]/.test(name)) {
		return answer(404, "There is no such PDF in this chat.", "base_missing");
	}
	const message = await collections.conversations.findOne(
		{ _id: conversationId, "messages.id": messageId },
		{ projection: { _id: 1 } }
	);
	if (!message) error(404, "Message not found");

	const result = await commitPdfSave({
		conversationId,
		...(locals.user ? { userId: locals.user._id } : {}),
		messageId,
		name,
		baseSha,
		bytes: Buffer.from(await file.arrayBuffer()),
	});
	if (result.kind === "refused") return answer(result.status, result.message, result.reason);
	if (result.kind === "unchanged") return json({ unchanged: true });
	const { version, sha256, supersededVersion, update } = result;
	return json({ version, sha256, ...(supersededVersion ? { supersededVersion } : {}), update });
};
