import { beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import type { Message } from "#lib/types/Message.ts";
import { saveCompaction, saveTurnMessage } from "./messageStore.ts";

beforeAll(async () => {
	await ready;
}, 30000);

const compaction = { summary: "$notes", at: 5, files: ["a.txt"] };

async function seed() {
	const _id = new ObjectId();
	const messages: Message[] = [
		{ id: "u1", from: "user", content: "q" },
		{ id: "a1", from: "assistant", content: "a" },
	];
	await collections.conversations.insertOne({
		_id,
		messages,
		title: "t",
		model: "m",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { _id, messages };
}
const read = async (_id: ObjectId) =>
	(await collections.conversations.findOne({ _id }))?.messages ?? [];

describe("saveCompaction", () => {
	it("touches only that message", async () => {
		const { _id } = await seed();
		expect(await saveCompaction(_id, "a1", compaction)).toBe(true);
		const [first, second] = await read(_id);
		expect(first).toEqual({ id: "u1", from: "user", content: "q" });
		expect(second).toEqual({ id: "a1", from: "assistant", content: "a", compaction });
	});

	it("says when the message is gone", async () => {
		const { _id } = await seed();
		expect(await saveCompaction(_id, "nope", compaction)).toBe(false);
		expect(await saveCompaction(new ObjectId(), "a1", compaction)).toBe(false);
		expect(await read(_id)).toHaveLength(2);
	});

	it("survives a turn saving the same message from an earlier read", async () => {
		const { _id, messages } = await seed();
		await saveCompaction(_id, "a1", compaction);
		await saveTurnMessage(_id, { ...messages[1], content: "a, longer" });
		const second = (await read(_id))[1];
		expect(second.content).toBe("a, longer");
		expect(second.compaction).toEqual(compaction);
	});
});
