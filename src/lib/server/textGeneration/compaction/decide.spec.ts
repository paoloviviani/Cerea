import { describe, expect, it } from "vitest";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import {
	chooseCut,
	compactionBoundary,
	estimateMessage,
	IMAGE_TOKENS,
	measure,
	TOOL_OVERHEAD_TOKENS,
	usableTokens,
	failedRecently,
} from "./decide";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";

/** About `tokens` tokens of text. */
const text = (tokens: number) => "a".repeat(tokens * 3);
const user = (tokens: number): EndpointMessage => ({ from: "user", content: text(tokens) });
const answer = (tokens: number, extra: Partial<EndpointMessage> = {}): EndpointMessage => ({
	from: "assistant",
	content: text(tokens),
	...extra,
});

describe("usableTokens", () => {
	it("is the percentage of the window", () => {
		expect(usableTokens(100_000, undefined, 80)).toBe(80_000);
		expect(usableTokens(100_000, 4_096, 30)).toBe(30_000);
	});

	it("leaves room for a big reply, and never falls under a quarter of the window", () => {
		expect(usableTokens(100_000, 40_000, 80)).toBe(59_000);
		expect(usableTokens(100_000, 98_000, 80)).toBe(25_000);
	});
});

describe("estimateMessage", () => {
	it("counts text, images, tool calls and results, but not nested calls", () => {
		expect(estimateMessage(user(100))).toBe(100);
		expect(
			estimateMessage({
				from: "user",
				content: "",
				files: [{ type: "base64", name: "a.png", mime: "image/png", value: "x".repeat(900_000) }],
			})
		).toBe(IMAGE_TOKENS);
		const call = (uuid: string, parentUuid?: string) => ({
			type: MessageUpdateType.Tool as const,
			subtype: MessageToolUpdateType.Call as const,
			uuid,
			call: { name: "t", parameters: {} },
			argumentsRaw: text(10),
			...(parentUuid ? { parentUuid } : {}),
		});
		const result = (uuid: string) => ({
			type: MessageUpdateType.Tool as const,
			subtype: MessageToolUpdateType.Result as const,
			uuid,
			result: {
				status: ToolResultStatus.Success as const,
				call: { name: "t", parameters: {} },
				outputs: [{ text: text(20) }],
			},
		});
		const message: EndpointMessage = {
			from: "assistant",
			content: "",
			reasoning: text(5_000),
			updates: [{ ...call("a"), reasoning: text(4_000) }, call("n", "a"), result("n"), result("a")],
		};
		expect(estimateMessage(message)).toBe(5_030);
		expect(estimateMessage(message, false)).toBe(30);
	});

	it("counts a text file inlined, and a large one as a sample", () => {
		const file = (largeAsFile: boolean) => ({
			type: "base64" as const,
			name: "a.txt",
			mime: "text/plain",
			value: Buffer.from(text(100_000)).toString("base64"),
			...(largeAsFile ? { largeAsFile } : {}),
		});
		expect(estimateMessage({ from: "user", content: "", files: [file(false)] })).toBe(100_000);
		expect(estimateMessage({ from: "user", content: "", files: [file(true)] })).toBe(2_000);
	});
});

describe("measure", () => {
	const stats = (contextTokens: number, at: number) => ({ stats: { contextTokens, at } });

	it("takes what the provider counted, plus what came after", () => {
		const messages = [user(10), answer(10, stats(5_000, 2)), user(100)];
		expect(measure(messages)).toEqual({ tokens: 5_100, measured: true });
	});

	it("estimates when nothing was counted, with the prompt and tools added", () => {
		const messages = [user(10), answer(10), user(100)];
		expect(measure(messages, { prepromptChars: 300 })).toEqual({
			tokens: 120 + 100 + TOOL_OVERHEAD_TOKENS,
			measured: false,
		});
	});

	it("ignores a figure counted before the summary was made", () => {
		const messages = [
			user(10),
			answer(10, { compaction: { summary: text(50), at: 100 } }),
			user(10),
			// Kept from before the summary: it counted the whole history.
			answer(10, stats(90_000, 99)),
			user(10),
		];
		expect(measure(messages)).toEqual({
			tokens: 30 + 50 + TOOL_OVERHEAD_TOKENS,
			measured: false,
		});
		messages[3] = answer(10, stats(1_000, 100));
		expect(measure(messages)).toEqual({ tokens: 1_010, measured: true });
	});
});

