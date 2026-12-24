import { getToolsEndpoint } from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { toolsStatus } from "#lib/server/tools/status.ts";

export const GET = apiRoute(getToolsEndpoint, async ({ locals }) => {
	signedIn(locals);
	const { extraction, transcription, speech } = await toolsStatus(locals.token);
	const { default: defaultDocumentReaderId, readers: documentReaders, ...reader } = extraction;
	const { default: transcriber, models: transcribers, ...transcribe } = transcription;
	const { default: speaker, models: speakers, maxCharacters: maxChars, ...speak } = speech;
	return {
		extraction: { ...reader, documentReaders, defaultDocumentReaderId },
		transcription: { ...transcribe, modelIds: transcribers, defaultModelId: transcriber },
		speech: { ...speak, modelIds: speakers, defaultModelId: speaker, maxChars },
	};
});

export const fallback = apiMethodNotAllowed;
