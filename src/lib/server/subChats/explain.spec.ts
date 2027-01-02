/**
 * What leaving sub-chats out costs (`docs/dev/sub-chats.md`): the reads an index answers alone still
 * fetch no document, and with no sub-chats no other list reads more than it did without the rule.
 */
import { ObjectId, type Filter } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "#lib/types/Conversation.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/knowledge/service.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/service.ts")>()),
	searchBase: async () => ({ data: [] }),
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { conversationOf, eventReader } = await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { eventStream } = await import("#lib/server/api/v3/events.ts");
const { searchPastChats, asOwner } = await import("#lib/server/projects.ts");
const { listConversations } = await import("#lib/server/conversation/list.ts");
const { countListedChats, NOT_SUB_CHAT } = await import("./listed.ts");

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
});

const COVERING =
	"userId_1_sessionId_1_archivedAt_1_title_1_projectId_1__id_1_parentConversationId_1";
const indexes = async () => (await collections.conversations.indexes()).map((i) => i.name);

/** The indexes are built in the background at startup. */
async function built() {
	await vi.waitFor(
		async () => {
			const names = await indexes();
			expect(names).toContain(COVERING);
			expect(names).toContain("parentConversationId_1_createdAt_-1");
			expect(names).toContain("projectId_1_updatedAt_-1_userId_1__id_1_parentConversationId_1");
		},
		{ timeout: 20_000 }
	);
}

async function seeded() {
	await built();
	const user = await createTestUser();
	const projectId = new ObjectId();
	for (let i = 0; i < 12; i++) {
		await conversationOf(user, {
			title: `Zebra ${i}`,
			...(i % 2 ? { projectId } : {}),
			...(i % 3 === 0 ? { archivedAt: new Date() } : {}),
		});
	}
	return { user, projectId };
}

const examined = async (cursor: { explain: (verbosity: "executionStats") => Promise<unknown> }) =>
	(
		(await cursor.explain("executionStats")) as {
			executionStats: { totalDocsExamined: number; nReturned: number };
		}
	).executionStats;

describe("reads answered by an index alone", () => {
	it("the event stream's conversation list", async () => {
		const { user } = await seeded();
		const find = vi.spyOn(collections.conversations, "find");
		const stop = new AbortController();
		const request = new Request("http://localhost/api/v3/events", { signal: stop.signal });
		const stream = eventReader(eventStream(request, user.locals, { minGapMs: 20 }));
		await stream.next();
		const [filter, options] = find.mock.calls[0] as unknown as [object, object];
		find.mockRestore();
		stop.abort();
		expect(await examined(collections.conversations.find(filter, options))).toMatchObject({
			nReturned: 12,
			totalDocsExamined: 0,
		});
	});

	it("the ids of a user's past chats in a project", async () => {
		const { user, projectId } = await seeded();
		const find = vi.spyOn(collections.conversations, "find");
		await searchPastChats({
			project: { _id: projectId, memoryBaseId: String(new ObjectId()) } as never,
			caller: await asOwner(user.user._id),
			token: "t",
			query: "zebra",
			limit: 5,
		});
		const [filter, options] = find.mock.calls[0] as unknown as [object, object];
		find.mockRestore();
		expect(options).toMatchObject({ projection: { parentConversationId: 1 } });
		expect(await examined(collections.conversations.find(filter, options))).toMatchObject({
			nReturned: 6,
			totalDocsExamined: 0,
		});
	});
});

describe("with no sub-chats", () => {
	const without = <T extends object>(filter: T) => {
		const rest = { ...filter } as Record<string, unknown>;
		delete rest.parentConversationId;
		return rest as T;
	};

	it.each([
		["the list", { q: "", archived: false }],
		["the title search", { q: "zebra", archived: false }],
		["the archived list", { q: "", archived: true }],
	])("%s reads as many documents as before", async (_name, query) => {
		const { user } = await seeded();
		const find = vi.spyOn(collections.conversations, "find");
		await listConversations(user.locals, { ...query, content: false, skip: 2, limit: 3 });
		const filter = find.mock.calls[0][0] as Filter<Conversation>;
		find.mockRestore();
		expect(filter).toHaveProperty("parentConversationId");
		const read = (f: Filter<Conversation>) =>
			examined(
				collections.conversations
					.find(f)
					.sort(
						query.archived ? { archivedAt: -1, _id: -1 } : { lastActivityAt: -1, updatedAt: -1 }
					)
					.skip(2)
					.limit(4)
			);
		const [now, before] = [await read(filter), await read(without(filter))];
		expect(now.nReturned).toBe(before.nReturned);
		// The archived list skips inside its index: the rule makes it fetch the rows it skips.
		expect(now.totalDocsExamined).toBeLessThanOrEqual(
			before.totalDocsExamined + (query.archived ? 2 : 0)
		);
	});

	it("counting reads no document for the sub-chats", async () => {
		const { user, projectId } = await seeded();
		for (const filter of [
			{ userId: user.user._id },
			{ projectId },
			{ projectId, userId: user.user._id },
			{ userId: user.user._id, archivedAt: null },
		]) {
			expect(
				await examined(
					collections.conversations.find({
						$and: [filter, { parentConversationId: { $exists: true } }],
					})
				)
			).toMatchObject({ nReturned: 0, totalDocsExamined: 0 });
			expect(await countListedChats(filter)).toBe(
				await collections.conversations.countDocuments({ ...filter, ...NOT_SUB_CHAT })
			);
		}
	});
});
