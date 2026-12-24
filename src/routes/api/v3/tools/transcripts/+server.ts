import { createTranscriptEndpoint, type TranscriptItem } from "#lib/api/v3/tools.ts";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { runTool } from "#lib/server/api/v3/tools.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { resultKey } from "#lib/server/tools/runs.ts";
import { runTranscription, transcriptionOptions } from "#lib/server/tools/transcription.ts";

export const POST = apiRoute(createTranscriptEndpoint, async ({ locals, body }) => {
	const user = signedIn(locals);
	const value = await runTool(
		user._id,
		"transcription",
		body,
		!locals.appSignIn,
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
			})
	);
	return value as unknown as TranscriptItem;
});

export const fallback = apiMethodNotAllowed;
