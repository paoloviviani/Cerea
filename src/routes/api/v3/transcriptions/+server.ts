import { createTranscriptionEndpoint } from "#lib/api/v3/transcriptions.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { dictate } from "#lib/server/dictationRequest.ts";
import { declaredAudio } from "#lib/server/files/audioAttachment.ts";

const BY_EXTENSION: Record<string, string> = {
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	mp4: "audio/mp4",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	webm: "audio/webm",
	weba: "audio/webm",
};

/** The part's type, or the one its name stands for: generated clients often send none. */
function typeOf(file: File): string {
	if (declaredAudio(file.type) || (file.type && file.type !== "application/octet-stream")) {
		return file.type;
	}
	return BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? file.type;
}

export const POST = apiRoute(createTranscriptionEndpoint, async ({ locals, body }) => ({
	text: await dictate(
		{
			contentType: typeOf(body.file),
			declaredLength: body.file.size,
			bytes: () => body.file.arrayBuffer(),
		},
		locals
	),
}));

export const fallback = apiMethodNotAllowed;
