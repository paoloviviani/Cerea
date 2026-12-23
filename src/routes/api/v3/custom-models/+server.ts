import { z } from "zod";
import { ObjectId } from "mongodb";
import { createCustomModelEndpoint, listCustomModelsEndpoint } from "#lib/api/v3/customModels.ts";
import { apiCustomModel } from "#lib/server/api/v3/customModels.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { createCustomModel } from "#lib/server/customModelWrites.ts";
import { ownerFilter } from "#lib/server/customModels.ts";
import { collections } from "#lib/server/database.ts";

const position = z.object({ name: z.string(), id: z.string().regex(/^[0-9a-f]{24}$/) });

export const GET = apiRoute(listCustomModelsEndpoint, async ({ locals, query }) => {
	const after = query.cursor && decodeCursor("custom-models", position, query.cursor);
	const rows = await collections.customModels
		.find({
			$and: [
				ownerFilter(locals),
				after
					? {
							$or: [
								{ nameKey: { $gt: after.name } },
								{ nameKey: after.name, _id: { $gt: new ObjectId(after.id) } },
							],
						}
					: {},
			],
		} as never)
		.sort({ nameKey: 1, _id: 1 })
		.limit(query.limit + 1)
		.toArray();
	const items = rows.slice(0, query.limit);
	const last = items.at(-1);
	return {
		items: items.map(apiCustomModel),
		nextCursor:
			last && rows.length > query.limit
				? encodeCursor("custom-models", position, { name: last.nameKey, id: last._id.toString() })
				: null,
	};
});

export const POST = apiRoute(createCustomModelEndpoint, async ({ locals, body }) =>
	apiCustomModel(await createCustomModel(locals, body))
);

export const fallback = apiMethodNotAllowed;
