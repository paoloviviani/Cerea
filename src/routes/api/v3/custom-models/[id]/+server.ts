import {
	deleteCustomModelEndpoint,
	getCustomModelEndpoint,
	updateCustomModelEndpoint,
} from "#lib/api/v3/customModels.ts";
import { apiCustomModel, ownCustomModel } from "#lib/server/api/v3/customModels.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { deleteCustomModel, updateCustomModel } from "#lib/server/customModelWrites.ts";

export const GET = apiRoute(getCustomModelEndpoint, async ({ locals, params }) =>
	apiCustomModel(await ownCustomModel(locals, params.id))
);

export const PATCH = apiRoute(updateCustomModelEndpoint, async ({ locals, params, body }) => {
	const row = await ownCustomModel(locals, params.id);
	return apiCustomModel(await updateCustomModel(locals, row, body));
});

export const DELETE = apiRoute(deleteCustomModelEndpoint, async ({ locals, params }) => {
	await deleteCustomModel(locals, await ownCustomModel(locals, params.id));
	return undefined;
});

export const fallback = apiMethodNotAllowed;
