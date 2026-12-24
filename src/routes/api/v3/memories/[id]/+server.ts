import { deleteMemoryEndpoint, updateMemoryEndpoint } from "#lib/api/v3/memorySkills.ts";
import {
	memoryId,
	memoryWrite,
	requireMemory,
	toMemory,
	userOf,
} from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { deleteMemory, updateMemory } from "#lib/server/memory/service.ts";

export const PATCH = apiRoute(
	updateMemoryEndpoint,
	async ({ locals, params, body }) => {
		const userId = userOf(locals)._id;
		const updated = await memoryWrite(() => updateMemory(userId, memoryId(params.id), body.text));
		return toMemory(userId, updated);
	},
	{ before: requireMemory }
);

/** Not behind the switch: turning memory off must not strand what is already stored. */
export const DELETE = apiRoute(deleteMemoryEndpoint, async ({ locals, params }) => {
	if (!(await deleteMemory(userOf(locals)._id, memoryId(params.id)))) {
		throw new ApiProblem("not_found", "No such memory.");
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
