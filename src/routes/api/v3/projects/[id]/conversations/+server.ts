import { z } from "zod";
import { listProjectConversationsEndpoint } from "#lib/api/v3/projectContent.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { ownProjectChats } from "#lib/server/conversationProject.ts";
import { collections } from "#lib/server/database.ts";
import { countListedChats } from "#lib/server/subChats/listed.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

const position = z.object({ at: z.number().int(), id: z.string() });
type Position = z.infer<typeof position>;

/** Latest first; the id settles two of one moment. */
const order = (a: Position, b: Position) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export const GET = apiRoute(listProjectConversationsEndpoint, async ({ locals, params, query }) => {
	const { project, user } = await requireProjectAccess(locals, params.id);
	const after = query.cursor
		? decodeCursor("project-conversations", position, query.cursor)
		: undefined;
	// Sorted here: an older chat has no `lastActivityAt`, and its `updatedAt` stands for it.
	const rows = await collections.conversations
		.find(ownProjectChats(project._id, user))
		.project<
			Pick<Conversation, "_id" | "title" | "titleSource" | "model" | "updatedAt" | "lastActivityAt">
		>({ title: 1, titleSource: 1, model: 1, updatedAt: 1, lastActivityAt: 1 })
		.toArray();
	// As the project's `othersCount`: the user's archived ones are not another's.
	const [total, mine] = await Promise.all([
		countListedChats({ projectId: project._id }),
		countListedChats({
			projectId: project._id,
			userId: await ownerFilterValue(user._id),
		}),
	]);
	const listed = rows
		.map((row) => ({
			at: (row.lastActivityAt ?? row.updatedAt).getTime(),
			id: row._id.toString(),
			row,
		}))
		.filter((entry) => !after || order(entry, after) > 0)
		.sort(order);
	const page = listed.slice(0, query.limit);
	const last = page.at(-1);
	return {
		items: page.map(({ id, at, row }) => ({
			id,
			title: row.title ?? "",
			titleByUser: row.titleSource === "user",
			model: row.model ?? "",
			updatedAt: row.updatedAt,
			lastActivityAt: new Date(at),
		})),
		othersCount: Math.max(0, total - mine),
		nextCursor:
			last && listed.length > page.length
				? encodeCursor("project-conversations", position, { at: last.at, id: last.id })
				: null,
	};
});

export const fallback = apiMethodNotAllowed;
