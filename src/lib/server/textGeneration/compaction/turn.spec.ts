/**
 * A long chat through `textGeneration`: the summary is made once, stored, and applied to the
 * answer's request and to later turns. The model is a fake endpoint; the tool flow is off.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import type { Endpoint, EndpointParameters } from "#lib/server/endpoints/endpoints.ts";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { TextGenerationContext } from "../types";
import { prepareMessagesWithFiles } from "../utils/prepareFiles";

const mocks = vi.hoisted(() => ({ runMcpFlow: vi.fn() }));
vi.mock("../mcp/runMcpFlow", () => ({ runMcpFlow: mocks.runMcpFlow }));
vi.mock("../title", () => ({
	// eslint-disable-next-line require-yield
	async *generateTitleForConversation() {
		return undefined;
	},
}));

const { textGeneration } = await import("../index");

beforeAll(async () => {
	await ready;
}, 30000);

const summaryCalls: EndpointParameters[] = [];
const requests: string[] = [];
let summaryFails = false;
let reviewed: unknown;
let lastFits: unknown;

const endpoint: Endpoint = async (params) => {
	const summary = params.preprompt?.startsWith("You write notes");
	let text = "the answer";
	if (summary) {
		summaryCalls.push(params);
		if (summaryFails) throw new Error("refused");
		text = "THE NOTES";
	} else {
		const sent = await prepareMessagesWithFiles(params.messages, (() => {}) as never, false, {});
		requests.push(JSON.stringify(sent));
	}
	return (async function* () {
		yield { token: { id: 0, logprob: 0, special: true, text: "" }, generated_text: text };
	})();
};

beforeEach(() => {
	summaryCalls.length = 0;
	requests.length = 0;
	summaryFails = false;
	mocks.runMcpFlow.mockReset();
	mocks.runMcpFlow.mockImplementation(async function* (args: {
		reviewMessages: unknown;
		historyFits: boolean;
	}) {
		reviewed = args.reviewMessages;
		lastFits = args.historyFits;
		return "not_applicable";
	});
});

function branch(): Message[] {
	const filler = (mark: string) => `${mark} ${"w".repeat(6_000)}`;
	return [
		{ id: "u1", from: "user", content: filler("OLD-QUESTION") },
		{ id: "a1", from: "assistant", content: filler("OLD-ANSWER") },
		{ id: "u2", from: "user", content: "NEW QUESTION" },
	];
}

async function conversation(messages: Message[]) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		messages,
		rootMessageId: messages[0].id,
		title: "t",
		model: "m",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

async function turn(id: ObjectId, window: number | null = 8_000) {
	const conv = await collections.conversations.findOne({ _id: id });
	if (!conv) throw new Error("no conversation");
	const ctx = {
		model: {
			id: "m",
			name: "m",
			contextLength: window ?? undefined,
			parameters: { max_tokens: 500 },
		},
		endpoint,
		conv,
		messages: conv.messages,
		promptedAt: new Date(),
		abortController: new AbortController(),
		locals: undefined,
		messageId: "answer",
	} as unknown as TextGenerationContext;
	const updates: MessageUpdate[] = [];
	for await (const update of textGeneration(ctx)) {
		if (update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive)
			continue;
		updates.push(update);
	}
	return updates;
}

const compactionUpdates = (updates: MessageUpdate[]) =>
	updates.filter((u) => u.type === MessageUpdateType.Compaction);
const stored = async (id: ObjectId) =>
	(await collections.conversations.findOne({ _id: id }))?.messages ?? [];

describe("a long chat", () => {
	it("is summarised once, and the answer's request carries the summary, not the old text", async () => {
		const id = await conversation(branch());
		const updates = await turn(id);
		expect(summaryCalls).toHaveLength(1);
		expect(summaryCalls[0].messages[0].content).toContain("OLD-QUESTION");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("THE NOTES");
		expect(requests[0]).toContain("NEW QUESTION");
		expect(requests[0]).not.toContain("OLD-QUESTION");
		expect(requests[0]).not.toContain("OLD-ANSWER");
		expect(compactionUpdates(updates)).toEqual([
			{ type: MessageUpdateType.Compaction, status: "running" },
			{ type: MessageUpdateType.Compaction, status: "done", summary: "THE NOTES" },
		]);
		expect((await stored(id)).map((m) => m.compaction?.summary)).toEqual([
			undefined,
			"THE NOTES",
			undefined,
		]);
		// The reviewer still reads the whole history.
		expect(JSON.stringify(reviewed)).toContain("OLD-QUESTION");

		// A retry of the answer, then the next turn: the stored summary is used.
		await turn(id);
		await collections.conversations.updateOne({ _id: id }, {
			$push: {
				messages: {
					$each: [
						{ id: "a2", from: "assistant", content: "the answer" },
						{ id: "u3", from: "user", content: "AND THEN" },
					],
				},
			},
		} as never);
		const next = await turn(id);
		expect(summaryCalls).toHaveLength(1);
		expect(compactionUpdates(next)).toEqual([]);
		expect(requests[2]).toContain("THE NOTES");
		expect(requests[2]).not.toContain("OLD-QUESTION");
	});

	it("lists the files of the covered messages, and carries them into the next summary", async () => {
		const messages = branch();
		messages[0].files = [
			{
				type: "hash",
				name: "report.txt",
				mime: "text/plain",
				value: "x",
				withheld: { rule: "r" },
			},
		];
		messages[1].compaction = undefined;
		const id = await conversation(messages);
		const updates = await turn(id);
		expect(compactionUpdates(updates).at(-1)).toMatchObject({
			summary: "THE NOTES\n\nFiles attached in the covered messages: report.txt",
		});
		expect((await stored(id))[1].compaction?.files).toEqual(["report.txt"]);
		await collections.conversations.updateOne({ _id: id }, {
			$push: {
				messages: {
					$each: [
						{ id: "a2", from: "assistant", content: "w".repeat(9_000) },
						{ id: "u3", from: "user", content: "AND THEN" },
					],
				},
			},
		} as never);
		await turn(id);
		expect(summaryCalls).toHaveLength(2);
		expect(summaryCalls[1].messages[0].content).toContain("THE NOTES");
		expect((await stored(id))[3].compaction?.files).toEqual(["report.txt"]);
	});

	it("still answers, with the whole history, when the summary call fails", async () => {
		summaryFails = true;
		const id = await conversation(branch());
		const updates = await turn(id);
		expect(compactionUpdates(updates).map((u) => u.status)).toEqual(["running", "failed"]);
		expect(requests[0]).toContain("OLD-QUESTION");
		expect(updates.some((u) => u.type === MessageUpdateType.FinalAnswer)).toBe(true);
		expect((await stored(id)).some((m) => m.compaction)).toBe(false);
	});

	it("does not try again right after a failed summary", async () => {
		const messages = branch();
		messages[1].updates = [{ type: MessageUpdateType.Compaction, status: "failed" }];
		const updates = await turn(await conversation(messages));
		expect(summaryCalls).toHaveLength(0);
		expect(compactionUpdates(updates)).toHaveLength(0);
	});

	it("is left alone when the model reports no window", async () => {
		const id = await conversation(branch());
		await turn(id, null);
		expect(summaryCalls).toHaveLength(0);
	});

	it("tells the tool flow the history fits only when the provider measured it", async () => {
		const messages = branch();
		const id = await conversation(messages);
		await turn(id, 1_000_000);
		expect(lastFits).toBe(false);
		messages[1].stats = { contextTokens: 100, at: 1 };
		await turn(await conversation(messages), 1_000_000);
		expect(lastFits).toBe(true);
	});
});
