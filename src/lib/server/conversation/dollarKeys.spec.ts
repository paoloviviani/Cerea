import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MongoServerError, ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { createGenerationWriter } from "#lib/server/generation/writer.ts";
import type { Message } from "#lib/types/Message.ts";
import { saveTurnMessage } from "./messageStore.ts";

let olderServer = false;
beforeAll(async () => {
	await ready;
	const { version } = await collections.conversations.db.admin().serverInfo();
	olderServer = Number(version.split(".")[0]) < 5;
}, 30000);
afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
	await Promise.all([
		collections.generations.deleteMany({}),
		collections.generationEvents.deleteMany({}),
	]);
});

const parameters = { $filter: "open", "a.b": 1, rows: [{ $ref: "x" }] };
const updates = [
	{ type: "tool", subtype: "call", uuid: "u", call: { name: "query", parameters } },
] as unknown as Message["updates"];
/** What a server that takes the keys keeps, and what 4.4 is given instead. */
const stored = () =>
	olderServer ? { "＄filter": "open", "a.b": 1, rows: [{ "＄ref": "x" }] } : parameters;

async function chat() {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		messages: [{ id: "a", from: "assistant", content: "" }],
	} as never);
	return _id;
}
const answer = async (_id: ObjectId) =>
	(await collections.conversations.findOne({ _id }))?.messages[0] as unknown as {
		content: string;
		updates: { call: { parameters: unknown } }[];
	};

describe("an answer with keys that start with a dollar sign", () => {
	const message = { id: "a", from: "assistant", content: "done", updates } as Message;

	it("is saved at the end of the turn", async () => {
		const _id = await chat();
		expect(await saveTurnMessage(_id, message)).toBe(true);
		expect((await answer(_id)).content).toBe("done");
		expect((await answer(_id)).updates[0].call.parameters).toEqual(stored());
	});

	it("is saved while the turn runs", async () => {
		const _id = await chat();
		const writer = await createGenerationWriter({
			generationId: crypto.randomUUID(),
			conversationId: _id,
			messageId: "a",
			snapshot: () => ({ content: "so far", updates }),
		});
		await vi.waitFor(async () => expect((await answer(_id)).content).toBe("so far"), {
			timeout: 10_000,
		});
		expect((await answer(_id)).updates[0].call.parameters).toEqual(stored());
		await writer.finish({ status: "completed" });
	}, 20_000);

	// Keys 4.4 reads as a database reference out of order, refused with another code.
	it.each([
		["$id first", { $id: "x", name: "a" }, { "＄id": "x", name: "a" }],
		["$db", { $db: "y" }, { "＄db": "y" }],
	])("is saved with %s", async (_name, args, rewritten) => {
		const _id = await chat();
		const call = [
			{ type: "tool", subtype: "call", uuid: "u", call: { name: "query", parameters: args } },
		] as unknown as Message["updates"];
		expect(await saveTurnMessage(_id, { ...message, updates: call })).toBe(true);
		expect((await answer(_id)).updates[0].call.parameters).toEqual(olderServer ? rewritten : args);
	});

	const refusing = (message: string, code?: number) => {
		const update = collections.conversations.updateOne.bind(collections.conversations);
		return vi
			.spyOn(collections.conversations, "updateOne")
			.mockImplementationOnce(async () => {
				throw new MongoServerError({ message, code });
			})
			.mockImplementation(update);
	};

	it.each([
		[52, "The dollar ($) prefixed field '$filter' in 'messages.0.x' is not valid for storage."],
		[55, "Found $id field without a $ref before it, which is invalid."],
	])("is written again with look-alike keys on refusal %i", async (code, text) => {
		const _id = await chat();
		const spy = refusing(text, code);
		await saveTurnMessage(_id, message);
		expect(spy).toHaveBeenCalledTimes(2);
		expect((await answer(_id)).updates[0].call.parameters).toHaveProperty("＄filter", "open");
		// The turn's own copy is not touched.
		expect(parameters).toHaveProperty("$filter");
	});

	it("is not rewritten for any other failure", async () => {
		const _id = await chat();
		const spy = refusing("connection reset");
		await expect(saveTurnMessage(_id, message)).rejects.toThrow("connection reset");
		expect(spy).toHaveBeenCalledTimes(1);
	});
});
