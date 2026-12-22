/** ADR 0161 step 1, the schedule, push, review and output collections: rows under either key. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => true,
}));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const slots = await import("#lib/server/schedules/slots.ts");
const grants = await import("#lib/server/schedules/grants.ts");
const push = await import("#lib/server/push/store.ts");
const review = await import("#lib/server/agentReview.ts");
await import("#lib/server/schedules/chatScheduleExecutor.ts");
const store = await import("#lib/server/schedules/store.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const NAMES = [
	"schedules",
	"scheduleCounts",
	"scheduleGrants",
	"pushSubscriptions",
	"agentReviewLog",
	"agentReviewUserSettings",
	"scheduleRuns",
	"codeExecutionOutputs",
] as const;

const rowsOf = (name: (typeof NAMES)[number]) =>
	dbm.collections[name] as unknown as typeof dbm.collections.schedules;

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	for (const c of NAMES) await rowsOf(c).deleteMany({});
});

const schedule = (userId: ObjectId | string) =>
	rowsOf("schedules").insertOne({ _id: new ObjectId(), userId, kind: "chat" } as never);

describe("the schedule cap", () => {
	it("keeps the account id as the counter while off", async () => {
		h.switchOffRekey();
		expect(await slots.claimScheduleSlot(a._id, 2)).toBe(true);
		expect((await dbm.collections.scheduleCounts.findOne({}))?._id).toEqual(a._id);
	});

	it("counts the rows under both keys and leaves one counter", async () => {
		await schedule(a._id);
		await dbm.collections.scheduleCounts.insertOne({ _id: a._id, count: 1 });
		await h.enableRekey();
		await schedule(a.gatewayUserId);
		expect(await slots.claimScheduleSlot(a._id, 2)).toBe(false);
		expect(await dbm.collections.scheduleCounts.find({}).toArray()).toMatchObject([
			{ _id: "gw-a", count: 2 },
		]);
		expect(await slots.claimScheduleSlot(b._id, 2)).toBe(true);
	});
});

describe("background grants", () => {
	const grant = (userId: ObjectId | string) =>
		rowsOf("scheduleGrants").insertOne({
			_id: new ObjectId(),
			userId,
			refreshSealed: "not-a-sealed-token",
			scheduleUse: true,
		} as never);

	it("is found, stopped and dropped under either key, never another user's", async () => {
		await grant(a._id);
		await grant(a.gatewayUserId);
		await h.enableRekey();
		expect(await grants.hasGrant(b._id)).toBe(false);
		expect(await grants.stopScheduleUse(b._id)).toBe(false);
		expect(await grants.scheduleGrantUsable(a._id)).toBe(true);
		expect(await grants.stopScheduleUse(a._id)).toBe(true);
		expect(await grants.scheduleGrantUsable(a._id)).toBe(false);
		expect(await grants.dropGrant(a._id)).toBe(true);
		expect(await rowsOf("scheduleGrants").countDocuments()).toBe(0);
	});
});

describe("push subscriptions", () => {
	const subscribe = (user: Person, name: string) =>
		rowsOf("pushSubscriptions").insertOne({
			_id: new ObjectId(),
			userId: name.startsWith("new") ? user.gatewayUserId : user._id,
			endpoint: `https://push.example/${name}`,
			createdAt: new Date(),
		} as never);

	it("lists and removes a browser stored under either key, only for its owner", async () => {
		await subscribe(a, "old");
		expect(await push.listSubscriptions(a._id)).toHaveLength(1);
		await h.enableRekey();
		await subscribe(a, "new");
		const mine = await push.listSubscriptions(a._id);
		expect(mine).toHaveLength(2);
		expect(await push.listSubscriptions(b._id)).toHaveLength(0);
		for (const row of mine) {
			expect(await push.removeSubscription(b._id, row._id.toString())).toBe(false);
			expect(await push.removeSubscription(a._id, row._id.toString())).toBe(true);
		}
	});
});

describe("review settings and log", () => {
	it("reads a setting stored under the account id and saves one row under the write key", async () => {
		h.switchOffRekey();
		await review.saveUserReviewSettings(a._id, { sessionStartModel: "m1" });
		expect((await dbm.collections.agentReviewUserSettings.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		expect((await review.getUserReviewSettings(a._id)).sessionStartModel).toBe("m1");
		await review.saveUserReviewSettings(a._id, {});
		const stored = await dbm.collections.agentReviewUserSettings.find({}).toArray();
		expect(stored).toMatchObject([{ userId: "gw-a", sessionStartModel: "m1" }]);
		expect((await review.getUserReviewSettings(b._id)).sessionStartModel).not.toBe("m1");
	});

	it("lists log entries under both keys, never another user's", async () => {
		for (const userId of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			await rowsOf("agentReviewLog").insertOne({
				_id: new ObjectId(),
				userId,
				time: new Date(),
			} as never);
		}
		await h.enableRekey();
		expect((await review.listReviewLog({ userId: a._id })).entries).toHaveLength(2);
	});
});

describe("erasure and merge", () => {
	it.each(NAMES)("covers both keys of %s", async (name) => {
		await h.enableRekey();
		const own = (userId: ObjectId | string) => ({
			_id: name === "scheduleCounts" ? userId : new ObjectId(),
			userId,
			count: 1,
			endpoint: new ObjectId().toString(),
			gridFsId: new ObjectId(),
			conversationId: new ObjectId(),
			sha256: "x",
			scheduleId: new ObjectId(),
			refreshSealed: "not-a-sealed-token",
		});
		for (const userId of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			// One row per user per key is all a unique index allows.
			await rowsOf(name).insertOne(own(userId) as never);
		}
		const entry = h.entryFor(name);
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		await entry.erase(a._id, h.NO_CONVERSATIONS);
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(0);
		expect(await rowsOf(name).countDocuments()).toBe(1);
	});
});

describe("a chat schedule made after the re-key finished", () => {
	it("keeps the grant's schedule use when a sibling is deleted", async () => {
		await h.enableRekey();
		await h.finishRekey();
		const conversationId = new ObjectId();
		await dbm.collections.conversations.insertOne({
			_id: conversationId,
			userId: a.gatewayUserId,
			title: "t",
			messages: [],
		} as never);
		await rowsOf("scheduleGrants").insertOne({
			_id: new ObjectId(),
			userId: a.gatewayUserId,
			refreshSealed: "not-a-sealed-token",
			scheduleUse: true,
		} as never);
		const sibling = (await schedule(a.gatewayUserId)).insertedId;

		// The request holds the account id.
		const made = await store.createSchedule(a._id, {
			name: "s",
			kind: "chat",
			prompt: "p",
			recurrence: { type: "weekly", day: 1, at: "08:00" },
			timezone: "UTC",
			target: { mode: "continue", conversationId: conversationId.toString() },
		});
		expect(made.userId).toBe("gw-a");
		await store.deleteSchedule(a._id, sibling.toString());

		expect(await grants.scheduleGrantUsable(a._id)).toBe(true);
		await store.deleteSchedule(a._id, made._id.toString());
		expect(await grants.scheduleGrantUsable(a._id)).toBe(false);
		await dbm.collections.conversations.deleteMany({});
	});
});

describe("changing and deleting a schedule", () => {
	const row = async (userId: ObjectId | string) => {
		const _id = new ObjectId();
		await rowsOf("schedules").insertOne({
			_id,
			userId,
			kind: "chat",
			name: "old",
			prompt: "p",
			recurrence: { type: "weekly", day: 1, at: "08:00" },
			timezone: "UTC",
			anchorAt: new Date(),
			enabled: false,
			nextRunAt: null,
		} as never);
		return _id.toString();
	};
	const name = async (id: string) =>
		(await rowsOf("schedules").findOne({ _id: new ObjectId(id) }))?.name;

	it.each(["running", "done"])(
		"reaches a row under either key, never another's (%s)",
		async (state) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			for (const key of [a._id, a.gatewayUserId]) {
				const id = await row(key);
				await expect(store.updateSchedule(b._id, id, { name: "theirs" })).rejects.toMatchObject({
					status: 404,
				});
				await expect(store.deleteSchedule(b._id, id)).rejects.toMatchObject({ status: 404 });
				expect((await store.updateSchedule(a._id, id, { name: "mine" })).name).toBe("mine");
				expect(await name(id)).toBe("mine");
				await store.deleteSchedule(a._id, id);
				expect(await name(id)).toBeUndefined();
			}
		}
	);

	it("matches the account id alone while off", async () => {
		h.switchOffRekey();
		const id = await row(a.gatewayUserId);
		await expect(store.updateSchedule(a._id, id, { name: "x" })).rejects.toMatchObject({
			status: 404,
		});
		await expect(store.deleteSchedule(a._id, id)).rejects.toMatchObject({ status: 404 });
	});
});
