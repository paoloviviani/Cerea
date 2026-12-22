/**
 * A person's custom models: a base model plus a system prompt, private to
 * them (see `CustomModel`). Owner-only with no sharing and no administrator
 * path, keyed like `settings` so anonymous sessions have them too.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { customModelView, listCustomModels, ownerFilter } from "#lib/server/customModels.ts";
import { customModelFields } from "#lib/server/customModelApi.ts";
import { createCustomModel } from "#lib/server/customModelWrites.ts";

export const GET: RequestHandler = async ({ locals }) => {
	requireAuth(locals);
	const rows = await listCustomModels(ownerFilter(locals));
	return json({ data: { models: rows.map(customModelView) } });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	const parsed = z.object(customModelFields).safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That custom model is not valid.");
	}
	const row = await createCustomModel(locals, parsed.data);
	return json({ data: customModelView(row) }, { status: 201 });
};
