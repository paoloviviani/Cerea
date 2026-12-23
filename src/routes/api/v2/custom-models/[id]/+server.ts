import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { customModelView, findCustomModel, ownerFilter } from "#lib/server/customModels.ts";
import { customModelFields } from "#lib/server/customModelApi.ts";
import { deleteCustomModel, updateCustomModel } from "#lib/server/customModelWrites.ts";

/**
 * Every handler looks the row up through the caller's own owner filter, so
 * somebody else's id is indistinguishable from one that does not exist: 404,
 * never 403, which would confirm it is there.
 */
async function owned(locals: App.Locals, id: string | undefined) {
	requireAuth(locals);
	const row = await findCustomModel(ownerFilter(locals), id);
	if (!row) error(404, "Custom model not found.");
	return row;
}

export const GET: RequestHandler = async ({ locals, params }) => {
	return json({ data: customModelView(await owned(locals, params.id)) });
};

const patch = z
	.object({
		name: customModelFields.name,
		baseModelId: customModelFields.baseModelId,
		systemPrompt: customModelFields.systemPrompt,
		// Empty or null clears it.
		description: customModelFields.description,
	})
	.partial();

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const row = await owned(locals, params.id);
	const parsed = patch.safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That custom model is not valid.");
	}
	return json({ data: customModelView(await updateCustomModel(locals, row, parsed.data)) });
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	await deleteCustomModel(locals, await owned(locals, params.id));
	return new Response(null, { status: 204 });
};
