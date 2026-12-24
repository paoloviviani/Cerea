/**
 * `GET /api/v3/agents/conversations`: who gets through, that it gives the links the old route
 * gives, and that its pages lose and repeat nothing.
 */
import { ObjectId } from "mongodb";
import superjson from "superjson";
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

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const route = await import("../../../../../routes/api/v3/agents/conversations/+server.ts");
const old = await import("../../../../../routes/api/v2/code/session-chats/+server.ts");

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
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
});

afterEach(async () => {
	await db().agentSessionChats.deleteMany({});
	await cleanupTestData();
});

async function link(user: User, computerId: string, agentId: string, chat?: ObjectId) {
	const conversationId = chat ?? (await conversationOf(user));
	await db().agentSessionChats.insertOne({
		_id: new ObjectId(),
		userId: user.user._id,
		deviceId: computerId,
		sessionId: agentId,
		conversationId,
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
	it("are the old route's: the caller's own, to chats that are there and not archived", async () => {
		await link(owner, "d1", "live");
		await link(owner, "d2", "live");
		await link(owner, "d1", "deleted", new ObjectId());
		await link(owner, "d1", "archived", await conversationOf(owner, { archivedAt: new Date() }));
		await link(owner, "d1", "not-mine", await conversationOf(stranger));
		await link(stranger, "d1", "theirs");

		const res = await list(owner);
		expect(names(res.body.items)).toEqual(["d1:live", "d2:live"]);

		const before = await old.GET({
			locals: { user: owner.user, sessionId: owner.locals.sessionId },
		} as never);
		const links = superjson.parse<{
			links: { deviceId: string; sessionId: string; conversationId: string }[];
		}>(await before.text()).links;
		expect(
			links
				.map((l) => ({
					computerId: l.deviceId,
					agentId: l.sessionId,
					conversationId: l.conversationId,
				}))
				.sort((a, b) => a.computerId.localeCompare(b.computerId))
		).toEqual(res.body.items);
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
