/**
 * A resumed turn ends after its content is saved: a reader woken by the end finds
 * the answer already stored, a park that moved the state on mid-run still stands,
 * and a failed resume still ends failed.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const script = vi.hoisted(() => ({
	async *run(): AsyncGenerator<unknown> {},
	atEnd: [] as (string | undefined)[],
	outcomes: [] as { failed: boolean; error?: string }[],
	park: false,
	onEnd: undefined as undefined | (() => void),
}));

vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: (ctx: { givenTexts?: string[] }) => {
		ctx.givenTexts?.push("");
		return script.run();
	},
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
}));
vi.mock("./turnState.ts", async (orig) => {
	const real = await orig<typeof import("./turnState.ts")>();
	return {
		...real,
		turnEnded: async (
			key: Parameters<typeof real.turnEnded>[0],
			outcome: { failed: boolean; error?: string }
		) => {
			script.outcomes.push(outcome);
			const { collections } = await import("#lib/server/database.ts");
			if (script.park) {
				await collections.turnStates.updateOne(
					{ conversationId: key.conversationId, messageId: key.messageId },
					{ $set: { status: "waiting" } }
				);
			}
			script.onEnd?.();
			const conversation = await collections.conversations.findOne({ _id: key.conversationId });
			script.atEnd.push(conversation?.messages.find((m) => m.id === key.messageId)?.content);
			return real.turnEnded(key, outcome);
		},
	};
});

import { collections, ready } from "#lib/server/database.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { sweepParkedCalls } from "./parkedSweeper";
import type { ParkedCall } from "#lib/types/ParkedCall.ts";

const conversationId = new ObjectId();

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	script.atEnd.length = 0;
	script.outcomes.length = 0;
	script.park = false;
	script.onEnd = undefined;
	await collections.parkedCalls.deleteMany({});
	await collections.turnStates.deleteMany({});
	await collections.generations.deleteMany({});
	await collections.generationEvents.deleteMany({});
	await collections.conversations.deleteMany({ _id: conversationId });
});

async function seed() {
	await collections.conversations.insertOne({
		_id: conversationId,
		model: "test/model",
		title: "parked",
		rootMessageId: "sys",
		messages: [
			{ id: "sys", from: "system", content: "", children: ["user-1"] },
			{ id: "user-1", from: "user", content: "go", ancestors: ["sys"], children: ["asst-1"] },
			{ id: "asst-1", from: "assistant", content: "", ancestors: ["sys", "user-1"], children: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const park: ParkedCall = {
		_id: new ObjectId(),
		parkedCallId: new ObjectId().toString(),
		conversationId,
		messageId: "asst-1",
		toolCallId: "call-1",
		toolUuid: "uuid-1",
		kind: "timer",
		status: "waiting",
		resumeAt: new Date(Date.now() - 1_000),
		reason: "wait",
		attempts: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	await collections.parkedCalls.insertOne(park);
}

const answer = async function* () {
	yield { type: MessageUpdateType.FinalAnswer, text: "the full answer", interrupted: false };
};
/**
 * The content a turn's save writes into its message. The writer's periodic materialise writes
 * content too; only the turn's save carries the answer's `interrupted` flag.
 */
const savedContent = (update: unknown) => {
	const set = (update as { $set?: Record<string, unknown> }).$set;
	return set && "messages.$.interrupted" in set ? set["messages.$.content"] : undefined;
};
const storedMessage = async () =>
	(await collections.conversations.findOne({ _id: conversationId }))?.messages.find(
		(m) => m.id === "asst-1"
	);

describe("a resumed turn's end follows its content", () => {
	it("a read right at the turn-end CAS already finds the whole answer", async () => {
		await seed();
		script.run = answer;

		await sweepParkedCalls();

		expect(script.atEnd).toEqual(["the full answer"]);
		expect(script.outcomes).toEqual([{ failed: false }]);
		expect((await storedMessage())?.content).toBe("the full answer");
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
	});

	it("a park mid-run leaves the park standing; the content is saved once, before the CAS", async () => {
		await seed();
		script.park = true;
		script.run = answer;
		const writes = vi.spyOn(collections.conversations, "updateOne");
		const carrying = () =>
			writes.mock.calls.filter(([, update]) => savedContent(update) === "the full answer").length;
		let atCas = -1;
		script.onEnd = () => {
			atCas = carrying();
		};

		await sweepParkedCalls();
		const total = carrying();
		writes.mockRestore();

		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("waiting");
		expect(atCas).toBe(1);
		expect(total).toBe(1);
	});

	it("a failed resume still ends failed, with its error", async () => {
		await seed();
		script.run = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "partial", interrupted: false };
			throw new Error("model fell over");
		};

		await sweepParkedCalls();

		expect(script.outcomes).toEqual([{ failed: true, error: "model fell over" }]);
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("failed");
	});

	it("a first save that rejects ends the turn failed, finishes the writer and the park leaves resuming", async () => {
		await seed();
		script.run = answer;
		const original = collections.conversations.updateOne.bind(collections.conversations);
		let rejected = 0;
		const writes = vi.spyOn(collections.conversations, "updateOne").mockImplementation(((
			filter: unknown,
			update: unknown,
			...rest: unknown[]
		) => {
			if (rejected === 0 && savedContent(update) === "the full answer") {
				rejected++;
				return Promise.reject(new Error("db down"));
			}
			return (original as (...a: unknown[]) => unknown)(filter, update, ...rest);
		}) as never);

		try {
			await sweepParkedCalls();
		} finally {
			writes.mockRestore();
		}

		expect(rejected).toBe(1);
		expect(script.outcomes).toEqual([{ failed: true, error: "The answer could not be saved." }]);
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("failed");
		// The writer was finished (not left running with a live heartbeat), as an error.
		expect((await collections.generations.findOne({ conversationId }))?.status).toBe("error");
		expect((await collections.parkedCalls.findOne({}))?.status).toBe("resumed");
	});
});

describe("a resumed turn's links", () => {
	it("are checked before the answer is saved", async () => {
		await seed();
		script.run = async function* () {
			yield {
				type: MessageUpdateType.FinalAnswer,
				text: "[i](https://site.org/invented)",
				interrupted: false,
			};
		};

		await sweepParkedCalls();

		expect((await storedMessage())?.unseenLinks).toEqual(["https://site.org/invented"]);
	});
});

describe("a turn taken over while its links are checked", () => {
	it("is not saved over the newer run", async () => {
		await seed();
		script.run = async function* () {
			yield {
				type: MessageUpdateType.FinalAnswer,
				text: "[i](https://site.org/invented)",
				interrupted: false,
			};
		};
		const read = collections.conversations.findOne.bind(collections.conversations);
		const reads = vi.spyOn(collections.conversations, "findOne").mockImplementation((async (
			filter: Parameters<typeof read>[0],
			options?: Parameters<typeof read>[1]
		) => {
			// The check's own read: a newer run takes the turn meanwhile.
			if (options?.projection && "readableAddresses" in options.projection) {
				await collections.turnStates.updateMany({}, { $set: { producerId: "newer" } });
			}
			return read(filter, options);
		}) as never);

		try {
			await sweepParkedCalls();
		} finally {
			reads.mockRestore();
		}

		expect((await storedMessage())?.unseenLinks).toBeUndefined();
	});
});
