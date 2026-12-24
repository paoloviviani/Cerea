import { createTranscriptEndpoint, type TranscriptItem } from "#lib/api/v3/tools.ts";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { runTool } from "#lib/server/api/v3/tools.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { resultKey } from "#lib/server/tools/runs.ts";
import { runTranscription, transcriptionOptions } from "#lib/server/tools/transcription.ts";

export const POST = apiRoute(createTranscriptEndpoint, async ({ event, locals, body }) => {
	const user = signedIn(locals);
	// The page's Clear aborts the request, which ends the run. An app's goes on when its connection
	// is lost and is kept, so that sending it again does not pay twice.
	const signal = isWebSession(locals) ? event.request.signal : undefined;
	const value = await runTool(
		user._id,
		"transcription",
		body,
		isWebSession(locals),
		MAX_AUDIO_ATTACHMENT_BYTES,
		async () => resultKey((await transcriptionOptions(locals.token, body)).options),
		(source, newId) =>
			runTranscription({
				userId: user._id,
				token: locals.token,
				billHeaders: billToHeader(locals.billingOrganization),
				source,
				newId,
				language: body.language,
				model: body.model,
				signal,
			}),
		signal
	);
	return value as unknown as TranscriptItem;
});

export const fallback = apiMethodNotAllowed;
