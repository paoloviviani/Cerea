/**
 * Transcribing a file on someone's behalf: the one helper the chat's `transcribe` tool and a later
 * standalone Transcription page share. UI-independent: bytes in, a result out, never thrown.
 *
 * What it does, in order: sniff what the bytes are (never the name or a declared type), refuse what
 * the gateway route cannot take or what is over the cap, hash the bytes, answer from the cache when
 * the caller gave a conversation to keep transcripts in, else call `transcribeAudio` (the gateway's
 * `POST /v1/audio/transcriptions` with the user's token, so metering, access groups, bill-to and
 * privacy routing apply as for any call) and keep the result.
 *
 * Accepted: the audio types of an attachment (MP3, M4A, WAV, OGG/Opus, FLAC, WebM audio) and video
 * containers (MP4, MOV, M4V, 3GP, WebM, MKV), sent as they are; the speech-to-text server reads the
 * audio stream, nothing is transcoded here. Cap: 25 MB, the gateway's own (`MAX_AUDIO_ATTACHMENT_BYTES`).
 */
import { createHash } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { audioMime, transcriptionFilename } from "$lib/server/files/audioAttachment";
import {
	getCachedTranscript,
	getOwnerTranscript,
	putCachedTranscript,
	putOwnerTranscript,
} from "$lib/server/files/transcriptCache";
import { logger } from "$lib/server/logger";
import { resolveTranscriptionModel, transcribeAudio } from "$lib/server/transcription";
import type { ExtractionFailureKind } from "$lib/types/Message";

/** Video containers whose audio track the transcription server reads, by what the bytes sniff as. */
const VIDEO_CONTAINERS = new Set([
	"video/mp4",
	"video/webm",
	"video/quicktime",
	"video/x-m4v",
	"video/3gpp",
	"video/3gpp2",
	"video/x-matroska",
]);

export const SUPPORTED_MEDIA_TEXT =
	"MP3, M4A, WAV, OGG/Opus, FLAC and WebM audio, and MP4, MOV, M4V, 3GP, WebM and MKV video";

export interface TranscribeFileInput {
	/** The user's gateway token: the call is made, metered and routed as them. */
	token: string | undefined;
	bytes: Uint8Array | ArrayBuffer;
	/** The file's name, used for the extension the server decodes by and in messages. */
	name: string;
	/** A language code ("en", "pt-BR") when the speech is known; else the model detects it. */
	language?: string;
	/** A model already resolved (the tool resolved it to decide it is offered); else resolved from the token. */
	model?: string | null;
	/** Bill-to / turn tag headers to send with the call. */
	billHeaders?: Record<string, string>;
	/** Keep and reuse the transcript in this conversation (its blob store lifetime). Absent: no cache. */
	cacheConversationId?: string;
	/**
	 * Keep and reuse the transcript for this user (the standalone Transcription tool, which has no
	 * conversation): keyed by user, content, model and language. Ignored when a conversation is given.
	 */
	cacheOwnerId?: string;
	/** A cap below the gateway's. */
	maxBytes?: number;
}

export type FileTranscription =
	| {
			ok: true;
			text: string;
			language?: string;
			durationSeconds?: number;
			model: string;
			/** Hex sha-256 of the bytes: the cache key, and what a caller may store beside the transcript. */
			sha256: string;
			/** True when the transcript came from the cache: nothing was sent or billed. */
			cached: boolean;
	  }
	| { ok: false; kind: ExtractionFailureKind; reason: string; status: number };

function fail(
	kind: ExtractionFailureKind,
	status: number,
	reason: string
): Extract<FileTranscription, { ok: false }> {
	return { ok: false, kind, status, reason };
}

/** What the bytes are as far as transcription goes: the type to send and the file name to send it as. */
export async function classifyMedia(
	bytes: Uint8Array,
	name: string
): Promise<{ mime: string; filename: string; video: boolean } | null> {
	const sniffed = await fileTypeFromBuffer(bytes);
	const audio = audioMime(sniffed?.mime, bytes);
	if (audio) return { mime: audio, filename: transcriptionFilename(name, audio), video: false };
	const type = sniffed?.mime?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!VIDEO_CONTAINERS.has(type)) return null;
	// The server decodes by extension: the one the bytes proved, not the user's.
	const base = name.replace(/^.*[\\/]/, "").replace(/\.[^./\\]*$/, "") || "video";
	return { mime: type, filename: `${base}.${sniffed?.ext ?? "mp4"}`, video: true };
}

/**
 * One transcript for one file, as the user. Every failure comes back as `{ ok: false }` with a
 * sentence meant for the user (and the model): a missing credential, no model, an unsupported
 * type, too large, the gateway or provider failing, silence.
 */
export async function transcribeFileForUser(
	input: TranscribeFileInput
): Promise<FileTranscription> {
	const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
	const cap = Math.min(input.maxBytes ?? MAX_AUDIO_ATTACHMENT_BYTES, MAX_AUDIO_ATTACHMENT_BYTES);
	if (!input.token) {
		return fail(
			"no-credential",
			401,
			"The recording cannot be transcribed because your sign-in is incomplete. Sign out and back in."
		);
	}
	if (bytes.byteLength > cap) {
		const mb = Math.floor(cap / 1024 / 1024);
		return fail(
			"unsupported",
			413,
			`"${input.name}" is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB: recordings are limited to ${mb} MB (about ${mb} minutes of audio).`
		);
	}
	const media = await classifyMedia(bytes, input.name);
	if (!media) {
		return fail(
			"unsupported",
			415,
			`"${input.name}" is not a recording the transcription model takes. Supported: ${SUPPORTED_MEDIA_TEXT}.`
		);
	}

	const model = input.model ?? (await resolveTranscriptionModel(input.token)).model;
	if (!model) {
		return fail(
			"no-reader",
			503,
			"No transcription model is set up, so recordings cannot be transcribed. An administrator can pick one on the Voice & audio screen."
		);
	}
	const language = input.language?.trim().slice(0, 16) || undefined;
	const digest = createHash("sha256").update(bytes).digest("hex");
	const conv = input.cacheConversationId;
	const owner = conv ? undefined : input.cacheOwnerId;

	if (conv || owner) {
		const hit = await (
			conv
				? getCachedTranscript(conv, digest, model, language)
				: getOwnerTranscript(owner as string, digest, model, language)
		).catch(() => null);
		if (hit) return { ok: true, ...hit, sha256: digest, cached: true };
	}

	const heard = await transcribeAudio({
		bytes,
		mime: media.mime,
		filename: media.filename,
		token: input.token,
		model,
		billHeaders: input.billHeaders,
		language,
		maxBytes: cap,
	});
	if (!heard.ok) return heard;
	if (!heard.text) {
		return fail("empty", 422, "The transcription model found no speech in this recording.");
	}
	const value = {
		text: heard.text,
		model: heard.model,
		...(heard.language ? { language: heard.language } : {}),
		...(heard.durationSeconds ? { durationSeconds: heard.durationSeconds } : {}),
	};
	if (conv || owner) {
		await (
			conv
				? putCachedTranscript(conv, digest, model, language, value)
				: putOwnerTranscript(owner as string, digest, model, language, value)
		).catch((err) => logger.warn({ err }, "transcript_cache_write_failed"));
	}
	return { ok: true, ...value, sha256: digest, cached: false };
}
