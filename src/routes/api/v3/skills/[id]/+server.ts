import {
	deleteSkillEndpoint,
	getSkillEndpoint,
	updateSkillEndpoint,
} from "#lib/api/v3/memorySkills.ts";
import {
	ownSkill,
	readableSkill,
	skillWrite,
	toSkill,
	userOf,
} from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { deleteSkill, updateSkill } from "#lib/server/skills/service.ts";

export const GET = apiRoute(getSkillEndpoint, async ({ locals, params }) => {
	const skill = await readableSkill(userOf(locals), params.id);
	return { ...toSkill(skill), content: skill.content };
});

export const PATCH = apiRoute(updateSkillEndpoint, async ({ locals, params, body }) => {
	const user = userOf(locals);
	const skill = await ownSkill(user, params.id);
	if (body.content === undefined && body.enabled === undefined) return toSkill(skill);
	return toSkill(await skillWrite(locals, () => updateSkill(user._id, skill._id, body)));
});

export const DELETE = apiRoute(deleteSkillEndpoint, async ({ locals, params }) => {
	const user = userOf(locals);
	const skill = await ownSkill(user, params.id);
	if (!(await deleteSkill(user._id, skill._id))) {
		throw new ApiProblem("not_found", "No such skill.");
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
