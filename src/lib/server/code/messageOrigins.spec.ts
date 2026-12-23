import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { USER_KEYED_COLLECTIONS } from "#lib/server/identity/userKeyedCollections.ts";
import {
	copySessionOrigins,
	deleteSessionOrigins,
	lastChatOf,
	SESSION_ORIGINS_LIMIT,
	sessionOrigins,
	recordPromptOrigin,
	recordSessionCreated,
	markWithdrawn,
} from "./messageOrigins";

/** The records among `ids`, without the send's time: what the specs below compare. */
const originsOf = async (u: ObjectId, deviceId: string, sessionId: string, ids: string[]) => {
	const { records } = await sessionOrigins(u, deviceId, sessionId);
	return new Map(
		ids.flatMap((id) => {
			const found = records.get(id);
			if (!found) return [];
			const rest = { ...found };
			delete rest.at;
			return [[id, rest]];
		})
	);
};

let user: ObjectId;
const where = (sessionId = "s1", deviceId = "d1") => ({ userId: user, deviceId, sessionId });

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.codeMessageOrigins.deleteMany({ userId: user });
});

describe("prompt origins (ADR 0156)", () => {
	it("one row per user, computer, session and message id; a re-sent id replaces the row", async () => {
		user = new ObjectId();
		await recordPromptOrigin(where(), "m1", { origin: "typed" });
		await recordPromptOrigin(where(), "m1", { origin: "schedule-model", writer: "agent" });
		await recordPromptOrigin(where(), "m2", { origin: "typed" });
		expect(await collections.codeMessageOrigins.countDocuments({ userId: user })).toBe(2);
		const found = await originsOf(user, "d1", "s1", ["m1", "m2", "m3"]);
		expect(found.get("m1")).toEqual({ origin: "schedule-model", writer: "agent" });
		expect(found.get("m2")).toEqual({ origin: "typed" });
		expect(found.has("m3")).toBe(false);
	});

	it("a row of another user, computer or session is never found", async () => {
		user = new ObjectId();
		await recordPromptOrigin(where(), "m1", { origin: "typed" });
		expect((await originsOf(new ObjectId(), "d1", "s1", ["m1"])).size).toBe(0);
		expect((await originsOf(user, "d2", "s1", ["m1"])).size).toBe(0);
		expect((await originsOf(user, "d1", "s2", ["m1"])).size).toBe(0);
	});

	it("keeps the writer of a model's schedule prompt and the chat of a chat prompt, and no text", async () => {
		user = new ObjectId();
		const conversationId = new ObjectId();
		await recordPromptOrigin(where(), "m1", { origin: "chat", conversationId });
		await recordPromptOrigin(where(), "m2", { origin: "schedule-model", writer: "chat" });
		const rows = await collections.codeMessageOrigins.find({ userId: user }).toArray();
		expect(Object.keys(rows[0]).sort()).toEqual([
			"_id",
			"at",
			"clientMessageId",
			"conversationId",
			"deviceId",
			"origin",
			"sessionId",
			"userId",
		]);
		expect((await originsOf(user, "d1", "s1", ["m1"])).get("m1")?.conversationId).toEqual(
			conversationId
		);
		expect((await originsOf(user, "d1", "s1", ["m2"])).get("m2")?.writer).toBe("chat");
	});

	it("names the newest chat that prompted a session", async () => {
		user = new ObjectId();
		const first = new ObjectId();
		const second = new ObjectId();
		expect(await lastChatOf(user, "d1", "s1")).toBeNull();
		await recordPromptOrigin(where(), "m1", { origin: "chat", conversationId: first });
		await new Promise((r) => setTimeout(r, 5));
		await recordPromptOrigin(where(), "m2", { origin: "chat", conversationId: second });
		await recordPromptOrigin(where(), "m3", { origin: "typed" });
		expect(await lastChatOf(user, "d1", "s1")).toEqual({ conversationId: second });
	});

	it("keeps the chat's own message with a chat prompt, and hands it back with the chat", async () => {
		user = new ObjectId();
		const conversationId = new ObjectId();
		await recordPromptOrigin(where(), "m1", {
			origin: "chat",
			conversationId,
			chatMessageId: "msg-7",
		});
		expect((await originsOf(user, "d1", "s1", ["m1"])).get("m1")?.chatMessageId).toBe("msg-7");
		expect(await lastChatOf(user, "d1", "s1")).toEqual({
			conversationId,
			chatMessageId: "msg-7",
		});
	});

	it("a slow database does not hold up the send: it waits the bound, logs, and goes on", async () => {
		user = new ObjectId();
		const spy = vi
			.spyOn(collections.codeMessageOrigins, "updateOne")
			.mockImplementation(() => new Promise(() => undefined) as never);
		try {
			const started = Date.now();
			await recordPromptOrigin(where(), "m1", { origin: "typed" }, 50);
			expect(Date.now() - started).toBeLessThan(900);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
		// Not recorded, so not counted as the user's.
		expect((await originsOf(user, "d1", "s1", ["m1"])).size).toBe(0);
	});

	it("a write that fails does not throw", async () => {
		user = new ObjectId();
		const spy = vi
			.spyOn(collections.codeMessageOrigins, "updateOne")
			.mockRejectedValue(new Error("db down"));
		try {
			await expect(recordPromptOrigin(where(), "m1", { origin: "typed" })).resolves.toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("copies a session's records to a fork, keeping what the fork already has", async () => {
		user = new ObjectId();
		const conversationId = new ObjectId();
		await recordPromptOrigin(where("src"), "m1", { origin: "typed" });
		await recordPromptOrigin(where("src"), "m2", { origin: "chat", conversationId });
		await recordPromptOrigin(where("other"), "m3", { origin: "typed" });
		await recordPromptOrigin(where("fork"), "m1", { origin: "schedule" });
		expect(await copySessionOrigins(user, "d1", "src", "fork")).toBe(2);
		const found = await originsOf(user, "d1", "fork", ["m1", "m2", "m3"]);
		expect(found.get("m1")).toEqual({ origin: "schedule" });
		expect(found.get("m2")).toEqual({ origin: "chat", conversationId });
		expect(found.has("m3")).toBe(false);
		// The source keeps its own.
		expect((await originsOf(user, "d1", "src", ["m1", "m2"])).size).toBe(2);
		// Copying again changes nothing.
		await copySessionOrigins(user, "d1", "src", "fork");
		expect(await collections.codeMessageOrigins.countDocuments({ userId: user })).toBe(5);
	});

	it("go with the session", async () => {
		user = new ObjectId();
		await recordPromptOrigin(where("s1"), "m1", { origin: "typed" });
		await recordPromptOrigin(where("s2"), "m1", { origin: "typed" });
		await deleteSessionOrigins(user, "d1", "s1");
		expect(await collections.codeMessageOrigins.countDocuments({ userId: user })).toBe(1);
	});

	it("has an index on user, computer and session, and a 90-day expiry", async () => {
		const indexes = await collections.codeMessageOrigins.indexes();
		expect(
			indexes.some((i) => Object.keys(i.key).slice(0, 3).join() === "userId,deviceId,sessionId")
		).toBe(true);
		expect(indexes.find((i) => i.key.at === 1)?.expireAfterSeconds).toBe(90 * 24 * 60 * 60);
	});

	it("is in the erasure and merge registry: moves with a merge, goes with the account", async () => {
		user = new ObjectId();
		const target = new ObjectId();
		const entry = USER_KEYED_COLLECTIONS.find((c) => c.name === "codeMessageOrigins");
		expect(entry).toBeDefined();
		expect(entry).toMatchObject({ eraseRule: "by-owner", ownerField: "userId" });
		await recordPromptOrigin(where(), "m1", { origin: "typed" });
		await entry?.merge(user, target);
		expect(await collections.codeMessageOrigins.countDocuments({ userId: target })).toBe(1);
		await entry?.erase(target, { conversationIds: [] });
		expect(await collections.codeMessageOrigins.countDocuments({ userId: target })).toBe(0);
	});
});

describe("every record of a session", () => {
	it("is read whole, with the file count and the send's time, up to the limit", async () => {
		const where = { userId: user, deviceId: "d1", sessionId: "all" };
		await recordPromptOrigin(where, "m1", { origin: "typed", files: 2 });
		await recordPromptOrigin(where, "m2", { origin: "command", files: 0 });
		const got = await sessionOrigins(user, "d1", "all");
		expect(got.more).toBe(false);
		expect(got.records.get("m1")).toMatchObject({ origin: "typed", files: 2 });
		expect(got.records.get("m1")?.at).toBeInstanceOf(Date);
		expect(got.records.get("m2")).not.toHaveProperty("files");

		await collections.codeMessageOrigins.insertMany(
			Array.from({ length: SESSION_ORIGINS_LIMIT - 1 }, (_, i) => ({
				_id: new ObjectId(),
				userId: user,
				deviceId: "d1",
				sessionId: "all",
				clientMessageId: `n${i}`,
				origin: "typed" as const,
				at: new Date(),
			}))
		);
		const past = await sessionOrigins(user, "d1", "all");
		expect(past.more).toBe(true);
		expect(past.records.size).toBe(SESSION_ORIGINS_LIMIT);
		await collections.codeMessageOrigins.deleteMany({ sessionId: "all" });
	});
});

describe("what a prompt carried, and what never reached the agent", () => {
	it("keeps what the composer saw, and drops it when the id is sent again", async () => {
		user = new ObjectId();
		await recordPromptOrigin(where(), "m1", { origin: "typed", pasted: false, pictures: 2 });
		expect((await originsOf(user, "d1", "s1", ["m1"])).get("m1")).toEqual({
			origin: "typed",
			pasted: false,
			pictures: 2,
		});
		await markWithdrawn(where(), "m1");
		expect((await originsOf(user, "d1", "s1", ["m1"])).get("m1")?.withdrawn).toBe(true);
		await recordPromptOrigin(where(), "m1", { origin: "typed" });
		expect((await originsOf(user, "d1", "s1", ["m1"])).get("m1")).toEqual({ origin: "typed" });
	});

	it("never creates a record by marking one", async () => {
		user = new ObjectId();
		await markWithdrawn(where(), "nobody");
		expect(await collections.codeMessageOrigins.countDocuments({ userId: user })).toBe(0);
	});

	it("says Cerea created a session, which is no prompt and does not go to a fork", async () => {
		user = new ObjectId();
		expect((await sessionOrigins(user, "d1", "s1")).created).toBe(false);
		await recordSessionCreated(where());
		await recordPromptOrigin(where(), "m1", { origin: "typed" });
		const got = await sessionOrigins(user, "d1", "s1");
		expect(got.created).toBe(true);
		expect([...got.records.keys()]).toEqual(["m1"]);
		await copySessionOrigins(user, "d1", "s1", "fork");
		const fork = await sessionOrigins(user, "d1", "fork");
		expect(fork.created).toBe(false);
		expect([...fork.records.keys()]).toEqual(["m1"]);
		await deleteSessionOrigins(user, "d1", "s1");
		expect((await sessionOrigins(user, "d1", "s1")).created).toBe(false);
	});
});
