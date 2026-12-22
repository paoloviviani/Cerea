import { getModelEndpoint } from "#lib/api/v3/models.ts";
import { apiModels } from "#lib/server/api/v3/models.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(getModelEndpoint, async ({ locals, params }) => {
	const model = (await apiModels(locals)).find((m) => m.id === params.id);
	if (!model) throw new ApiProblem("not_found", "Model not found.");
	return model;
});

export const fallback = apiMethodNotAllowed;