describe("an unfinished answer", () => {
	const counted = (contextTokens: number) => ({ stats: { contextTokens, at: 2 } });

	it("is never measured when it was stopped, and its own count is the least it can be", () => {
		const messages = (own: number) => [
			user(10),
			answer(10, counted(500)),
			user(10),
			answer(20_000, { ...counted(own), interrupted: true }),
			user(10),
		];
		expect(measure(messages(600))).toEqual({
			tokens: 20_040 + TOOL_OVERHEAD_TOKENS,
			measured: false,
		});
		expect(measure(messages(90_000))).toEqual({ tokens: 90_010, measured: false });
	});

	it("counts the last round of a reply that made way: no model call has counted it", () => {
		const call = (uuid: string) => ({
			type: MessageUpdateType.Tool as const,
			subtype: MessageToolUpdateType.Call as const,
			uuid,
			call: { name: "read", parameters: {} },
		});
		const result = (uuid: string, tokens: number) => ({
			type: MessageUpdateType.Tool as const,
			subtype: MessageToolUpdateType.Result as const,
			uuid,
			result: {
				status: ToolResultStatus.Success as const,
				call: { name: "read", parameters: {} },
				outputs: [{ text: text(tokens) }],
			},
		});
		const reply = answer(0, {
			...counted(5_000),
			madeWay: true,
			updates: [
				call("a"),
				result("a", 700),
				call("b"),
				call("c"),
				result("b", 8_000),
				result("c", 2_000),
			],
		});

		expect(measure([user(10), reply, user(100)])).toEqual({ tokens: 15_100, measured: true });
	});

	it("is not measured without a figure of its own, whatever an older one says", () => {
		const messages = [user(10), answer(10, counted(500)), user(10), answer(10), user(10)];
		expect(measure(messages).measured).toBe(false);
	});

	it("is not measured when it ended in an error", () => {
		const failed = answer(20_000, {
			...counted(600),
			updates: [{ type: MessageUpdateType.Status, status: MessageUpdateStatus.Error }],
		});
		expect(measure([user(10), failed, user(10)])).toEqual({
			tokens: 20_020 + TOOL_OVERHEAD_TOKENS,
			measured: false,
		});
	});

	it("is not measured while it is being resumed", () => {
		expect(measure([user(10), answer(2_000, counted(600))]).measured).toBe(false);
	});
});

describe("failedRecently", () => {
	const turn = (n: number, extra: Partial<Message> = {}): Message[] => [
		{ id: `u${n}`, from: "user", content: "q" },
		{ id: `a${n}`, from: "assistant", content: "a", ...extra },
	];
	const failed: Partial<Message> = {
		updates: [{ type: MessageUpdateType.Compaction, status: "failed" }],
	};

	it("holds for the next answers, then lets go", () => {
		expect(failedRecently(turn(1, failed))).toBe(true);
		expect(failedRecently([...turn(1, failed), ...turn(2), ...turn(3)])).toBe(true);
		expect(failedRecently([...turn(1, failed), ...turn(2), ...turn(3), ...turn(4)])).toBe(false);
	});

	it("does not hold after a stop", () => {
		expect(failedRecently(turn(1, { ...failed, interrupted: true }))).toBe(false);
	});
});

describe("chooseCut", () => {
	const threshold = 1_000;
	const chat = [
		{ from: "system" as const, content: "s" },
		user(200),
		answer(200),
		user(200),
		answer(100),
		user(100),
	];

	it("cuts right before a user message, keeping the recent ones within a quarter", () => {
		// The last user message and the pair before it are 400 tokens: only the last is kept.
		expect(chooseCut(chat, threshold)).toBe(4);
		// With room for them, the last exchange stays too.
		expect(chooseCut(chat, 1_600)).toBe(2);
		expect(chat[chooseCut(chat, 1_600) + 1].from).toBe("user");
	});

	it("keeps the last user message even when it is huge", () => {
		expect(chooseCut([user(200), answer(200), user(5_000)], threshold)).toBe(1);
	});

	it("does not summarise again when a summary would free next to nothing", () => {
		const done = [
			user(200),
			answer(200, { compaction: { summary: "s", at: 1 } }),
			user(2_000),
		] as EndpointMessage[];
		expect(chooseCut(done, threshold)).toBe(-1);
		done.push(answer(20), user(2_000));
		// Over the threshold still, but only 2,020 tokens are new: enough.
		expect(chooseCut(done, threshold)).toBe(3);
		expect(chooseCut(done, 100_000)).toBe(-1);
	});

	it("never summarises a resumed turn", () => {
		expect(chooseCut([...chat, answer(10)], threshold)).toBe(-1);
	});

	it("does nothing without something to cover", () => {
		expect(chooseCut([{ from: "system", content: "s" }, user(5_000)], threshold)).toBe(-1);
	});
});

describe("compactionBoundary", () => {
	it("is the last summary that a user message follows", () => {
		const summary = { compaction: { summary: "s", at: 1 } };
		expect(compactionBoundary([user(1), answer(1, summary), user(1)])).toBe(1);
		expect(compactionBoundary([user(1), answer(1, summary)])).toBe(-1);
		expect(compactionBoundary([user(1), answer(1, summary), answer(1)])).toBe(-1);
		expect(compactionBoundary([user(1), answer(1), user(1)])).toBe(-1);
		const older = [user(1), answer(1, summary), user(1), answer(1, summary), answer(1)];
		expect(compactionBoundary(older)).toBe(1);
	});
});
