import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { createTranscriptWriter } from "./writer";

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.subAgentTranscripts.deleteMany({});
	vi.restoreAllMocks();
	await collections.conversations.insertOne(chat(conversationId));
});

const chat = (_id: ObjectId) => ({
	_id,
	title: "Chat",
	model: "m",
	rootMessageId: "r",
	messages: [],
	createdAt: new Date(),
	updatedAt: new Date(),
});

const conversationId = new ObjectId();
const writer = (extra: Partial<Parameters<typeof createTranscriptWriter>[0]> = {}) =>
	createTranscriptWriter({
		conversationId,
		messageId: "m1",
		uuid: "u1",
		title: "Sky",
		model: "Test Model",
		...extra,
	});
const row = () => collections.subAgentTranscripts.findOne({ conversationId, uuid: "u1" });

describe("transcript writer", () => {
	it("inserts at the start, updates in order, and ends with the answer", async () => {
		const transcript = writer();
		transcript.start("Find the sky colour.");
		transcript.thread([{ role: "user", content: "Find the sky colour." }]);
		transcript.thread([
			{ role: "user", content: "Find the sky colour." },
			{ role: "assistant", content: "Looking." },
		]);
		await transcript.finish("done", { answer: "Blue." });
		expect(await row()).toMatchObject({
			status: "done",
			title: "Sky",
			model: "Test Model",
			messageId: "m1",
			entries: [
				{ kind: "asked", text: "Find the sky colour." },
				{ kind: "wrote", text: "Looking." },
				{ kind: "wrote", text: "Blue." },
			],
		});
		const stored = await row();
		expect(stored).not.toHaveProperty("userId");
		expect(stored).not.toHaveProperty("sessionId");
	});

	it("keeps why a run ended without an answer", async () => {
		const transcript = writer();
		transcript.start("x");
		await transcript.finish("failed", { error: "It ran out of time." });
		expect((await row())?.entries.at(-1)).toEqual({
			kind: "note",
			text: "It ran out of time.",
			failed: true,
		});
		expect((await row())?.status).toBe("failed");
	});

	it("never brings back a row that was deleted (no upsert)", async () => {
		const transcript = writer();
		transcript.start("x");
		await vi.waitFor(async () => expect(await row()).not.toBeNull());
		await collections.subAgentTranscripts.deleteMany({ conversationId });
		transcript.thread([{ role: "user", content: "x" }]);
		await transcript.finish("done", { answer: "y" });
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("writes nothing for a chat deleted before the start", async () => {
		await collections.conversations.deleteOne({ _id: conversationId });
		const transcript = writer();
		transcript.start("x");
		await transcript.finish("done", { answer: "y" });
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("takes the row back when the chat is deleted between the check and the insert", async () => {
		const real = collections.subAgentTranscripts.insertOne.bind(collections.subAgentTranscripts);
		const insert = vi
			.spyOn(collections.subAgentTranscripts, "insertOne")
			.mockImplementation(async (row) => {
				await collections.conversations.deleteOne({ _id: conversationId });
				return real(row);
			});
		const transcript = writer();
		transcript.start("x");
		await transcript.finish("done", { answer: "y" });
		expect(insert).toHaveBeenCalledTimes(1);
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("keeps the title free of credentials", async () => {
		const transcript = writer({ title: "Use ghp_abcdefghijklmnop" });
		transcript.start("x");
		await transcript.finish("done");
		expect((await row())?.title).toBe("Use <redacted>");
	});

	it("turns a storage failure into a warning, never an error", async () => {
		const warn = vi.spyOn(logger, "warn");
		const insert = vi
			.spyOn(collections.subAgentTranscripts, "insertOne")
			.mockRejectedValue(new Error("down"));
		const update = vi.spyOn(collections.subAgentTranscripts, "updateOne").mockImplementation(() => {
			throw new Error("down");
		});
		const transcript = writer();
		expect(() => transcript.start("x")).not.toThrow();
		expect(() => transcript.thread([{ role: "user", content: "x" }])).not.toThrow();
		await expect(transcript.finish("done", { answer: "y" })).resolves.toBeUndefined();
		expect(insert).toHaveBeenCalled();
		expect(update).toHaveBeenCalled();
		expect(warn).toHaveBeenCalled();
	});

	it("does not wait for long on a write that hangs", async () => {
		vi.spyOn(collections.subAgentTranscripts, "insertOne").mockReturnValue(
			new Promise(() => {}) as never
		);
		const transcript = writer();
		transcript.start("x");
		const before = Date.now();
		await transcript.finish("done", { answer: "y" });
		expect(Date.now() - before).toBeLessThan(5_000);
	});

	it("stores nothing without a conversation or a message", async () => {
		for (const extra of [{ conversationId: undefined }, { messageId: undefined }]) {
			const transcript = writer(extra);
			transcript.start("x");
			await transcript.finish("done", { answer: "y" });
		}
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("takes nothing after it has finished", async () => {
		const transcript = writer();
		transcript.start("x");
		await transcript.finish("background");
		transcript.thread([{ role: "user", content: "later" }]);
		await transcript.finish("done", { answer: "late" });
		expect((await row())?.status).toBe("background");
		expect((await row())?.entries).toEqual([{ kind: "asked", text: "x" }]);
	});
});
