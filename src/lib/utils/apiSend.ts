/**
 * The web's send over `/api/v3` (docs/dev/public-api-send.md): the message's files up first, then
 * the message, repeated with the same ids until it is answered, so that it is never sent twice.
 */
import { v4 } from "uuid";
import type { z } from "zod";
import type { ApiMessage } from "#lib/api/v3/messages.ts";
import type { sendMessageEndpoint } from "#lib/api/v3/send.ts";
import { MAX_WEB_FILES } from "#lib/api/v3/uploads.ts";
import { m } from "#lib/paraglide/messages.js";
import { attachmentSizeRefusal, attachmentsTotalRefusal } from "#lib/constants/mime.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { removeUploads, uploadAttachment } from "#lib/utils/apiUpload.ts";
import { PARENT_NOT_FOUND_MESSAGE } from "#lib/utils/sendRefusals.ts";

export type SendRequest = z.input<typeof sendMessageEndpoint.body>;
export type SendAnswer = z.output<typeof sendMessageEndpoint.response>;

/** How long to wait before each further attempt of a send that got no answer. */
export const sendRetry = { delaysMs: [500, 1500, 4000] };

const messagesOf = (chat: string) => `/conversations/${encodeURIComponent(chat)}/messages`;

const onlyMessage = async (chat: string, id: string, signal?: AbortSignal) => {
	const { items } = await apiV3<{ items: ApiMessage[] }>(
		`${messagesOf(chat)}?leaf=${encodeURIComponent(id)}&limit=1`,
		{ signal }
	);
	return items[0];
};

/**
 * The files of one message, uploaded. The same limits and sentences as the server's, checked first
 * so that nothing goes up that would be refused. An empty file is left out: a message takes none.
 */
export async function uploadAttachments(files: File[], signal: AbortSignal): Promise<string[]> {
	const kept = files.filter((file) => file.size > 0);
	if (kept.length > MAX_WEB_FILES) {
		const detail = m["chat.page.too_many_files"]({ max: MAX_WEB_FILES });
		throw new ApiV3Error(413, { code: "too_many_uploads", detail }, "");
	}
	const refusal =
		attachmentsTotalRefusal(kept.map((file) => file.size)) ??
		kept.map(attachmentSizeRefusal).find((text) => text !== null);
	if (refusal) throw new ApiV3Error(413, { code: "file_too_large", detail: refusal }, "");
	// The first refusal stops the others, so that it shows at once.
	const stop = new AbortController();
	const cancel = () => stop.abort(signal.reason);
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	const done: string[] = [];
	const batch = v4();
	try {
		return await Promise.all(
			kept.map(async (file) => {
				const id = await uploadAttachment(file, stop.signal, batch);
				if (stop.signal.aborted) removeUploads([id]);
				else done.push(id);
				return id;
			})
		);
	} catch (err) {
		stop.abort();
		removeUploads(done);
		throw err;
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** The files of a stored message, as an edit names them. */
export async function storedFileRefs(
	chat: string,
	messageId: string,
	signal: AbortSignal
): Promise<NonNullable<SendRequest["files"]>> {
	let message: ApiMessage | undefined;
	try {
		message = await onlyMessage(chat, messageId, signal);
	} catch (err) {
		if (!(err instanceof ApiV3Error && err.status === 404)) throw err;
		throw new ApiV3Error(404, { code: "message_not_found" }, PARENT_NOT_FOUND_MESSAGE);
	}
	return (message?.files ?? []).flatMap(({ fileId, versionId }) =>
		fileId && versionId ? [{ fileId, versionId }] : []
	);
}

/** No answer, or one that asks to come back: the send may or may not have arrived. */
function unanswered(err: unknown): boolean {
	if (!(err instanceof ApiV3Error)) return true;
	if (err.code) return err.code === "unavailable";
	return [408, 502, 503, 504].includes(err.status);
}

/** The server said no, so it stored nothing: without that, it may be using what the send named. */
export const sendRefused = (err: unknown): boolean =>
	err instanceof ApiV3Error && !unanswered(err) && (err.code !== undefined || err.status < 500);

/**
 * Sends the message. A send that got no answer is repeated with the same ids while `again` allows;
 * the server takes the repeat for the same send. Resolves once the reply is stored.
 */
export async function postMessage(
	chat: string,
	body: SendRequest,
	{ signal, again = () => true }: { signal: AbortSignal; again?: () => boolean }
): Promise<void> {
	let repeated = false;
	for (let attempt = 0; ; attempt++) {
		try {
			await apiV3<SendAnswer>(messagesOf(chat), { method: "POST", body, signal });
			return;
		} catch (err) {
			if (signal.aborted) throw err;
			// The ids are taken by what the earlier attempt stored.
			if (repeated && err instanceof ApiV3Error && err.code === "id_in_use") return;
			const delay = sendRetry.delaysMs[attempt];
			if (!unanswered(err)) throw err;
			if (delay === undefined || !again()) {
				if (await onlyMessage(chat, body.replyId, signal).catch(() => undefined)) return;
				throw err;
			}
			repeated = true;
			await new Promise((resolve) => setTimeout(resolve, delay));
			signal.throwIfAborted();
		}
	}
}

/** What a user is told about a send that was not taken. */
export function sendRefusalSentence(err: unknown): string {
	if (!(err instanceof ApiV3Error)) {
		return err instanceof Error ? err.message : m["app.errors.default"]();
	}
	if (err.code === "message_not_found") return PARENT_NOT_FOUND_MESSAGE;
	if (!err.code || ["internal", "unauthenticated", "forbidden_origin"].includes(err.code)) {
		return m["chat.errors.status_code"]({ status: err.status, text: err.message });
	}
	return err.message;
}
