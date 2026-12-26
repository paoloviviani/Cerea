import { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { backfillStartingChat } from "./backfillStartingChat";

const userId = new ObjectId();
const deviceId = new ObjectId().toHexString();
const updatedAt = new Date("2026-12-01T00:00:00Z");

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await collections.agentSessionChats.deleteMany({ userId });
	await collections.codeAudit.deleteMany({ userId });
});

async function row(sessionId: string, over: Record<string, unknown> = {}) {
	await collections.agentSessionChats.insertOne({
		_id: new ObjectId(),
		userId,
		deviceId,
		sessionId,
		conversationId: new ObjectId(),
		title: "t",
		machine: "m",
		workspaceId: "w",
		workspace: "repo",
		createdAt: updatedAt,
		updatedAt,
		...over,
	});
}

async function startedBy(sessionId: string) {
	const conversationId = new ObjectId();
	await collections.codeAudit.insertOne({
		_id: new ObjectId(),
		userId,
		deviceId: new ObjectId(deviceId),
		sessionId,
		action: "agent.start",
		conversationId: conversationId.toString(),
		at: new Date(),
	} as never);
	return conversationId;
}

const read = (sessionId: string) => collections.agentSessionChats.findOne({ userId, sessionId });

describe("backfilling the chat that started a session", () => {
	it("fills the rows without the field, null where no chat started it, and keeps updatedAt", async () => {
		const a = await startedBy("chat");
		await row("chat");
		await row("none");
		const kept = new ObjectId();
		await startedBy("has-it");
		await row("has-it", { startedIn: kept });

		await backfillStartingChat(collections);

		expect((await read("chat"))?.startedIn?.equals(a)).toBe(true);
		expect((await read("chat"))?.updatedAt).toEqual(updatedAt);
		expect((await read("none"))?.startedIn).toBeNull();
		expect((await read("has-it"))?.startedIn?.equals(kept)).toBe(true);
		expect(await backfillStartingChat(collections)).toBe(0);
	});

	it("goes on past a row that fails, which stays without the field", async () => {
		await row("first");
		const b = await startedBy("second");
		await row("second");
		vi.spyOn(collections.codeAudit, "findOne").mockRejectedValueOnce(new Error("down"));

		await backfillStartingChat(collections);

		const rows = [await read("first"), await read("second")];
		expect(rows.filter((r) => r && !("startedIn" in r))).toHaveLength(1);
		expect(rows.find((r) => r && "startedIn" in r)).toBeTruthy();
		await backfillStartingChat(collections);
		expect((await read("second"))?.startedIn?.equals(b)).toBe(true);
	});
});
