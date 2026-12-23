import { describe, expect, it, vi } from "vitest";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageUpdateType,
	type MessageStreamUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { consumeMessageUpdates, type ConsumeContext } from "./consumeMessageUpdates";

async function* fromArray(values: MessageUpdate[]): AsyncGenerator<MessageUpdate> {
	for (const value of values) yield value;
}

function context(): ConsumeContext {
	return {
		streamingMode: "raw",
		maxUpdateTime: Number.POSITIVE_INFINITY,
		isAborted: () => false,
		onAbort: vi.fn(),
		onStreamStart: vi.fn(),
		onTitle: vi.fn(),
		onError: vi.fn(),
	};
}

function renderedText(message: Message): string {
	let cursor = 0;
	let rendered = "";
	for (const update of message.updates ?? []) {
		if (update.type !== MessageUpdateType.Stream) continue;
		const token = update.token.length > 0 ? update.token : null;
		const len = token?.length ?? update.len ?? 0;
		rendered += token ?? message.content.slice(cursor, cursor + len);
		cursor += len;
	}
	return rendered + message.content.slice(cursor);
}

describe("consumeMessageUpdates", () => {
	it("preserves a compressed stream marker when reattach appends live text", async () => {
		const prefix = "north of Greenland";
		const boundary = "'s";
		const continuation = " fractured coast";
		const message: Message = {
			id: "00000000-0000-4000-8000-000000000000",
			from: "assistant",
			content: prefix + boundary,
			updates: [
				{ type: MessageUpdateType.Stream, token: "", len: prefix.length },
				{ type: MessageUpdateType.Stream, token: "", len: boundary.length },
			],
		};

		await consumeMessageUpdates(
			fromArray([{ type: MessageUpdateType.Stream, token: continuation }]),
			message,
			context()
		);

		expect(message.content).toBe(prefix + boundary + continuation);
		expect(message.updates?.at(-1)).toEqual({
			type: MessageUpdateType.Stream,
			token: "",
			len: boundary.length + continuation.length,
		});
		expect(renderedText(message)).toBe(message.content);
	});

	it("continues merging ordinary live stream tokens", async () => {
		const message: Message = {
			id: "00000000-0000-4000-8000-000000000000",
			from: "assistant",
			content: "hello ",
			updates: [{ type: MessageUpdateType.Stream, token: "hello " }],
		};

		await consumeMessageUpdates(
			fromArray([{ type: MessageUpdateType.Stream, token: "world" }]),
			message,
			context()
		);

		expect(message.updates?.at(-1)).toEqual({
			type: MessageUpdateType.Stream,
			token: "hello world",
		} satisfies MessageStreamUpdate);
		expect(renderedText(message)).toBe("hello world");
	});
});

describe("sub-agent updates in a live view", () => {
	const state = (
		uuid: string,
		activity: string,
		status: "running" | "done" = "running"
	): MessageUpdate => ({
		type: MessageUpdateType.SubAgent,
		uuid,
		title: uuid,
		model: "m",
		status,
		activity,
		steps: [],
	});

	it("keeps one entry per sub-agent, replaced in place, so a card keeps its position", async () => {
		const message: Message = { id: "m", from: "assistant", content: "", updates: [] };
		await consumeMessageUpdates(
			fromArray([
				state("a", "searching"),
				state("b", "reading"),
				{ type: MessageUpdateType.Stream, token: "text" },
				state("a", "reading", "done"),
			]),
			message,
			context()
		);
		const kept = (message.updates ?? []).filter((u) => u.type === MessageUpdateType.SubAgent);
		expect(kept).toHaveLength(2);
		expect(message.updates?.map((u) => u.type)).toEqual([
			MessageUpdateType.SubAgent,
			MessageUpdateType.SubAgent,
			MessageUpdateType.Stream,
		]);
		expect(kept[0]).toMatchObject({ uuid: "a", status: "done" });
	});
});

describe("browse updates in a live view", () => {
	const state = (uuid: string, status: "running" | "waiting" | "done"): MessageUpdate => ({
		type: MessageUpdateType.Browse,
		uuid,
		goal: "find it",
		model: "m",
		status,
		steps: [],
	});

	it("keeps one entry per browse call, replaced in place", async () => {
		const message: Message = { id: "m", from: "assistant", content: "", updates: [] };
		await consumeMessageUpdates(
			fromArray([
				state("a", "running"),
				{ type: MessageUpdateType.Stream, token: "text" },
				state("a", "waiting"),
				state("a", "done"),
			]),
			message,
			context()
		);
		const kept = (message.updates ?? []).filter((u) => u.type === MessageUpdateType.Browse);
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatchObject({ status: "done" });
		expect(message.updates?.map((u) => u.type)).toEqual([
			MessageUpdateType.Browse,
			MessageUpdateType.Stream,
		]);
	});
});

describe("turn stats in a live view", () => {
	it("lands on the message's stats and stays out of its update log", async () => {
		const message: Message = {
			id: "00000000-0000-4000-8000-000000000001",
			from: "assistant",
			content: "",
			updates: [],
		};
		await consumeMessageUpdates(
			fromArray([
				{ type: MessageUpdateType.TurnStats, stats: { model: "A", inputTokens: 1 } },
				{ type: MessageUpdateType.TurnStats, stats: { model: "A", inputTokens: 5 } },
			]),
			message,
			context()
		);
		expect(message.stats?.inputTokens).toBe(5);
		expect(message.updates).toEqual([]);
	});
});

describe("compaction updates", () => {
	it("replaces the running state with the later one in place", async () => {
		const message: Message = { id: "a", from: "assistant", content: "", updates: [] };
		await consumeMessageUpdates(
			fromArray([
				{ type: MessageUpdateType.Compaction, status: "running" },
				{ type: MessageUpdateType.Stream, token: "hi" },
				{ type: MessageUpdateType.Compaction, status: "done", summary: "s" },
			]),
			message,
			context()
		);
		expect(message.updates).toEqual([
			{ type: MessageUpdateType.Compaction, status: "done", summary: "s" },
			{ type: MessageUpdateType.Stream, token: "hi" },
		]);
	});
});
