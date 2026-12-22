import { appConfig } from "#lib/server/appConfig.ts";

export function getApiToken(locals: App.Locals | undefined) {
	if (appConfig.USE_USER_TOKEN) {
		if (!locals?.token) {
			throw new Error("User token not found");
		}
		return locals.token;
	}
	return appConfig.OPENAI_API_KEY;
}
