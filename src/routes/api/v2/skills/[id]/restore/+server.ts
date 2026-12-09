/**
 * Restore a built-in deployment skill to the definition that ships with this
 * version. An administrator's act (`requireAdmin` — the gateway's answer,
 * never a client flag) because the skill changes for everybody. Keeps the
 * skill's on/off setting.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { requireAdmin } from "$lib/server/admin";
import { restoreBuiltinSkill, skillView, SkillValidationError } from "$lib/server/skills/service";

export const POST: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) error(401, "Login required");
	if (!params.id || !ObjectId.isValid(params.id)) error(404, "No such skill.");
	const id = new ObjectId(params.id);
	const existing = await collections.skills.findOne({ _id: id }, { projection: { scope: 1 } });
	if (!existing || existing.scope !== "deployment") error(404, "No such skill.");
	await requireAdmin(locals);
	try {
		return json({ data: skillView(await restoreBuiltinSkill(id)) });
	} catch (err) {
		if (err instanceof SkillValidationError) {
			error(err.message === "skill not found" ? 404 : 400, err.message);
		}
		throw err;
	}
};
