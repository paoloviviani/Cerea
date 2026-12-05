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
import { MAX_AUDIO_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { billToHeader } from "$lib/server/billTo";
import { logger } from "$lib/server/logger";
import { resolveTranscriptionModel, transcriptionModelsFor } from "$lib/server/transcription";
import { classifyMedia, transcribeFileForUser } from "$lib/server/transcribeFile";
import {
	addToolRunResult,
	createToolRun,
	getToolRun,
	normalizeOptions,
	readToolRunFile,
	readToolRunResult,
	resultKey,
	toView,
} from "$lib/server/tools/runs";
import type { ToolRun } from "$lib/types/ToolRun";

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
	const runField = form?.get("runId");
	const runId = typeof runField === "string" ? runField.trim() : "";
	let run: ToolRun | null = null;
	let bytes: Uint8Array;
	let name: string;
	if (runId) {
		run = await getToolRun(locals.user._id, runId, "transcription");
		const stored = run ? await readToolRunFile(run) : null;
		if (!run || !stored) {
			return refuse(404, "That entry no longer exists. Choose the file again.", "refused");
		}
		bytes = new Uint8Array(stored);
		name = run.name;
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

	// The model the call would use, so the stored result is looked up (and kept) by it: picking the
	// default and picking it by name are the same result.
	const resolved =
		model || (locals.token ? (await resolveTranscriptionModel(locals.token)).model : null);
	const options = normalizeOptions({ model: resolved ?? "", language });
	if (run && resolved) {
		const stored = await readToolRunResult(run, resultKey(options));
		if (stored) {
			return json({
				...stored.payload,
				cached: true,
				filename: run.name,
				run: toView(run),
			});
		}
	}

	const heard = await transcribeFileForUser({
		token: locals.token,
		bytes,
		name,
		...(language ? { language } : {}),
		...(resolved ? { model: resolved } : {}),
		billHeaders: billToHeader(locals.billingOrganization),
	});
	if (!heard.ok) {
		logger.info({ kind: heard.kind, status: heard.status }, "tools_transcribe_failed");
		return refuse(heard.status, heard.reason, heard.kind);
	}
	const payload = {
		text: heard.text,
		model: heard.model,
		...(heard.language ? { language: heard.language } : {}),
		...(heard.durationSeconds ? { durationSeconds: heard.durationSeconds } : {}),
	};
	let view = null;
	try {
		const kept = run
			? await addToolRunResult(run, { options, producedBy: heard.model, payload })
			: await createToolRun({
					userId: locals.user._id,
					tool: "transcription",
					name,
					mime: (await classifyMedia(bytes, name))?.mime ?? "audio/*",
					bytes,
					options,
					producedBy: heard.model,
					payload,
				});
		view = toView(kept);
	} catch (err) {
		// The user paid for this: they get the transcript even when it could not be kept.
		logger.error({ err }, "tools_transcribe_keep_failed");
	}
	return json({ ...payload, cached: false, filename: name, run: view });
};
