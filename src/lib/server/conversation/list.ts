/**
 * The caller's conversation list and its search, behind `GET /api/v2/conversations` and
 * `GET /api/v3/conversations`.
 *
 * `q` narrows the list: the caller's own conversations only, project chats included. Case and
 * accents are ignored. Two kinds of hit, one list. Titles match as you type
 * (`titleSearchPattern`, which escapes the input and caps its length), newest first. With
 * `content` (the words are complete) and at least one whole word (two letters or digits), and a
 * signed-in caller (a visitor has no `userId`, which the index leads with), the message text is
 * searched too, with the text index (`conversationTextIndex.ts`; `"a phrase"` and `-word` as
 * MongoDB reads them, every plain word required). Those follow the title hits, by relevance and
 * then recency, and never repeat one. A page is a slice of that concatenation.
 */
import type { Filter, ObjectId } from "mongodb";
import { keysOfUser } from "#lib/server/identity/personKey.ts";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { countListedChats, NOT_SUB_CHAT } from "#lib/server/subChats/listed.ts";
import { titleSearchPattern } from "#lib/server/titleSearch.ts";
import {
	hasWholeWord,
	textSearchString,
	SNIPPET_MESSAGES,
	SNIPPET_MESSAGE_CHARS,
} from "#lib/server/contentSearch.ts";

export type ConversationRow = Pick<
	Conversation,
	| "_id"
	| "title"
	| "titleSource"
	| "createdAt"
	| "updatedAt"
	| "lastActivityAt"
	| "model"
	| "projectId"
	| "scheduledUnread"
	| "archivedAt"
> & { messages?: { id: string; from: string; content?: string }[] };

const LIST_FIELDS = {
	title: 1,
	titleSource: 1,
	createdAt: 1,
	updatedAt: 1,
	lastActivityAt: 1,
	model: 1,
	projectId: 1,
	scheduledUnread: 1,
	archivedAt: 1,
} as const;

type Ranked = {
	_id: ConversationRow["_id"];
	score: number;
	lastActivityAt?: Date;
	updatedAt?: Date;
};

/** The order of the `$sort` below, for hits ranked by separate queries. */
const byRank = (a: Ranked, b: Ranked) =>
	b.score - a.score ||
	(b.lastActivityAt?.getTime() ?? 0) - (a.lastActivityAt?.getTime() ?? 0) ||
	(b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0) ||
	String(b._id).localeCompare(String(a._id));

/** MongoDB's "no text index" (still building, or never built): content search is skipped. */
const isMissingTextIndex = (err: unknown) =>
	typeof err === "object" && err !== null && (err as { code?: number }).code === 27;

/**
 * Where a listing without `q` stopped: the sort values of the last row, and, for the newest-first
 * list, the ids already sent that share them (the sort has no unique last field, and adding one
 * would leave its index).
 */
export type ListAfter =
	| { archivedAt: Date; id: ObjectId }
	| { lastActivityAt: Date | null; updatedAt: Date | null; seen: ObjectId[] };

function afterFilter(after: ListAfter): Filter<Conversation> {
	if ("archivedAt" in after) {
		return {
			$or: [
				{ archivedAt: { $lt: after.archivedAt } },
				{ archivedAt: after.archivedAt, _id: { $lt: after.id } },
			],
		};
	}
	const { lastActivityAt, updatedAt, seen } = after;
	// A row without `lastActivityAt` sorts after every row that has it.
	const older: Filter<Conversation>[] = lastActivityAt
		? [{ lastActivityAt: { $lt: lastActivityAt } }, { lastActivityAt: null as never }]
		: [];
	// The same for `updatedAt`, among rows of one `lastActivityAt`.
	const olderUpdate: Filter<Conversation>[] = updatedAt
		? [
				{ lastActivityAt: lastActivityAt as never, updatedAt: { $lt: updatedAt } },
				{ lastActivityAt: lastActivityAt as never, updatedAt: null as never },
			]
		: [];
	return {
		$or: [
			...older,
			...olderUpdate,
			{
				lastActivityAt: lastActivityAt as never,
				updatedAt: updatedAt as never,
				_id: { $nin: seen },
			},
		],
	};
}

