import { isHttpError } from "@sveltejs/kit";
import { createTranscriptionEndpoint } from "#lib/api/v3/transcriptions.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { dictate } from "#lib/server/dictationRequest.ts";
import { recorderAllowed } from "#lib/server/dictation.ts";
import { createSlidingWindowLimit } from "#lib/server/slidingWindowLimit.ts";
import { legacyTranscriptionConfigured } from "#lib/server/transcription.ts";

/** Far above speaking into a microphone; it stops a loop from running up the bill. */
const limit = createSlidingWindowLimit([
	{ max: 20, windowMs: 60_000 },
	{ max: 200, windowMs: 60 * 60_000 },
]);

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

/**
 * The part's type, or the one its name stands for: generated clients often send none, and a part
 * with no `Content-Type` is reported as `text/plain`.
 */
function typeOf(file: File): string {
	const type = file.type.split(";")[0].trim();
	const unsaid = !type || type === "application/octet-stream" || type === "text/plain";
	if (!unsaid) return file.type;
	return BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? file.type;
}

/**
 * A 401 here is the gateway refusing, not the caller's sign-in: an app told `unauthenticated`
 * would throw away a token that works.
 */
async function upstream<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (thrown) {
		if (isHttpError(thrown) && thrown.status === 401) {
			throw new ApiProblem("upstream_error", thrown.body.message);
		}
		throw thrown;
	}
}

export const POST = apiRoute(
	createTranscriptionEndpoint,
	async ({ locals, body }) => ({
		text: await upstream(
			dictate(
				{
					contentType: typeOf(body.file),
					declaredLength: body.file.size,
					bytes: () => body.file.arrayBuffer(),
				},
				locals
			)
		),
	}),
	{
		before: ({ locals }) => {
			if (!recorderAllowed()) {
				throw new ApiProblem("forbidden", "Dictation by a transcription model is not turned on.");
			}
			if (!legacyTranscriptionConfigured() && !locals.token) {
				throw new ApiProblem(
					"unavailable",
					"Dictation needs access to the server's models, which this sign-in does not have. Sign in again on the web."
				);
			}
			if (!limit.allowed(String(locals.user?._id ?? locals.sessionId))) {
				throw new ApiProblem("rate_limited", "Too many recordings. Wait a little and try again.");
			}
		},
	}
);

export const fallback = apiMethodNotAllowed;
