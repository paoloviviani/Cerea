import { afterEach, beforeAll, describe, it, expect, vi } from "vitest";
import { ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";
import { collections, ready } from "#lib/server/database.ts";
import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { liveChannel, turnChannel } from "#lib/server/bus/channels.ts";
import { createGenerationWriter, mergedStreamToken } from "./writer";
import { reapStaleGenerations } from "./reaper";
import {
	MessageUpdateType,
	MessageReasoningUpdateType,
	MessageUpdateStatus,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";

const text = (token: string): MessageUpdate => ({ type: MessageUpdateType.Stream, token });
const reasoning = (token: string): MessageUpdate => ({
	type: MessageUpdateType.Reasoning,
	subtype: MessageReasoningUpdateType.Stream,
	token,
});

describe("mergedStreamToken", () => {
	it("merges consecutive text tokens", () => {
		const merged = mergedStreamToken(text("hello "), text("world"));
		expect(merged).toEqual({ type: MessageUpdateType.Stream, token: "hello world" });
	});

	// The regression: reasoning models stream per-token, and without this each token
	// would hit the writer's immediate-flush path and reintroduce write amplification.
	it("merges consecutive reasoning tokens", () => {
		const merged = mergedStreamToken(reasoning("let me "), reasoning("think"));
		expect(merged).toEqual({
			type: MessageUpdateType.Reasoning,
			subtype: MessageReasoningUpdateType.Stream,
			token: "let me think",
		});
	});

	it("never merges reasoning into text or text into reasoning", () => {
		expect(mergedStreamToken(text("answer"), reasoning("think"))).toBeNull();
		expect(mergedStreamToken(reasoning("think"), text("answer"))).toBeNull();
	});

	it("does not merge non-stream updates", () => {
		const status: MessageUpdate = {
			type: MessageUpdateType.Status,
			status: MessageUpdateStatus.Finished,
		};
		const reasoningStatus: MessageUpdate = {
			type: MessageUpdateType.Reasoning,
			subtype: MessageReasoningUpdateType.Status,
			status: "thinking",
		};
		expect(mergedStreamToken(status, text("x"))).toBeNull();
		expect(mergedStreamToken(text("x"), status)).toBeNull();
		// A reasoning *status* is not a stream token, so it never coalesces either.
		expect(mergedStreamToken(reasoningStatus, reasoning("x"))).toBeNull();
	});

	it("returns null when there is no tail to merge into", () => {
		expect(mergedStreamToken(undefined, text("x"))).toBeNull();
		expect(mergedStreamToken(undefined, reasoning("x"))).toBeNull();
	});
});

describe("generation writer cursor", { concurrent: false }, () => {
	beforeAll(async () => {
		await ready;
	});

	afterEach(async () => {
		await Promise.all([
			collections.conversations.deleteMany({}),
			collections.generations.deleteMany({}),
			collections.generationEvents.deleteMany({}),
		]);
	});

	// A reader that opens the events after the send must not sit out the flush timer.
	it("writes a reply's first token at once", async () => {
		const conversationId = new ObjectId();
		const messageId = randomUUID();
		const writer = await createGenerationWriter({
			generationId: randomUUID(),
			conversationId,
			messageId,
			snapshot: () => ({ content: "" }),
		});
		vi.useFakeTimers();
		try {
			writer.push(text("Hel"));
		} finally {
			// No timer has run: what is written now was not held for one.
			vi.useRealTimers();
		}

		await vi.waitFor(
			async () => expect(await collections.generationEvents.countDocuments({ messageId })).toBe(1),
			{ timeout: 150, interval: 10 }
		);
		await writer.finish({ status: "completed" });
	});

	it("is not born stale when its run id was made long before", async () => {
		const conversationId = new ObjectId();
		const messageId = randomUUID();
		const generationId = randomUUID();
		const startedAt = new Date(Date.now() - 5 * 60_000);
		const before = Date.now();

		const writer = await createGenerationWriter({
			generationId,
			conversationId,
			messageId,
			startedAt,
			snapshot: () => ({ content: "" }),
		});
		await reapStaleGenerations();

		const row = await collections.generations.findOne({ generationId });
		expect(row?.status).toBe("running");
		expect(row?.startedAt).toEqual(startedAt);
		for (const stamp of [row?.lastHeartbeatAt, row?.createdAt, row?.updatedAt]) {
			expect(stamp?.getTime()).toBeGreaterThanOrEqual(before);
		}
		// Still the older of the two: a run minted since takes over, however late this one registered.
		expect(await writer.isSuperseded()).toBe(false);
		const newer = await createGenerationWriter({
			generationId: randomUUID(),
			conversationId,
			messageId,
			startedAt: new Date(startedAt.getTime() + 1000),
			snapshot: () => ({ content: "" }),
		});
		expect(await writer.isSuperseded()).toBe(true);
		await Promise.all([writer.discard(), newer.discard()]);
	});

	it("seals the event covered by a synchronously captured cursor", async () => {
		const conversationId = new ObjectId();
		const messageId = randomUUID();
		const generationId = randomUUID();
		const now = new Date();
		let content = "";

		await collections.conversations.insertOne({
			_id: conversationId,
			messages: [
				{
					id: messageId,
					from: "assistant",
					content,
					updates: [],
					createdAt: now,
					updatedAt: now,
				},
			],
			createdAt: now,
			updatedAt: now,
		} as never);

		const writer = await createGenerationWriter({
			generationId,
			conversationId,
			messageId,
			snapshot: () => ({ content }),
		});

		content += "alpha ";
		writer.push(text("alpha "));

		// This is how the POST handler snapshots on client detach: capture the
		// cursor and content synchronously, then persist them together.
		const materializedSeq = writer.currentSeq();
		const materializedContent = content;

		// A later token must not merge into the pending event already covered by
		// materializedSeq, which would make replay disagree with the captured content.
		content += "beta ";
		writer.push(text("beta "));
		await writer.finish({ status: "completed" });

		const events = await collections.generationEvents
			.find({ generationId, seq: { $lte: materializedSeq } })
			.sort({ seq: 1 })
			.toArray();
		const replayed = events
			.filter((event) => event.event.type === MessageUpdateType.Stream)
			.map((event) => (event.event.type === MessageUpdateType.Stream ? event.event.token : ""))
			.join("");

		expect(materializedSeq).toBeGreaterThan(0);
		expect(replayed).toBe(materializedContent);
	});
});

describe("a claimed run's writer", { concurrent: false }, () => {
	beforeAll(async () => {
		await ready;
	});

	it("does not save into a message that carries another run's id", async () => {
		const conversationId = new ObjectId();
		const messageId = randomUUID();
		await collections.conversations.insertOne({
			_id: conversationId,
			messages: [{ id: messageId, from: "assistant", content: "", generationId: "other" }],
		} as never);
		const writer = await createGenerationWriter({
			generationId: randomUUID(),
			conversationId,
			messageId,
			ownMessageOnly: true,
			snapshot: () => ({ content: "mine" }),
		});

		await writer.finish({ status: "completed" });

		const stored = await collections.conversations.findOne({ _id: conversationId });
		expect(stored?.messages[0].content).toBe("");
		await collections.conversations.deleteMany({});
		await collections.generations.deleteMany({});
	});
});

describe("generation writer doorbells", { concurrent: false }, () => {
	beforeAll(async () => {
		await ready;
	});

	afterEach(async () => {
		setBusForTests(undefined);
		await Promise.all([
			collections.generations.deleteMany({}),
			collections.generationEvents.deleteMany({}),
			collections.conversations.deleteMany({}),
		]);
	});

	it("rings the turn after its events are in Mongo, and the live feed when a run begins and ends", async () => {
		const bus = new Bus(null);
		setBusForTests(bus);
		const conversationId = new ObjectId();
		const messageId = randomUUID();
		const generationId = randomUUID();
		const live = vi.fn();
		const userId = new ObjectId();
		const seenAtBell: number[] = [];
		bus.subscribe(liveChannel({ userId }), live);
		bus.subscribe(turnChannel(conversationId, messageId), () => {
			void collections.generationEvents
				.countDocuments({ conversationId, messageId })
				.then((n) => seenAtBell.push(n));
		});

		const writer = await createGenerationWriter({
			generationId,
			conversationId,
			messageId,
			userId,
			snapshot: () => ({ content: "" }),
		});
		expect(live).toHaveBeenCalledTimes(1); // the run began
		writer.push(text("hi"));
		writer.currentSeq(); // flushes
		await writer.finish({ status: "completed" });
		await vi.waitFor(() => expect(seenAtBell.length).toBeGreaterThanOrEqual(2));
		expect(seenAtBell[0]).toBe(1); // rung after the insert, never before
		expect(live.mock.calls.length).toBeGreaterThanOrEqual(2); // and it ended
	});
});
