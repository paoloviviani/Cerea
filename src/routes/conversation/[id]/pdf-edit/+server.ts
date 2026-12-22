import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { MAX_DELIVERABLE_BYTES } from "#lib/server/execution/deliverables.ts";
import {
	PDF_SAVE_RUNNING_MESSAGE,
	PDF_SAVE_RUNNING_REASON,
	PDF_TOO_LARGE_MESSAGE,
	baseName,
	commitPdfSave,
	pdfAttachmentStatus,
} from "#lib/server/pdfEditor/save.ts";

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
 * A name the page could show for a PDF: the store's base name, or a run's path inside its output
 * folder (`out/report.pdf`). No traversal, no backslashes, no control characters.
 */
const isPdfName = (name: string) =>
	name.length <= 512 &&
	/\.pdf$/i.test(name) &&
	// eslint-disable-next-line no-control-regex -- control bytes are not part of a file name
	!/[\\\u0000-\u001f\u007f]/.test(name) &&
	name.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** Who has a save in flight: one at a time each, so one person cannot hold every check and body. */
const saving = new Set<string>();

/** The conversation, when it is the caller's own; otherwise the request fails. */
async function ownConversation(id: string, locals: App.Locals): Promise<ObjectId> {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");
	return conversationId;
}

/**
 * Whether an attached PDF (`name`, `sha`, on the branch of `messageId`) is still the newest
 * version of its name. The page asks before it offers Edit on an attachment.
 */
export const GET: RequestHandler = async ({ params, locals, url }) => {
	const conversationId = await ownConversation(params.id, locals);
	const name = url.searchParams.get("name") ?? "";
	const sha = url.searchParams.get("sha") ?? "";
	const messageId = url.searchParams.get("messageId") ?? "";
	const status =
		isPdfName(name) && /^[0-9a-f]{64}$/.test(sha)
			? await pdfAttachmentStatus(conversationId, baseName(name), sha, messageId)
			: null;
	if (!status) return answer(404, "There is no such PDF in this chat.", "base_missing");
	return json(status);
};

/**
 * A save from the PDF viewer (ADR 0168): `file` (the PDF pdf.js wrote), `name`, `baseSha` (the
 * version that was open), `messageId`, and optionally `leafId` (the branch shown) and `saveKey`
 * (this save, when sent again). The owner of the conversation only; the rules are in
 * `server/pdfEditor/save.ts`.
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	const conversationId = await ownConversation(params.id, locals);
	const owner = locals.user ? `user:${locals.user._id}` : `session:${locals.sessionId}`;
	if (saving.has(owner)) {
		return answer(429, PDF_SAVE_RUNNING_MESSAGE, PDF_SAVE_RUNNING_REASON);
	}
	saving.add(owner);
	try {
		return await save(conversationId, locals, request);
	} finally {
		saving.delete(owner);
	}
};

async function save(conversationId: ObjectId, locals: App.Locals, request: Request) {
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
	const leafId = form?.get("leafId");
	const saveKey = form?.get("saveKey");
	if (
		!(file instanceof File) ||
		typeof name !== "string" ||
		typeof baseSha !== "string" ||
		typeof messageId !== "string" ||
		!/^[0-9a-f]{64}$/.test(baseSha) ||
		(typeof saveKey === "string" && !/^[A-Za-z0-9-]{8,64}$/.test(saveKey))
	) {
		return answer(400, "Invalid request");
	}
	if (!isPdfName(name)) {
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
		...(typeof leafId === "string" ? { leafId } : {}),
		...(typeof saveKey === "string" ? { saveKey } : {}),
		name,
		baseSha,
		bytes: Buffer.from(await file.arrayBuffer()),
	});
	if (result.kind === "refused") return answer(result.status, result.message, result.reason);
	if (result.kind === "unchanged") return json({ unchanged: true });
	const {
		name: storedName,
		version,
		sha256,
		supersededVersion,
		supersededSha256,
		supersededOrigin,
		update,
	} = result;
	return json({
		name: storedName,
		version,
		sha256,
		...(supersededVersion ? { supersededVersion, supersededSha256, supersededOrigin } : {}),
		update,
	});
}
