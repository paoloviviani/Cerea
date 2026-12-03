import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import { USER_KEYED_COLLECTIONS } from "$lib/server/identity/userKeyedCollections";
import {
	deleteSessionReviewMarks,
	listReviewMarks,
	saveReviewMark,
	type ReviewMarkInput,
} from "./reviewMarks";

const input = (over: Partial<ReviewMarkInput> = {}): ReviewMarkInput => ({
	turn: "m1",
	path: "a.txt",
	pair: "p",
	kept: true,
	deleted: false,
	keptHunks: [],
	reverted: ["h1"],
	...over,
});

let user: ObjectId;
beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.codeReviewMarks.deleteMany({ userId: user });
});

describe("review marks", () => {
	it("are one row per user, computer, session, turn and file, and replace on save", async () => {
		user = new ObjectId();
		await saveReviewMark(user, "d1", "s1", input());
		await saveReviewMark(user, "d1", "s1", input({ reverted: ["h1", "h2"] }));
		await saveReviewMark(user, "d1", "s1", input({ turn: "m2" }));
		await saveReviewMark(new ObjectId(), "d1", "s1", input());
		expect(await collections.codeReviewMarks.countDocuments({ userId: user })).toBe(2);
		expect((await listReviewMarks(user, "d1", "s1", "m1"))["a.txt"].reverted).toEqual(["h1", "h2"]);
		expect(await listReviewMarks(user, "d2", "s1", "m1")).toEqual({});
	});

	it("go with the session", async () => {
		user = new ObjectId();
		await saveReviewMark(user, "d1", "s1", input());
		await saveReviewMark(user, "d1", "s2", input());
		await deleteSessionReviewMarks(user, "d1", "s1");
		expect(await collections.codeReviewMarks.countDocuments({ userId: user })).toBe(1);
	});

	it("go with the account (erasure) and move with a merge", async () => {
		user = new ObjectId();
		const target = new ObjectId();
		const entry = USER_KEYED_COLLECTIONS.find((c) => c.name === "codeReviewMarks");
		expect(entry).toBeDefined();
		await saveReviewMark(user, "d1", "s1", input());
		await entry?.merge(user, target);
		expect(await collections.codeReviewMarks.countDocuments({ userId: target })).toBe(1);
		await entry?.erase(target, { conversationIds: [] });
		expect(await collections.codeReviewMarks.countDocuments({ userId: target })).toBe(0);
		user = target;
	});
});
