/** The calls the web makes to `/api/v3` on an instance without sign-in: its session is the user. */
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestHandler } from "@sveltejs/kit";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: false,
}));
vi.mock("#lib/server/textGeneration/title.ts", () => ({
	regenerateTitle: async () => ({ ok: true, title: "A new title" }),
}));
vi.mock("#lib/server/generation/parkedSweeper.ts", async (original) => ({
	...(await original<typeof import("#lib/server/generation/parkedSweeper.ts")>()),
	wakeTurn: async () => true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { sha256 } = await import("#lib/utils/sha256.ts");
const { config } = await import("#lib/server/config.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { call, message } = await import("./apiHarness.ts");
const R = "../../../../../routes/api/v3/conversations";
const one = await import(`${R}/[id]/+server.ts`);
const title = await import(`${R}/[id]/title/+server.ts`);
const cost = await import(`${R}/[id]/messages/[messageId]/cost/+server.ts`);
const wake = await import(`${R}/[id]/messages/[messageId]/wake/+server.ts`);

afterEach(async () => {
	await cleanupTestData();
});

async function visitor() {
	const secret = crypto.randomUUID();
	return { sessionId: await sha256(secret), as: { cookie: `${config.COOKIE_NAME}=${secret}` } };
}

async function chatOf(sessionId: string) {
	const _id = new ObjectId();
	const at = new Date();
	await collections.conversations.insertOne({
		_id,
		sessionId,
		title: "Chat",
		model: "m",
		createdAt: at,
		updatedAt: at,
		messages: [
			message("u", "user", "Question", { children: ["a"] }),
			message("a", "assistant", "Answer", {
				ancestors: ["u"],
				stats: { cost: "0.0042", costCurrency: "EUR", costSource: "gateway" },
			}),
		],
	} as never);
	return { _id, id: _id.toString() };
}

describe("without sign-in", () => {
	it("changes, titles, costs, wakes and deletes the session's own chat", async () => {
		const me = await visitor();
		const { _id, id } = await chatOf(me.sessionId);
		const reply = { id, messageId: "a" };

		const changed = await call(one.PATCH as RequestHandler, me.as, {
			params: { id },
			body: { title: "Renamed" },
		});
		expect([changed.status, changed.body.title]).toEqual([200, "Renamed"]);
		await collections.conversations.updateOne({ _id }, { $unset: { titleSource: "" } });
		const titled = await call(title.POST as RequestHandler, me.as, { params: { id } });
		expect([titled.status, titled.body]).toEqual([200, { title: "A new title" }]);
		const costed = await call(cost.GET as RequestHandler, me.as, { params: reply });
		expect([costed.status, costed.body.cost]).toEqual([200, "0.0042"]);
		const woken = await call(wake.POST as RequestHandler, me.as, { params: reply });
		expect([woken.status, woken.body]).toEqual([200, {}]);
		const deleted = await call(one.DELETE as RequestHandler, me.as, { params: { id } });
		expect(deleted.status).toBe(204);
		expect(await collections.conversations.countDocuments({ _id })).toBe(0);
	});

	it("does none of it to another session's chat", async () => {
		const me = await visitor();
		const { id } = await chatOf((await visitor()).sessionId);
		const reply = { id, messageId: "a" };
		for (const [handler, params, body] of [
			[one.PATCH, { id }, { title: "Mine" }],
			[title.POST, { id }, undefined],
			[cost.GET, reply, undefined],
			[wake.POST, reply, undefined],
			[one.DELETE, { id }, undefined],
		] as const) {
			const res = await call(handler as RequestHandler, me.as, { params, body });
			expect(res.status).toBe(404);
		}
	});
});
