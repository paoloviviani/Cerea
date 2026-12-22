import type { RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAdmin } from "#lib/server/api/utils/requireAuth.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export const GET: RequestHandler = async ({ locals }) => {
	requireAdmin(locals);
	const { models } = await import("#lib/server/models.ts");
	return superjsonResponse({
		OPENAI_BASE_URL: appConfig.OPENAI_BASE_URL,
		OPENAI_API_KEY_SET: Boolean(appConfig.OPENAI_API_KEY),
		MODELS_COUNT: models.length,
		NODE_VERSION: process.versions.node,
	});
};
