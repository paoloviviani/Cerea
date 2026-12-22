import { listModelsEndpoint } from "#lib/api/v3/models.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiModels } from "#lib/server/api/v3/models.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(listModelsEndpoint, async ({ locals, query }) =>
	pageOfArray("models", await apiModels(locals), (model) => model.id, query)
);

export const fallback = apiMethodNotAllowed;
