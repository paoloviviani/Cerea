/**
 * Tools → Transcription: one recording in, its transcript out.
 *
 * Multipart: `file` (required), `language` (a code such as "it" or "pt-BR"; absent: detected) and
 * `model` (one of the user's own `kind: transcription` models; absent: the deployment default).
 * The work is `transcribeFileForUser` (the helper the chat's `transcribe` tool uses): the gateway is
 * called as the user, so metering, access groups, bill-to and privacy routing apply as for any call.
 *
 * Nothing of the recording is kept. The transcript is cached for its owner (user, content, model,
 * language) so running the same file again is neither slow nor billed twice.
 *
 * Failures answer `{ error, kind }` with the helper's user-facing reason and its status.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { billToHeader } from "$lib/server/billTo";
import { logger } from "$lib/server/logger";
import { transcriptionModelsFor } from "$lib/server/transcription";
import { transcribeFileForUser } from "$lib/server/transcribeFile";

const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const refuse = (status: number, error: string, kind = "unsupported") =>
	json({ error, kind }, { status });

export const POST: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	if (!locals.user) return refuse(401, "Sign in to use Transcription.", "no-credential");

	// Refuse an oversized body from its header before reading any of it.
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_AUDIO_ATTACHMENT_BYTES + 1024 * 1024) {
		return refuse(413, `Recordings are limited to ${MAX_AUDIO_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
	}
	const form = await request.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File) || !file.name) {
		return refuse(400, "Send one recording in the `file` field.");
	}
	if (file.size > MAX_AUDIO_ATTACHMENT_BYTES) {
		return refuse(
			413,
			`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB: recordings are limited to ${MAX_AUDIO_ATTACHMENT_BYTES / 1024 / 1024} MB.`
		);
	}

	const languageField = form?.get("language");
	const language = typeof languageField === "string" ? languageField.trim() : "";
	if (language && !LANGUAGE.test(language)) {
		return refuse(400, `"${language}" is not a language code. Use one like "en", "it" or "pt-BR".`);
	}
	const modelField = form?.get("model");
	const model = typeof modelField === "string" ? modelField.trim() : "";
	if (model) {
		const allowed = locals.token ? await transcriptionModelsFor(locals.token) : [];
		if (!allowed.includes(model)) {
			return refuse(400, `The transcription model "${model}" is not available to you.`, "refused");
		}
	}

	const heard = await transcribeFileForUser({
		token: locals.token,
		bytes: new Uint8Array(await file.arrayBuffer()),
		name: file.name,
		...(language ? { language } : {}),
		...(model ? { model } : {}),
		billHeaders: billToHeader(locals.billingOrganization),
		cacheOwnerId: locals.user._id.toString(),
	});
	if (!heard.ok) {
		logger.info({ kind: heard.kind, status: heard.status }, "tools_transcribe_failed");
		return refuse(heard.status, heard.reason, heard.kind);
	}
	return json({
		text: heard.text,
		model: heard.model,
		cached: heard.cached,
		filename: file.name,
		...(heard.language ? { language: heard.language } : {}),
		...(heard.durationSeconds ? { durationSeconds: heard.durationSeconds } : {}),
	});
};
