/**
 * Which of the caller's chats started, or last prompted, each coding-agent session
 * (`agentSessionChats`, ADR 0106), for `/api/v2/code/session-chats` and
 * `/api/v3/agents/conversations`. The caller has been checked for coding agents. A link whose chat
 * is gone or archived is left out: the session then stands on its own in the list.
 */
import type { ObjectId } from "mongodb";
import { authCondition } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

/** A link's place in the order of the pages, which is that of the unique index. */
export interface SessionChatPosition {
	deviceId: string;
	sessionId: string;
}

export interface SessionChatLink extends SessionChatPosition {
	conversationId: string;
}

/** The fewest links a page reads at a time, so that left-out ones do not cost two queries each. */
const BATCH = 200;

async function rowsAfter(
	owner: Awaited<ReturnType<typeof ownerFilterValue>>,
	after: SessionChatPosition | undefined,
	limit: number | undefined
) {
	const cursor = collections.agentSessionChats
		.find({
			userId: owner,
			// The first condition bounds the index scan; the second is the position itself.
			...(after
				? {
						deviceId: { $gte: after.deviceId },
						$or: [{ deviceId: { $gt: after.deviceId } }, { sessionId: { $gt: after.sessionId } }],
					}
				: {}),
		})
		.project<{ deviceId: string; sessionId: string; conversationId: ObjectId }>({
			_id: 0,
			deviceId: 1,
			sessionId: 1,
			conversationId: 1,
		});
	return (limit ? cursor.sort({ deviceId: 1, sessionId: 1 }).limit(limit) : cursor).toArray();
}

async function withLiveChat(
	locals: App.Locals,
	rows: Awaited<ReturnType<typeof rowsAfter>>
): Promise<SessionChatLink[]> {
	if (rows.length === 0) return [];
	const chats = await collections.conversations
		.find({
			_id: { $in: rows.map((r) => r.conversationId) },
			archivedAt: null,
			...authCondition(locals),
		})
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	const live = new Set(chats.map((c) => String(c._id)));
	return rows.flatMap((r) =>
		live.has(String(r.conversationId))
			? [
					{
						deviceId: r.deviceId,
						sessionId: r.sessionId,
						conversationId: String(r.conversationId),
					},
				]
			: []
	);
}

/** Every link at once, as the old route answers. */
export async function sessionChatLinks(
	locals: App.Locals,
	userId: ObjectId
): Promise<SessionChatLink[]> {
	const owner = await ownerFilterValue(userId);
	return withLiveChat(locals, await rowsAfter(owner, undefined, undefined));
}

/**
 * Up to `limit` links after a position, and where the next page starts. Links to chats that are
 * left out do not count, so only the last page is short.
 */
export async function sessionChatPage(
	locals: App.Locals,
	userId: ObjectId,
	{ after, limit }: { after?: SessionChatPosition; limit: number }
): Promise<{ links: SessionChatLink[]; next: SessionChatPosition | null }> {
	const links: SessionChatLink[] = [];
	let from = after;
	const owner = await ownerFilterValue(userId);
	const batch = Math.max(limit + 1, BATCH);
	// One link more than asked for says whether another page follows.
	while (links.length <= limit) {
		const rows = await rowsAfter(owner, from, batch);
		links.push(...(await withLiveChat(locals, rows)));
		if (rows.length < batch) break;
		from = rows[rows.length - 1];
	}
	const page = links.slice(0, limit);
	const last = page.at(-1);
	return {
		links: page,
		next:
			links.length > limit && last ? { deviceId: last.deviceId, sessionId: last.sessionId } : null,
	};
}
