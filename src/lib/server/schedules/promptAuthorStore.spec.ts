import { beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";

vi.mock("./limits", async (original) => ({
	...(await original<typeof import("./limits")>()),
	schedulesEnabled: () => true,
}));
vi.mock("./executors", () => ({
	getExecutor: () => ({
		validateTarget: async (target: unknown) => ({ ok: true, target }),
		describeTarget: async () => "",
	}),
}));

import { createSchedule, updateSchedule } from "./store";

await ready;

let userId: Awaited<ReturnType<typeof createTestUser>>["user"]["_id"];
beforeEach(async () => {
	await cleanupTestData();
	await collections.schedules.deleteMany({});
	userId = (await createTestUser()).user._id;
});

const body = {
	name: "n",
	kind: "agent",
	prompt: "first",
	recurrence: { type: "daily", at: "08:00" },
	timezone: "UTC",
	target: {},
};

describe("promptWrittenBy (ADR 0156)", () => {
	it("is stamped by the caller on create, never read from the body", async () => {
		const mine = await createSchedule(userId, { ...body, promptWrittenBy: "person" }, {});
		expect(mine.promptWrittenBy).toBeUndefined();
		const stamped = await createSchedule(userId, body, { promptWrittenBy: "chat" });
		expect(stamped.promptWrittenBy).toBe("chat");
	});
	it("is restamped when an update changes the prompt, and cleared when the caller does not say", async () => {
		const s = await createSchedule(userId, body, { promptWrittenBy: "agent" });
		const id = s._id.toString();
		expect(
			(await updateSchedule(userId, id, { prompt: "second" }, { promptWrittenBy: "person" }))
				.promptWrittenBy
		).toBe("person");
		expect(
			(await updateSchedule(userId, id, { prompt: "third" }, { promptWrittenBy: "agent" }))
				.promptWrittenBy
		).toBe("agent");
		// a caller that does not say leaves the writer unknown, which reads as not the user's words
		expect(
			(await updateSchedule(userId, id, { prompt: "fourth" })).promptWrittenBy
		).toBeUndefined();
	});
	it("keeps the stamp when the prompt is saved unchanged, or another field changes", async () => {
		const s = await createSchedule(userId, body, { promptWrittenBy: "agent" });
		const id = s._id.toString();
		const same = await updateSchedule(
			userId,
			id,
			{ prompt: "first", name: "m" },
			{ promptWrittenBy: "person" }
		);
		expect(same.promptWrittenBy).toBe("agent");
		const other = await updateSchedule(userId, id, { name: "k" }, { promptWrittenBy: "person" });
		expect(other.promptWrittenBy).toBe("agent");
	});
	it("does not let the body of an update set it", async () => {
		const s = await createSchedule(userId, body, { promptWrittenBy: "agent" });
		const u = await updateSchedule(
			userId,
			s._id.toString(),
			{ name: "x", promptWrittenBy: "person" },
			{}
		);
		expect(u.promptWrittenBy).toBe("agent");
	});
});
