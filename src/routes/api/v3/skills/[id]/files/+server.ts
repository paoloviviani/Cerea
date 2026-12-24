import { deleteSkillFileEndpoint, getSkillFileEndpoint } from "#lib/api/v3/memorySkills.ts";
import {
	ownSkill,
	readableSkill,
	skillFile,
	skillWrite,
	toSkill,
	userOf,
} from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { removeSkillFile } from "#lib/server/skills/service.ts";

export const GET = apiRoute(getSkillFileEndpoint, async ({ locals, params, query }) => {
	const file = skillFile(await readableSkill(userOf(locals), params.id), query.path);
	return { path: file.path, content: file.content, encoding: file.encoding ?? ("utf-8" as const) };
});

export const DELETE = apiRoute(deleteSkillFileEndpoint, async ({ locals, params, query }) => {
	const user = userOf(locals);
	const skill = await ownSkill(user, params.id);
	skillFile(skill, query.path);
	return toSkill(await skillWrite(locals, () => removeSkillFile(user._id, skill._id, query.path)));
});

export const fallback = apiMethodNotAllowed;