export async function listConversations(
	locals: App.Locals,
	options: {
		q: string;
		archived: boolean;
		content: boolean;
		skip: number;
		limit: number;
		projectId?: ObjectId;
		/** Only without `q`. */
		after?: ListAfter;
	}
): Promise<{ rows: ConversationRow[]; hasMore: boolean }> {
	const { q, archived, skip: start, limit: pageSize, projectId, after } = options;
	const pattern = titleSearchPattern(q);
	// Archived chats only (newest archived first), or none of them.
	const owned = {
		...ownerCondition(locals),
		archivedAt: archived ? { $type: "date" as const } : null,
		...(projectId ? { projectId } : {}),
	};
	const auth = { ...owned, ...NOT_SUB_CHAT };
	const titleFilter: Filter<Conversation> = pattern
		? { ...auth, title: { $regex: pattern } }
		: after
			? { $and: [auth, afterFilter(after)] }
			: auth;
	const withContent = !!pattern && !!locals.user && options.content && hasWholeWord(q);

	const want = pageSize + 1;

	let titleTotal: number | null = null;
	let titleRows: ConversationRow[] = [];
	if (withContent) {
		titleTotal = await countListedChats({ ...owned, title: { $regex: pattern as string } });
	}
	if (titleTotal === null || start < titleTotal) {
		titleRows = await collections.conversations
			.find(titleFilter)
			.project<ConversationRow>(LIST_FIELDS)
			.sort(archived ? { archivedAt: -1, _id: -1 } : { lastActivityAt: -1, updatedAt: -1 })
			.skip(start)
			.limit(want)
			.toArray();
	}

	let contentRows: ConversationRow[] = [];
	if (withContent && locals.user && titleRows.length < want) {
		try {
			// Two steps, so the relevance sort only ever holds ids and scores: the
			// ranked page of ids first, then just those conversations, with their
			// messages cut to what a snippet may read.
			// A text index with `userId` first needs an equality on it, so a user whose rows sit
			// under two keys (ADR 0161) is searched once per key and the hits are ranked together.
			const keys = keysOfUser(locals.user);
			const skip = Math.max(0, start - (titleTotal ?? 0));
			const limit = want - titleRows.length;
			// One key: the database pages. Several: each returns its best `skip + limit`, and
			// the page is cut from the hits ranked together.
			const single = keys.length === 1;
			const perKey = await Promise.all(
				keys.map((userId) =>
					collections.conversations
						.aggregate<Ranked>([
							{
								$match: {
									userId,
									archivedAt: auth.archivedAt,
									...NOT_SUB_CHAT,
									...(projectId ? { projectId } : {}),
									$text: { $search: textSearchString(q) },
									title: { $not: { $regex: pattern as string } },
								},
							},
							{
								$project: {
									lastActivityAt: 1,
									updatedAt: 1,
									archivedAt: 1,
									score: { $meta: "textScore" },
								},
							},
							{ $sort: { score: -1, lastActivityAt: -1, updatedAt: -1, _id: -1 } },
							...(single
								? [{ $skip: skip }, { $limit: limit }, { $project: { _id: 1 } }]
								: [{ $limit: skip + limit }]),
						])
						.toArray()
				)
			);
			const ranked = single
				? perKey[0]
				: perKey
						.flat()
						.sort(byRank)
						.slice(skip, skip + limit);
			const ids = ranked.map((r) => r._id);
			if (ids.length) {
				const docs = await collections.conversations
					.aggregate<ConversationRow>([
						{ $match: { _id: { $in: ids }, ...ownerCondition(locals) } },
						{
							$project: {
								...LIST_FIELDS,
								messages: {
									$map: {
										input: { $slice: ["$messages", SNIPPET_MESSAGES] },
										as: "m",
										in: {
											id: "$$m.id",
											from: "$$m.from",
											content: {
												$substrCP: [{ $ifNull: ["$$m.content", ""] }, 0, SNIPPET_MESSAGE_CHARS],
											},
										},
									},
								},
							},
						},
					])
					.toArray();
				const byId = new Map(docs.map((d) => [String(d._id), d]));
				contentRows = ids.flatMap((id) => byId.get(String(id)) ?? []);
			}
		} catch (err) {
			if (!isMissingTextIndex(err)) throw err;
		}
	}

	const rows = [...titleRows, ...contentRows];
	const hasMore = rows.length > pageSize;
	return { rows: hasMore ? rows.slice(0, pageSize) : rows, hasMore };
}
