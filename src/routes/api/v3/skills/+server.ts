import { createSkillEndpoint, listSkillsEndpoint } from "#lib/api/v3/memorySkills.ts";
import { pageByKey } from "#lib/server/api/v3/arrayPage.ts";
import { skillWrite, toSkill, userOf } from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { createSkill, listDeploymentSkills, listUserSkills } from "#lib/server/skills/service.ts";

export const GET = apiRoute(listSkillsEndpoint, async ({ locals, query }) => {
	const own = await listUserSkills(userOf(locals)._id);
	const skills = [...own, ...(await listDeploymentSkills())].map(toSkill);
	// The user's own, then the deployment's, each by name.
	return pageByKey(
		"skills",
		skills,
		(skill) => ({ key: `${skill.scope === "user" ? 0 : 1}:${skill.name}`, id: skill.id }),
		query
	);
});

/** The user's own only: deployment skills are administration, which is not in this API. */
export const POST = apiRoute(createSkillEndpoint, async ({ locals, body }) => {
	const userId = userOf(locals)._id;
	return toSkill(await skillWrite(locals, () => createSkill(userId, body.content)));
});

export const fallback = apiMethodNotAllowed;
