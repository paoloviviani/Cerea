/**
 * Tools → Transcription: one recording in, its transcript out.
 *
 * Multipart: `file` (required), `language` (a code such as "it" or "pt-BR"; absent: detected) and
 * `model` (one of the user's own `kind: transcription` models; absent: the deployment default).
 * The work is `transcribeFileForUser` (the helper the chat's `transcribe` tool uses): the gateway is
 * called as the user, so metering, access groups, bill-to and privacy routing apply as for any call.
 *
 * The recording and its transcript are kept as an entry of the user's Tools history (`runs.ts`),
 * until they delete it, like a chat's attachments. `runId` (instead of `file`) runs an entry's
 * stored recording again: the same model and language answer from the stored transcript, with no
 * second billed call; other options add a result to the entry. A failed new upload keeps nothing.
 *
 * Failures answer `{ error, kind }` with the helper's user-facing reason and its status.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { GONE_ENTRY, storedSource } from "#lib/server/tools/source.ts";
import { runTranscription } from "#lib/server/tools/transcription.ts";
import type { ToolRun } from "#lib/types/ToolRun.ts";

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
	const runField = form?.get("runId");
	const runId = typeof runField === "string" ? runField.trim() : "";
	let run: ToolRun | null = null;
	let bytes: Uint8Array;
	let name: string;
	if (runId) {
		const stored = await storedSource(locals.user._id, runId, "transcription");
		if (!stored) return refuse(404, GONE_ENTRY, "refused");
		({ run, bytes, name } = stored);
	} else {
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
		bytes = new Uint8Array(await file.arrayBuffer());
		name = file.name;
	}

	const languageField = form?.get("language");
	const modelField = form?.get("model");
	const outcome = await runTranscription({
		userId: locals.user._id,
		token: locals.token,
		billHeaders: billToHeader(locals.billingOrganization),
		source: { run, bytes, name },
		language: typeof languageField === "string" ? languageField : "",
		model: typeof modelField === "string" ? modelField : "",
	});
	if (!outcome.ok) return refuse(outcome.status, outcome.error, outcome.kind);
	return json(outcome.value);
};
