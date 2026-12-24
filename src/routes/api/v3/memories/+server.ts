import { createMemoryEndpoint, listMemoriesEndpoint } from "#lib/api/v3/memorySkills.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import {
	memoriesOf,
	memoryWrite,
	requireMemory,
	toMemory,
	userOf,
} from "#lib/server/api/v3/memorySkills.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { rememberFact } from "#lib/server/memory/service.ts";

export const GET = apiRoute(
	listMemoriesEndpoint,
	async ({ locals, query }) => {
		const memories = await memoriesOf(userOf(locals)._id);
		return pageOfArray("memories", memories, (memory) => memory.id, query);
	},
	{ before: requireMemory }
);

export const POST = apiRoute(
	createMemoryEndpoint,
	async ({ locals, body }) => {
		const userId = userOf(locals)._id;
		// `user` whoever calls: the assistant writes through the service itself.
		const { memory } = await memoryWrite(() =>
			rememberFact({ userId, text: body.text, source: "user" })
		);
		return toMemory(userId, memory);
	},
	{ before: requireMemory }
);

export const fallback = apiMethodNotAllowed;
