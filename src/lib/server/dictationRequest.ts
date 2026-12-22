import {
	legacyTranscriptionConfigured,
	transcribeAudio,
	transcriptionBaseUrl,
	TRANSCRIPTION_MAX_BYTES,
	TRANSCRIPTION_CAP_MINUTES,
	warnLegacyTranscription,
} from "#lib/server/transcription.ts";
import { declaredAudio } from "#lib/server/files/audioAttachment.ts";
import { recorderAllowed } from "#lib/server/dictation.ts";
import { error } from "@sveltejs/kit";
import { config } from "#lib/server/config.ts";
import { getApiToken } from "#lib/server/apiToken.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { authCondition } from "#lib/server/auth.ts";
import { findSettings } from "#lib/server/settingsStore.ts";
import { logger } from "#lib/server/logger.ts";

const MAX_AUDIO_SIZE = TRANSCRIPTION_MAX_BYTES; // the gateway's own cap
const TOO_LONG = `This recording is too long to transcribe (up to about ${TRANSCRIPTION_CAP_MINUTES} minutes). Record a shorter one.`;
const TRANSCRIPTION_TIMEOUT = 60000; // 60 seconds

/**
 * Dictation by a transcription model: the composer sends one recording, this
 * sends it on as the signed-in user, through the gateway's
 * `/v1/audio/transcriptions` (metered with their token, their groups, their
 * bill-to). Only when the administrator chose "Transcription model" under
 * Administration -> Voice.
 *
 * The deprecated `TRANSCRIPTION_BASE_URL` + `TRANSCRIPTION_MODEL` pair, when
 * set, still takes precedence and goes direct (one deprecation line is logged).
 */
export interface DictationUpload {
	/** The recording's type as declared. */
	contentType: string;
	/** The request's declared length, 0 when unknown: refuses a long one before it is read. */
	declaredLength: number;
	bytes: () => Promise<ArrayBuffer>;
}

export async function dictate(upload: DictationUpload, locals: App.Locals): Promise<string> {
	if (!recorderAllowed()) {
		throw error(403, "Dictation by a transcription model is not turned on.");
	}
	// Through the gateway it is always the user's own token (metering, groups,
	// bill-to); the deprecated direct endpoint keeps the credential it always had.
	const token = legacyTranscriptionConfigured() ? getApiToken(locals) : locals.token;

	if (!token) {
		throw error(401, "Authentication required");
	}

	const rawContentType = upload.contentType;
	// Normalize content-type: Safari sends "audio/webm; codecs=opus" (with space)
	// but HF API expects "audio/webm;codecs=opus" (no space)
	const contentType = rawContentType.replace(/;\s+/g, ";");
	// Compared on the type alone, with the other names of the same audio folded in.
	const audio = declaredAudio(contentType);

	if (!audio) {
		logger.warn({ contentType }, "Unsupported audio format for transcription");
		throw error(400, `Unsupported audio format: ${contentType}`);
	}

	if (upload.declaredLength > MAX_AUDIO_SIZE) {
		throw error(413, TOO_LONG);
	}

	if (!legacyTranscriptionConfigured()) {
		const audioBuffer = await upload.bytes();
		if (audioBuffer.byteLength > MAX_AUDIO_SIZE) throw error(413, TOO_LONG);
		// Who pays, as for a chat turn: the account chosen in the settings (ADR 0061).
		const account =
			locals.billingOrganization ??
			(locals.user || locals.sessionId
				? (
						await findSettings(authCondition(locals), {
							projection: { billingOrganization: 1 },
						})
					)?.billingOrganization
				: undefined);
		const heard = await transcribeAudio({
			bytes: audioBuffer,
			mime: audio.mime,
			filename: `dictation.${audio.extension}`,
			token,
			billHeaders: billToHeader(account),
		});
		if (!heard.ok) throw error(heard.status === 401 ? 401 : heard.status, heard.reason);
		return heard.text;
	}

	warnLegacyTranscription();
	const transcriptionModel = config.get("TRANSCRIPTION_MODEL");
	const baseUrl = transcriptionBaseUrl() as string;

	try {
		const audioBuffer = await upload.bytes();

		if (audioBuffer.byteLength > MAX_AUDIO_SIZE) {
			throw error(413, TOO_LONG);
		}

		const apiUrl = `${baseUrl}/${transcriptionModel}`;

		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), TRANSCRIPTION_TIMEOUT);

		const response = await fetch(apiUrl, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": contentType,
				// Which group pays, when the person chose one (ADR 0061).
				...billToHeader(locals?.billingOrganization),
			},
			body: audioBuffer,
			signal: controller.signal,
		}).finally(() => clearTimeout(timeoutId));

		if (!response.ok) {
			const errorText = await response.text();
			logger.error(
				{ status: response.status, error: errorText, model: transcriptionModel },
				"Whisper API error"
			);
			throw error(response.status, `Transcription failed: ${errorText}`);
		}

		const result = await response.json();

		// Whisper API returns { text: "transcribed text" }
		// Filter out responses that only contain dots (e.g. "..." returned for silence/unclear audio)
		const text = (result.text || "").trim();
		const isOnlyDots = /^\.+$/.test(text);
		return isOnlyDots ? "" : text;
	} catch (err) {
		if (err instanceof Error && err.name === "AbortError") {
			logger.error({ model: transcriptionModel }, "Transcription timeout");
			throw error(504, "Transcription took too long. Please try a shorter recording.");
		}

		// Re-throw SvelteKit errors
		if (err && typeof err === "object" && "status" in err) {
			throw err;
		}

		logger.error(err, "Transcription error");
		throw error(500, "Failed to transcribe audio");
	}
}
