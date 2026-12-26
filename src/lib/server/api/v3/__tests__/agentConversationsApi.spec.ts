/**
 * `GET /api/v3/agents/conversations`: who gets through, which links it gives, and that its pages
 * lose and repeat nothing. Chats and links are keyed by the person key (ADR 0161), as stored.
 */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ on: true, access: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.on,
	codeAgentsAllowedFor: async () => flags.access,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const ownerLookups = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/identity/personKey.ts", async (original) => {
	const real = await original<typeof import("#lib/server/identity/personKey.ts")>();
	return {
		...real,
		ownerFilterValue: (...args: Parameters<typeof real.ownerFilterValue>) => {
			ownerLookups();
			return real.ownerFilterValue(...args);
		},
	};
});

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const route = await import("../../../../../routes/api/v3/agents/conversations/+server.ts");
const { writeOwnerKey } = await import("#lib/server/identity/personKey.ts");

type User = Awaited<ReturnType<typeof twoUsers>>["owner"];
type Item = { computerId: string; agentId: string; conversationId: string };

let owner: User;
let stranger: User;

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	flags.on = true;
	flags.access = true;
	({ owner, stranger } = await twoUsers());
	for (const user of [owner, stranger]) {
		user.user.gatewayUserId = `gw-${user.user._id}`;
		await db().users.updateOne(
			{ _id: user.user._id },
			{ $set: { gatewayUserId: user.user.gatewayUserId } }
		);
	}
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
});

afterEach(async () => {
	await db().agentSessionChats.deleteMany({});
	await cleanupTestData();
});

async function keyedChat(user: User, extra: object = {}) {
	return conversationOf(user, { userId: await writeOwnerKey(user.user._id), ...extra });
}

async function link(user: User, computerId: string, agentId: string, chat?: ObjectId) {
	const conversationId = chat ?? (await keyedChat(user));
	await db().agentSessionChats.insertOne({
		_id: new ObjectId(),
		userId: await writeOwnerKey(user.user._id),
		deviceId: computerId,
		sessionId: agentId,
		conversationId,
		startedIn: conversationId,
		title: "t",
		machine: "m",
		workspaceId: "w",
		workspace: "repo",
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	return String(conversationId);
}

const list = (as: Parameters<typeof call>[1], query?: string) => call(route.GET, as, { query });

/** Every page in turn, `between` run after the first. */
async function pages(limit: number, between?: () => Promise<unknown>) {
	const all: Item[][] = [];
	let cursor: string | null = null;
	do {
		const res: Awaited<ReturnType<typeof list>> = await list(
			owner,
			`limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`
		);
		expect(res.status).toBe(200);
		all.push(res.body.items);
		cursor = res.body.nextCursor;
		if (all.length === 1) await between?.();
	} while (cursor);
	return all;
}

const names = (items: Item[]) => items.map((item) => `${item.computerId}:${item.agentId}`);

describe("who gets through", () => {
	it("serves the web session and an app's token", async () => {
		const conversationId = await link(owner, "d1", "a");
		const expected = {
			items: [{ computerId: "d1", agentId: "a", conversationId }],
			nextCursor: null,
		};
		for (const as of [owner, await appToken(owner)]) {
			const res = await list(as);
			expect([res.status, res.body]).toEqual([200, expected]);
		}
	});

	it("refuses a signed-out caller and an old sign-in", async () => {
		expect((await list("signedOut")).status).toBe(401);
		await db().sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3_600_000) } }
		);
		const res = await list(owner);
		expect([res.status, res.body.code]).toEqual([401, "reauth_required"]);
	});

	it("refuses a user without coding agents, and when they are off", async () => {
		await link(owner, "d1", "a");
		const token = await appToken(owner);
		flags.access = false;
		for (const as of [owner, token]) {
			const res = await list(as);
			expect([res.status, res.body.code]).toEqual([404, "not_found"]);
		}
		flags.access = true;
		flags.on = false;
		expect((await list(owner)).status).toBe(404);
	});
});

