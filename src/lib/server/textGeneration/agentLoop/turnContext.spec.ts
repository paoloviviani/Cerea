/**
 * What the chat turn does with what its tools add to the thread: it keeps it whole-charactered, and
 * answers without tools before the model's window overflows.
 */
import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { TurnStatsCollector } from "#lib/server/turnStats.ts";
import type { ToolExecutionEvent } from "../mcp/toolInvocation";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { buildTurnPolicy } = await import("./turnPolicy");
const { runAgentLoop } = await import("./engine");

interface Turn {
	contextLength?: number;
	maxTokens?: number;
	/** The prompt and completion tokens the provider reports, round by round; none: no usage. */
	usage?: number[];
	/** What the tool round adds to the thread. */
	added?: ChatCompletionMessageParam[];
	history?: string;
	/** Rounds with a tool call before the model answers. */
	toolRounds?: number;
	helperTokens?: number;
}

const toolResult = (content: string): ChatCompletionMessageParam => ({
	role: "tool",
	tool_call_id: "c1",
	content,
});

/** Runs one turn against a scripted model, and tells what it sent and how it ended. */
async function run(turn: Turn) {
	const { toolRounds = 1 } = turn;
	const requests: Array<{ tools?: unknown; messages: ChatCompletionMessageParam[] }> = [];
	const turnStats = new TurnStatsCollector();
	const create = vi.fn(async (request: (typeof requests)[number]) => {
		const round = requests.push(request) - 1;
		const used = turn.usage?.[round];
		const calling = round < toolRounds && request.tools !== undefined;
		return (async function* () {
			yield {
				choices: [
					{
						delta: calling
							? {
									tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: "{}" } }],
								}
							: { content: "The answer." },
						finish_reason: calling ? "tool_calls" : "stop",
					},
				],
			};
			if (used !== undefined) {
				yield { choices: [], usage: { prompt_tokens: used - 10, completion_tokens: 10 } };
			}
		})();
	});
	const policy = buildTurnPolicy({
		openai: { chat: { completions: { create } } },
		completionBase: { model: "m", tools: [] },
		messages: [{ role: "user", content: turn.history ?? "Hi" }],
		contextLength: turn.contextLength,
		maxTokens: turn.maxTokens,
		turnStats,
		forModel: (messages: ChatCompletionMessageParam[]) => messages,
		conversationId: new ObjectId(),
		checkAborted: () => false,
		providerHeader: () => undefined,
		onOutput: () => {},
		pictureState: { unavailable: false },
		builtinTools: [],
		advertisedToolNames: () => [],
		nestedAgentNames: new Set(),
		mapping: {},
		servers: [],
		approvedTools: new Set(),
		reviewRun: { calls: [], explanation: "" },
		imageStats: { bytes: 0 },
		imageTotalBytes: 0,
	} as unknown as Parameters<typeof buildTurnPolicy>[0]);
	policy.calls.tools = {
		...policy.calls.tools,
		async *run() {
			if (turn.helperTokens) turnStats.reportSubAgent({ inputTokens: turn.helperTokens });
			yield {
				type: "complete",
				summary: { toolMessages: turn.added ?? [toolResult("ok")], toolRuns: [] },
			} as unknown as ToolExecutionEvent;
		},
	};
	const loop = runAgentLoop(policy);
	while (!(await loop.next()).done);
	const last = requests[requests.length - 1];
	return {
		requests: requests.length,
		/** Whether the last request was the answer without tools the limit asks for. */
		stopped:
			last.tools === undefined &&
			String(last.messages.at(-1)?.content).includes("context window is full"),
		stoppedAt: turnStats.snapshot().stoppedAt,
		sent: last.messages,
	};
}

// A window of 10,000 tokens stops at 9,500. The tool result "ok" adds one.
const WINDOW = 10_000;
const picture: ChatCompletionMessageParam = {
	role: "user",
	content: [
		{
			type: "image_url",
			image_url: { url: `data:image/png;base64,${"A".repeat(4_000_000)}` },
		},
	],
};

describe("the turn's context limit", () => {
	it("stops at the threshold and answers", async () => {
		await expect(run({ contextLength: WINDOW, usage: [9499] })).resolves.toMatchObject({
			requests: 2,
			stopped: true,
			stoppedAt: "context",
		});
	});

	it("goes on just below it", async () => {
		const result = await run({ contextLength: WINDOW, usage: [9498] });
		expect(result).toMatchObject({ requests: 2, stopped: false, stoppedAt: undefined });
	});

	it("counts a large tool result before the next request", async () => {
		const added = [toolResult("x".repeat(40_000))];
		const result = await run({ contextLength: WINDOW, usage: [100], added });
		expect(result).toMatchObject({ requests: 2, stopped: true });
	});

	it("does not check a window it does not know", async () => {
		const added = [toolResult("x".repeat(4_000_000))];
		const result = await run({ usage: [2_000_000], added });
		expect(result).toMatchObject({ stopped: false, stoppedAt: undefined });
	});

	it("counts a picture flat, not by its base64", async () => {
		const added = [toolResult("ok"), picture];
		expect(await run({ contextLength: WINDOW, usage: [100], added })).toMatchObject({
			stopped: false,
		});
		expect(await run({ contextLength: WINDOW, usage: [8600], added })).toMatchObject({
			stopped: true,
		});
	});

	it("estimates the whole thread when the provider reports no usage", async () => {
		const history = "x".repeat(40_000);
		expect(await run({ contextLength: WINDOW, history })).toMatchObject({ stopped: true });
		expect(await run({ contextLength: WINDOW })).toMatchObject({ stopped: false });
	});

	it("reads the latest request, not the sum of them", async () => {
		const result = await run({ contextLength: WINDOW, usage: [5000, 6000], toolRounds: 2 });
		expect(result).toMatchObject({ requests: 3, stopped: false });
	});

	it("does not count what a helper used", async () => {
		const result = await run({ contextLength: WINDOW, usage: [100], helperTokens: 100_000 });
		expect(result).toMatchObject({ stopped: false });
	});

	it("keeps the reply allowance free", async () => {
		// 95 % of 10,000 - 4,000.
		const turn = { contextLength: WINDOW, usage: [5700] };
		expect(await run({ ...turn, maxTokens: 4000 })).toMatchObject({ stopped: true });
		expect(await run(turn)).toMatchObject({ stopped: false });
	});
});

describe("a tool result cut inside a character", () => {
	it("is sent without the half", async () => {
		const added: ChatCompletionMessageParam[] = [
			toolResult("cut \ud83d"),
			{
				role: "tool",
				tool_call_id: "c2",
				content: [
					{ type: "text", text: "\ude00 cut" },
					{ type: "text", text: "whole \ud83d\ude00" },
				],
			},
		];
		const { sent } = await run({ added });
		expect(sent.filter((message) => message.role === "tool").map((m) => m.content)).toEqual([
			"cut ",
			[
				{ type: "text", text: " cut" },
				{ type: "text", text: "whole \ud83d\ude00" },
			],
		]);
	});
});
