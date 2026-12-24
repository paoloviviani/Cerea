import { importSkillEndpoint } from "#lib/api/v3/memorySkills.ts";
import { skillWrite, toSkill, userOf } from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { createSkillFromZip } from "#lib/server/skills/service.ts";

export const POST = apiRoute(importSkillEndpoint, async ({ locals, body }) => {
	const userId = userOf(locals)._id;
	const zip = new Uint8Array(await body.file.arrayBuffer());
	return toSkill(await skillWrite(locals, () => createSkillFromZip(userId, zip)));
});

export const fallback = apiMethodNotAllowed;