describe("the links", () => {
	it("are the caller's own, to chats that are there and not archived", async () => {
		expect(await writeOwnerKey(owner.user._id)).toBe(owner.user.gatewayUserId);
		await link(owner, "d1", "live");
		await link(owner, "d2", "live");
		await link(owner, "d1", "deleted", new ObjectId());
		await link(owner, "d1", "archived", await keyedChat(owner, { archivedAt: new Date() }));
		await link(owner, "d1", "not-mine", await keyedChat(stranger));
		await link(stranger, "d1", "theirs");

		const res = await list(owner);
		expect(names(res.body.items)).toEqual(["d1:live", "d2:live"]);
	});

	it("answer the chat that started a session, whoever sent to it since", async () => {
		const a = await keyedChat(owner);
		const b = await keyedChat(owner, { archivedAt: new Date() });
		await link(owner, "d1", "a-then-b", a);
		await db().agentSessionChats.updateOne(
			{ sessionId: "a-then-b" },
			{ $set: { conversationId: b } }
		);
		const res = await list(owner);
		expect(res.body.items).toEqual([
			{ computerId: "d1", agentId: "a-then-b", conversationId: String(a) },
		]);
	});

	it("have no entry for a session a chat only sent a message to", async () => {
		await link(owner, "d1", "none");
		await db().agentSessionChats.updateOne({ sessionId: "none" }, { $set: { startedIn: null } });
		await link(owner, "d1", "unfilled");
		await db().agentSessionChats.updateOne(
			{ sessionId: "unfilled" },
			{ $unset: { startedIn: "" } }
		);
		expect((await list(owner)).body.items).toEqual([]);
	});
});

describe("pages", () => {
	it("fills every page but the last, whatever is left out in between", async () => {
		for (const [computer, session] of [
			["d1", "a"],
			["d1", "c"],
			["d1", "e"],
			["d2", "b"],
			["d2", "d"],
		]) {
			await link(owner, computer, session);
		}
		for (const session of ["b", "b2", "b3", "b4", "d", "f"]) {
			await link(owner, "d1", session, new ObjectId());
		}
		const got = await pages(2);
		expect(got.map(names)).toEqual([["d1:a", "d1:c"], ["d1:e", "d2:b"], ["d2:d"]]);
	});

	it("reads many left-out links in batches, whatever the limit", async () => {
		const live = [0, 1, 199, 200, 201, 650, 999];
		const id = (n: number) => `s${String(n).padStart(3, "0")}`;
		const liveChat = await keyedChat(owner);
		const archived = await keyedChat(owner, { archivedAt: new Date() });
		const ownerKey = await writeOwnerKey(owner.user._id);
		await db().agentSessionChats.insertMany(
			Array.from({ length: 1000 }, (_, n) => ({
				_id: new ObjectId(),
				userId: ownerKey,
				deviceId: "d1",
				sessionId: id(n),
				conversationId: live.includes(n) ? liveChat : archived,
				startedIn: live.includes(n) ? liveChat : archived,
				title: "t",
				machine: "m",
				workspaceId: "w",
				workspace: "repo",
				createdAt: new Date(),
				updatedAt: new Date(),
			}))
		);
		const reads = vi.spyOn(db().agentSessionChats, "find");
		const perPage: { reads: number; lookups: number }[] = [];
		const got: Item[][] = [];
		let cursor: string | null = null;
		try {
			do {
				reads.mockClear();
				ownerLookups.mockClear();
				const res: Awaited<ReturnType<typeof list>> = await list(
					owner,
					`limit=2${cursor ? `&cursor=${cursor}` : ""}`
				);
				got.push(res.body.items);
				perPage.push({ reads: reads.mock.calls.length, lookups: ownerLookups.mock.calls.length });
				cursor = res.body.nextCursor;
			} while (cursor);
		} finally {
			reads.mockRestore();
		}
		expect(got.map((items) => items.map((item) => item.agentId))).toEqual([
			[id(0), id(1)],
			[id(199), id(200)],
			[id(201), id(650)],
			[id(999)],
		]);
		expect(perPage).toEqual([1, 1, 4, 2].map((n) => ({ reads: n, lookups: 1 })));
	});

	it("says there is no more when only left-out links follow a full page", async () => {
		await link(owner, "d1", "a");
		await link(owner, "d1", "b", new ObjectId());
		await link(owner, "d1", "c", new ObjectId());
		const res = await list(owner, "limit=1");
		expect([names(res.body.items), res.body.nextCursor]).toEqual([["d1:a"], null]);
	});

	it("loses and repeats nothing when a link is added between pages", async () => {
		for (const session of ["b", "d", "f", "h"]) await link(owner, "d1", session);
		const got = await pages(2, async () => {
			// One behind the cursor, one ahead of it.
			await link(owner, "d1", "a");
			await link(owner, "d1", "e");
		});
		expect(got.flatMap(names)).toEqual(["d1:b", "d1:d", "d1:e", "d1:f", "d1:h"]);
	});

	it("is bounded, and refuses a cursor that is not its own", async () => {
		expect((await list(owner, "limit=501")).status).toBe(400);
		const res = await list(owner, "cursor=nonsense");
		expect([res.status, res.body.code]).toEqual([400, "invalid_cursor"]);
	});
});
