import { z } from "zod";
import { defineEndpoint } from "./define.ts";

/** The gateway's cap on a recording, plus room for the multipart wrapping. */
export const TRANSCRIPTION_MAX_REQUEST_BYTES = 25 * 1024 * 1024 + 64 * 1024;

export const createTranscriptionEndpoint = defineEndpoint({
	name: "createTranscription",
	method: "POST",
	path: "/api/v3/transcriptions",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary:
		"Dictation: the words of one recording, up to 25 MB. Nothing is stored. Needs the `transcription` feature.",
	bodyType: "multipart",
	maxBodyBytes: TRANSCRIPTION_MAX_REQUEST_BYTES,
	body: z.object({
		file: z
			.file()
			.describe(
				"MP3, M4A, WAV, OGG/Opus, FLAC or WebM audio. Without an audio content type on the part, the file name's extension decides."
			),
	}),
	errors: ["forbidden", "upstream_error", "upstream_timeout", "rate_limited", "unavailable"],
	response: z.object({ text: z.string().describe("Empty when nothing was heard.") }),
});
