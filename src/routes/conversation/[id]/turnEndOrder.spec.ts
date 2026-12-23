/**
 * The turn's end is written after its content. A reader woken by the end (a page
 * load, the bell) must find the answer already saved: in the other order, a read
 * in the gap saw an empty message the turn state already called finished.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({ isUnlistedForUsers: () => false }));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: () => ({}),
	isSelectableModel: async () => true,
	resolveConversationModel: async () => ({
		model: { id: "m", preprompt: "", getEndpoint: async () => ({}) },
	}),
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));

const script = vi.hoisted(() => ({
	async *run(): AsyncGenerator<unknown> {},
	/** What a reader finds in the stored message at the instant the turn-end CAS runs. */
	atEnd: [] as { content: string | undefined }[],
	outcomes: [] as { failed: boolean }[],
	parkFirst: false,
	onEnd: undefined as undefined | (() => void),
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: () => script.run(),
}));

vi.mock("#lib/server/generation/turnState.ts", async (orig) => {
	const real = await orig<typeof import("#lib/server/generation/turnState.ts")>();
	return {
		...real,
		turnEnded: async (key: Parameters<typeof real.turnEnded>[0], outcome: { failed: boolean }) => {
			script.outcomes.push({ failed: outcome.failed });
			const { collections } = await import("#lib/server/database.ts");
			if (script.parkFirst) {
				// A park written mid-run: the CAS below must miss and the park stand.
				await collections.turnStates.updateOne(
					{ conversationId: key.conversationId, messageId: key.messageId },
					{ $set: { status: "waiting" } }
				);
			}
			script.onEnd?.();
			const conversation = await collections.conversations.findOne({ _id: key.conversationId });
			const stored = conversation?.messages.find((m) => m.id === key.messageId);
			script.atEnd.push({ content: stored?.content });
			return real.turnEnded(key, outcome);
		},
	};
});

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { POST } from "./+server";
import { POST as stopGenerating } from "./stop-generating/+server";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	script.atEnd.length = 0;
	script.outcomes.length = 0;
	script.parkFirst = false;
	script.onEnd = undefined;
	await cleanupTestData();
	await Promise.all([
		collections.generations.deleteMany({}),
		collections.generationEvents.deleteMany({}),
		collections.turnStates.deleteMany({}),
		collections.parkedCalls.deleteMany({}),
	]);
});

const t = new Date();
const base = { createdAt: t, updatedAt: t };
const U = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const NU = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function run(sessionId: string, onId?: (id: ObjectId) => void) {
	const _id = new ObjectId();
	onId?.(_id);
	await collections.conversations.insertOne({
		_id,
		title: "New Chat",
		rootMessageId: U,
		model: "m",
		messages: [
			{ ...base, id: U, from: "user", content: "hi", ancestors: [], children: [A] },
			{ ...base, id: A, from: "assistant", content: "hello", ancestors: [U], children: [] },
		],
		createdAt: t,
		updatedAt: t,
		sessionId,
	} as never);
	const id = _id.toString();
	const form = new FormData();
	form.append(
		"data",
		JSON.stringify({ inputs: "next", id: A, userMessageId: NU, assistantMessageId: NA })
	);
	const response = await POST({
		locals: { sessionId },
		params: { id },
		getClientAddress: () => "127.0.0.1",
		request: new Request("http://localhost/conversation/" + id, { method: "POST", body: form }),
	} as never);
	const reader = response.body?.getReader();
	while (reader && !(await reader.read()).done);
	return _id;
}

/**
 * The content a turn's save writes into its message. The writer's periodic materialise writes
 * content too; only the turn's save carries the answer's `interrupted` flag.
 */
const savedContent = (update: unknown) => {
	const set = (update as { $set?: Record<string, unknown> }).$set;
	return set && "messages.$.interrupted" in set ? set["messages.$.content"] : undefined;
};

const stored = async (_id: ObjectId) =>
	(await collections.conversations.findOne({ _id }))?.messages.find((m) => m.id === NA);

