/** Which chat started a session: from the audit rows, else the stored cards. */
import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { CREATED_MARKER } from "./messageOrigins";
import { startingChat } from "./startingChat";

const sessionId = "s1";
let userId: ObjectId;
let deviceId: string;

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	userId = new ObjectId();
	deviceId = new ObjectId().toHexString();
});

const audit = async (conversationId: ObjectId, over: Record<string, unknown> = {}) =>
	collections.codeAudit.insertOne({
		_id: new ObjectId(),
		userId,
		deviceId: new ObjectId(deviceId),
		sessionId,
		action: "agent.start",
		conversationId: conversationId.toString(),
		at: new Date(),
		...over,
	} as never);

const created = (at: Date) =>
	collections.codeMessageOrigins.insertOne({
		_id: new ObjectId(),
		userId,
		deviceId,
		sessionId,
		clientMessageId: CREATED_MARKER,
		origin: "created",
		at,
	} as never);

async function carded(action: "started" | "prompted", owner = userId) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner,
		title: "t",
		model: "m",
		messages: [
			{
				id: "a",
				from: "assistant",
				content: "",
				updates: [{ type: MessageUpdateType.AgentSession, action, deviceId, sessionId }],
			},
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

const found = async () => (await startingChat(userId, deviceId, sessionId))?.toString() ?? null;

describe("startingChat", () => {
	it("looks for cards only in the conversation it is given", async () => {
		const [starter, other] = [await carded("started"), await carded("prompted")];
		const within = (id: ObjectId) => startingChat(userId, deviceId, sessionId, id);
		expect(await within(starter)).toEqual(starter);
		expect(await within(other)).toBeNull();
	});

	it("is the chat of the newest start, whatever was sent since", async () => {
		const [a, b, c] = [new ObjectId(), new ObjectId(), new ObjectId()];
		await audit(a, { at: new Date(Date.now() - 2000) });
		await audit(b, { at: new Date(Date.now() - 1000) });
		await audit(c, { action: "agent.send" });
		expect(await found()).toBe(b.toString());
	});

	it("falls back on a started card, never on a prompted one", async () => {
		await carded("prompted");
		expect(await found()).toBeNull();
		const a = await carded("started");
		expect(await found()).toBe(a.toString());
	});

	it("counts nothing older than the session now under the id", async () => {
		await audit(new ObjectId(), { at: new Date(Date.now() - 10_000) });
		await carded("started");
		await created(new Date(Date.now() - 5_000));
		expect(await found()).toBeNull();
		const b = new ObjectId();
		await audit(b);
		expect(await found()).toBe(b.toString());
	});

	it("never reads another user's audit rows or cards", async () => {
		const other = new ObjectId();
		await audit(new ObjectId(), { userId: other });
		await carded("started", other);
		expect(await found()).toBeNull();
	});

	it("is null for an id that is none", async () => {
		expect(await startingChat(userId, "d1", sessionId)).toBeNull();
	});
});
