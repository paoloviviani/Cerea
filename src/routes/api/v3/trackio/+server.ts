import { getTrackioStatusEndpoint } from "#lib/api/v3/artifacts.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { fetchTrackioSpaceStatus } from "#lib/server/trackioSpace.ts";

/** A user's token goes to Hugging Face only where it is Hugging Face's own. */
function hubToken(locals: App.Locals): string | undefined {
	const models = URL.canParse(appConfig.OPENAI_BASE_URL ?? "")
		? new URL(appConfig.OPENAI_BASE_URL).hostname
		: "";
	const hub = models === "huggingface.co" || models.endsWith(".huggingface.co");
	return appConfig.USE_USER_TOKEN && hub ? locals.token : undefined;
}

export const GET = apiRoute(getTrackioStatusEndpoint, async ({ locals, query }) => ({
	status: await fetchTrackioSpaceStatus(query.space, hubToken(locals)),
}));

export const fallback = apiMethodNotAllowed;