describe("the turn's end follows its content", () => {
	it("a read right at the turn-end CAS already finds the whole answer", async () => {
		script.run = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "the full answer", interrupted: false };
		};
		const _id = await run("order-1");

		expect(script.atEnd).toEqual([{ content: "the full answer" }]);
		expect((await stored(_id))?.content).toBe("the full answer");
		const state = await collections.turnStates.findOne({ conversationId: _id });
		expect(state?.status).toBe("done");
	});

	it("a failed turn still ends failed", async () => {
		script.run = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "partial", interrupted: false };
			throw new Error("model fell over");
		};
		const _id = await run("order-2");

		expect(script.outcomes).toEqual([{ failed: true }]);
		const state = await collections.turnStates.findOne({ conversationId: _id });
		expect(state?.status).toBe("failed");
	});

	it("a park mid-run leaves the park standing and writes nothing after the missed CAS", async () => {
		script.parkFirst = true;
		script.run = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "before the park", interrupted: false };
		};
		const carrying = (calls: unknown[][], _id: ObjectId) =>
			calls.filter(([filter, update]) => {
				const target = filter as { _id: unknown; "messages.id"?: unknown };
				return (
					String(target._id) === String(_id) &&
					target["messages.id"] === NA &&
					savedContent(update) === "before the park"
				);
			}).length;
		const writes = vi.spyOn(collections.conversations, "updateOne");
		let atCas = -1;
		script.onEnd = () => {
			atCas = carrying(writes.mock.calls, convId);
		};
		let convId = new ObjectId();
		convId = await run("order-3", (id) => (convId = id));
		const total = carrying(writes.mock.calls, convId);
		writes.mockRestore();

		const state = await collections.turnStates.findOne({ conversationId: convId });
		expect(state?.status).toBe("waiting");
		expect((await stored(convId))?.content).toBe("before the park");
		// The answer was saved before the CAS, and the miss added no second save.
		expect(atCas).toBeGreaterThanOrEqual(1);
		expect(total).toBe(atCas);
	});

	it("a Stop leaves nothing the turn had asked for open, and its helper's card says stopped", async () => {
		let conversationId = new ObjectId();
		script.run = async function* () {
			yield {
				type: MessageUpdateType.SubAgent,
				uuid: "d1",
				title: "A job",
				model: "m",
				status: "waiting",
				steps: [],
			};
			await stopGenerating({
				params: { id: conversationId.toString() },
				locals: { sessionId: "order-5" },
				request: new Request("http://localhost", { method: "POST" }),
			} as never);
			// Asked after the stop's own pass, as a helper does that has not seen it yet.
			const state = await collections.turnStates.findOne({ conversationId });
			const ask = (elicitationId: string, generationId?: string) => ({
				_id: new ObjectId(),
				elicitationId,
				conversationId,
				generationId,
				status: "pending",
				request: {},
				pending: { kind: "tool-approval", messageId: NA },
				createdAt: t,
				updatedAt: t,
			});
			await collections.mcpElicitations.insertMany([
				ask("mine", state?.producerId),
				ask("a-newer-turns", "another-generation"),
			] as never);
			const helper = (runId: string, generationId?: string) => ({
				_id: new ObjectId(),
				runId,
				conversationId,
				messageId: NA,
				generationId,
				toolUuid: runId,
				status: "waiting",
				card: { title: "A job", model: "m", steps: [] },
				createdAt: t,
				updatedAt: t,
			});
			await collections.subAgentRuns.insertMany([
				helper("mine", state?.producerId),
				helper("a-newer-turns", "another-generation"),
			] as never);
			await collections.turnStates.updateOne(
				{ conversationId },
				{ $set: { status: "awaiting_input" } }
			);
		};
		conversationId = await run("order-5", (id) => (conversationId = id));

		const statusOf = async (elicitationId: string) =>
			(await collections.mcpElicitations.findOne({ conversationId, elicitationId }))?.status;
		const runStatus = async (runId: string) =>
			(await collections.subAgentRuns.findOne({ conversationId, runId }))?.status;
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
		expect(await statusOf("mine")).toBe("resolved");
		expect(await runStatus("mine")).toBe("abandoned");
		// Only what this run asked: a newer turn's are its own.
		expect(await statusOf("a-newer-turns")).toBe("pending");
		expect(await runStatus("a-newer-turns")).toBe("waiting");
		expect((await stored(conversationId))?.updates).toContainEqual(
			expect.objectContaining({ type: MessageUpdateType.SubAgent, uuid: "d1", status: "stopped" })
		);
		await collections.mcpElicitations.deleteMany({ conversationId });
		await collections.subAgentRuns.deleteMany({ conversationId });
	});

	it("a first save that rejects ends the turn failed, never done, and still finishes the writer", async () => {
		script.run = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "unsaved answer", interrupted: false };
		};
		const original = collections.conversations.updateOne.bind(collections.conversations);
		let rejected = 0;
		const writes = vi.spyOn(collections.conversations, "updateOne").mockImplementation(((
			filter: unknown,
			update: unknown,
			...rest: unknown[]
		) => {
			if (rejected === 0 && savedContent(update) === "unsaved answer") {
				rejected++;
				return Promise.reject(new Error("db down"));
			}
			return (original as (...a: unknown[]) => unknown)(filter, update, ...rest);
		}) as never);
		let _id: ObjectId;
		try {
			_id = await run("order-4");
		} finally {
			writes.mockRestore();
		}

		expect(rejected).toBe(1);
		expect(script.outcomes).toEqual([{ failed: true }]);
		const state = await collections.turnStates.findOne({ conversationId: _id });
		expect(state?.status).toBe("failed");
		// The writer was finished (not left running with a live heartbeat), as an error.
		expect((await collections.generations.findOne({ conversationId: _id }))?.status).toBe("error");
	});
});
