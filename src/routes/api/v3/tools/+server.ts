import { getToolsEndpoint } from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { toolsStatus } from "#lib/server/tools/status.ts";

export const GET = apiRoute(getToolsEndpoint, async ({ locals }) => {
	signedIn(locals);
	const { extraction, transcription, speech } = await toolsStatus(locals.token);
	const { default: defaultReader, ...reader } = extraction;
	const { default: transcriber, ...transcribe } = transcription;
	const { default: speaker, ...speak } = speech;
	return {
		extraction: { ...reader, defaultReader },
		transcription: { ...transcribe, defaultModel: transcriber },
		speech: { ...speak, defaultModel: speaker },
	};
});

export const fallback = apiMethodNotAllowed;
