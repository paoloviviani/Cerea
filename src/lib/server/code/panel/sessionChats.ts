/**
 * Which of the caller's chats started each coding-agent session (`agentSessionChats.startedIn`,
 * ADR 0106), for `/api/v3/agents/conversations`. A chat that only sent a session a prompt has no
 * link to it. The caller has been checked for coding agents. A link whose chat is gone is left
 * out, and so is an archived chat's unless asked for (`includeArchived`); a session the user kept
 * as its own is listed only when asked for (`includeDetached`).
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** A link's place in the order of the pages, which is that of the unique index. */
export interface SessionChatPosition {
	deviceId: string;
	sessionId: string;
}

export interface SessionChatLink extends SessionChatPosition {
	/** Empty for a `detached` one. */
	conversationId: string;
	archived?: true;
	detached?: true;
}

export interface LinkOptions {
	includeArchived?: boolean;
	includeDetached?: boolean;
}

/** The fewest links a page reads at a time, so that left-out ones do not cost two queries each. */
const BATCH = 200;

async function rowsAfter(
	owner: Awaited<ReturnType<typeof ownerFilterValue>>,
	after: SessionChatPosition | undefined,
	limit: number,
	{ includeDetached }: LinkOptions
) {
	const cursor = collections.agentSessionChats
		.find({
			userId: owner,
			$and: [
				includeDetached
					? { $or: [{ startedIn: { $type: "objectId" as const } }, { detached: true }] }
					: { startedIn: { $type: "objectId" as const } },
				// The first condition bounds the index scan; the second is the position itself.
				...(after
					? [
							{
								deviceId: { $gte: after.deviceId },
								$or: [
									{ deviceId: { $gt: after.deviceId } },
									{ sessionId: { $gt: after.sessionId } },
								],
							},
						]
					: []),
			],
		})
		.project<{ deviceId: string; sessionId: string; startedIn?: ObjectId; detached?: boolean }>({
			_id: 0,
			deviceId: 1,
			sessionId: 1,
			startedIn: 1,
			detached: 1,
		});
	return cursor.sort({ deviceId: 1, sessionId: 1 }).limit(limit).toArray();
}

async function withLiveChat(
	locals: App.Locals,
	rows: Awaited<ReturnType<typeof rowsAfter>>,
	{ includeArchived }: LinkOptions
): Promise<SessionChatLink[]> {
	if (rows.length === 0) return [];
	const chats = await collections.conversations
		.find({
			_id: { $in: rows.flatMap((r) => (r.startedIn ? [r.startedIn] : [])) },
			...(includeArchived ? {} : { archivedAt: null }),
			...ownerCondition(locals),
		})
		.project<{ _id: ObjectId; archivedAt?: Date | null; parentConversationId?: ObjectId }>({
			_id: 1,
			archivedAt: 1,
			parentConversationId: 1,
		})
		.toArray();
	// A sub-chat of an archived chat is put away with it, whatever its own `archivedAt` says.
	const parentIds = chats.flatMap((c) => (c.parentConversationId ? [c.parentConversationId] : []));
	const putAway = parentIds.length
		? await collections.conversations
				.find({ _id: { $in: parentIds }, archivedAt: { $type: "date" }, ...ownerCondition(locals) })
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
		: [];
	const archivedParents = new Set(putAway.map((c) => String(c._id)));
	const live = new Map(
		chats.flatMap((c) => {
			const under = archivedParents.has(String(c.parentConversationId));
			if (under && !includeArchived) return [];
			return [[String(c._id), { archived: under || Boolean(c.archivedAt) }] as const];
		})
	);
	return rows.flatMap((r): SessionChatLink[] => {
		const at = { deviceId: r.deviceId, sessionId: r.sessionId };
		if (r.detached) return [{ ...at, conversationId: "", detached: true }];
		const chat = live.get(String(r.startedIn));
		return chat
			? [
					{
						...at,
						conversationId: String(r.startedIn),
						...(chat.archived ? { archived: true as const } : {}),
					},
				]
			: [];
	});
}

/**
 * Up to `limit` links after a position, and where the next page starts. Links to chats that are
 * left out do not count, so only the last page is short.
 */
export async function sessionChatPage(
	locals: App.Locals,
	userId: ObjectId,
	{ after, limit, ...options }: { after?: SessionChatPosition; limit: number } & LinkOptions
): Promise<{ links: SessionChatLink[]; next: SessionChatPosition | null }> {
	const links: SessionChatLink[] = [];
	let from = after;
	const owner = await ownerFilterValue(userId);
	const batch = Math.max(limit + 1, BATCH);
	// One link more than asked for says whether another page follows.
	while (links.length <= limit) {
		const rows = await rowsAfter(owner, from, batch, options);
		links.push(...(await withLiveChat(locals, rows, options)));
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

/** Forget which chat a deleted session belonged to. */
export async function deleteSessionChats(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<void> {
	await collections.agentSessionChats.deleteMany({
		userId: await ownerFilterValue(userId),
		deviceId,
		sessionId,
	});
}
