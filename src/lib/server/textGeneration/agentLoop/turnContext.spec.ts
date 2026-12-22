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
const { estimateTokens } = await import("./budgets");
const { trimPlaywrightPageText } = await import("#lib/server/browser/playwrightTrim.ts");
const { TRUNCATED_MARK } = await import("#lib/server/subAgentTranscripts/notes.ts");
const { runAgentLoop } = await import("./engine");

interface Turn {
	contextLength?: number;
	maxTokens?: number;
	/** The input tokens the provider reports, request by request; none: no usage. */
	usage?: number[];
	outputTokens?: number;
	/** The first reply's call arguments, and whether that reply is cut by the output limit. */
	args?: string;
	truncated?: boolean;
	reasoning?: string;
	/** Tool definitions the turn offers. */
	tools?: unknown[];
	forModel?(messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[];
	/** The request without tools is refused. */
	lastRefused?: boolean;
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
		if (turn.lastRefused && request.tools === undefined) {
			throw Object.assign(new Error("context length exceeded"), { status: 400 });
		}
		const calling = round < toolRounds && request.tools !== undefined;
		return (async function* () {
			if (calling && turn.reasoning) {
				yield { choices: [{ delta: { reasoning: turn.reasoning } }] };
			}
			yield {
				choices: [
					{
						delta: calling
							? {
									tool_calls: [
										{
											index: 0,
											id: "c1",
											function: { name: "read", arguments: turn.args ?? "{}" },
										},
									],
								}
							: { content: "The answer." },
						finish_reason: calling ? (turn.truncated ? "length" : "tool_calls") : "stop",
					},
				],
			};
			if (used !== undefined) {
				yield {
					choices: [],
					usage: { prompt_tokens: used, completion_tokens: turn.outputTokens ?? 10 },
				};
			}
		})();
	});
	const policy = buildTurnPolicy({
		openai: { chat: { completions: { create } } },
		completionBase: { model: "m", tools: turn.tools ?? [] },
		mayEchoReasoning: true,
		messages: [{ role: "user", content: turn.history ?? "Hi" }],
		contextLength: turn.contextLength,
		maxTokens: turn.maxTokens,
		turnStats,
		forModel: turn.forModel ?? ((messages: ChatCompletionMessageParam[]) => messages),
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
	let step = await loop.next();
	while (!step.done) step = await loop.next();
	const last = requests[requests.length - 1];
	return {
		requests: requests.length,
		result: step.value,
		/** Whether the last request was the answer without tools the limit asks for. */
		stopped:
			last.tools === undefined &&
			String(last.messages.at(-1)?.content).includes("context window is full"),
		stoppedAt: turnStats.snapshot().stoppedAt,
		sent: last.messages,
	};
}

// A window of 10,000 tokens stops at 9,500. A round's call and its result "ok" add two.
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
		await expect(run({ contextLength: WINDOW, usage: [9498] })).resolves.toMatchObject({
			requests: 2,
			stopped: true,
			stoppedAt: "context",
		});
	});

	it("goes on just below it", async () => {
		const result = await run({ contextLength: WINDOW, usage: [9497] });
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

	it("takes off the last request's estimate, so the history counts once", async () => {
		const history = "x".repeat(32_000);
		const result = await run({ contextLength: WINDOW, usage: [8100], history });
		expect(result).toMatchObject({ requests: 2, stopped: false });
	});

	it("counts the tool definitions when the provider reports no usage", async () => {
		const tools = [{ type: "function", function: { name: "r", description: "x".repeat(40_000) } }];
		expect(await run({ contextLength: WINDOW, tools })).toMatchObject({ stopped: true });
	});

	it("counts the call's arguments and the reasoning sent back", async () => {
		const turn = { contextLength: WINDOW, usage: [100] };
		const long = "x".repeat(40_000);
		expect(await run({ ...turn, args: JSON.stringify({ long }) })).toMatchObject({
			stopped: true,
		});
		expect(await run({ ...turn, reasoning: long })).toMatchObject({ stopped: true });
	});

	it("estimates names, arguments and reasoning", () => {
		const message = {
			role: "assistant" as const,
			content: null,
			reasoning_content: "r".repeat(400),
			tool_calls: [
				{
					id: "c1",
					type: "function" as const,
					function: { name: "n".repeat(40), arguments: "a".repeat(80) },
				},
			],
		};
		expect(estimateTokens([message])).toBe(130);
	});

	it("counts what is sent of a big page, not what the thread keeps", async () => {
		const page = `### Snapshot\n\`\`\`yaml\n${"- button\n".repeat(56_000)}\`\`\`\n`;
		expect(page.length).toBeGreaterThan(500_000);
		const result = await run({
			contextLength: 128_000,
			usage: [10_000],
			added: [toolResult(page)],
			history: "Hi",
			forModel: (messages) => trimPlaywrightPageText(messages, () => "browser_snapshot"),
		});
		expect(result).toMatchObject({ requests: 2, stopped: false });
	});

	it("does not count output that was thrown away, so a truncated call is retried", async () => {
		const result = await run({
			contextLength: 200_000,
			maxTokens: 98_000,
			usage: [12_000, 12_100],
			outputTokens: 98_000,
			args: '{"content":"' + "x".repeat(392_000),
			truncated: true,
		});
		expect(result).toMatchObject({ requests: 2, stopped: false, result: "completed" });
	});

	it("keeps no allowance free once the provider accepted more than the window", async () => {
		// 3,000 + 8,000 > 10,000: accepted, so the threshold is 9,500 and not 2,375.
		const turn = { contextLength: WINDOW, maxTokens: 8000 };
		expect(await run({ ...turn, usage: [3000] })).toMatchObject({ stopped: false });
		expect(await run({ ...turn, usage: [2400] })).toMatchObject({ requests: 2, stopped: false });
		// 2,000 + 8,000 fits: the reservation stands.
		const added = [toolResult("x".repeat(4_000))];
		expect(await run({ ...turn, usage: [2000], added })).toMatchObject({ stopped: true });
	});

	it("keeps the reply allowance free", async () => {
		// 95 % of 10,000 - 4,000.
		const turn = { contextLength: WINDOW, usage: [5700] };
		expect(await run({ ...turn, maxTokens: 4000 })).toMatchObject({ stopped: true });
		expect(await run(turn)).toMatchObject({ stopped: false });
	});
});

describe("a tool result too large for the window", () => {
	const big = `HEAD${"x".repeat(100_000)}TAIL`;
	const turn = { contextLength: WINDOW, usage: [1000] };

	it("is shortened for the answer, keeping head, tail and id", async () => {
		const added = [toolResult(big)];
		const { sent, result } = await run({ ...turn, added });
		expect(result).toBe("completed");
		const tool = sent.find((message) => message.role === "tool");
		expect(tool).toMatchObject({ role: "tool", tool_call_id: "c1" });
		const content = String(tool?.content);
		expect(content).toContain(TRUNCATED_MARK);
		expect(content.startsWith("HEAD")).toBe(true);
		expect(content.endsWith("TAIL")).toBe(true);
		// What is left fills the window up to the threshold, not far below it.
		expect(content.length).toBeGreaterThan(30_000);
		expect(1000 + estimateTokens(sent.slice(1))).toBeLessThanOrEqual(9_600);
	});

	it("cuts the largest first and leaves a small one whole", async () => {
		const added: ChatCompletionMessageParam[] = [
			{ role: "tool", tool_call_id: "c2", content: "small" },
			{ role: "tool", tool_call_id: "c1", content: [{ type: "text", text: big }] },
		];
		const { sent } = await run({ ...turn, added });
		const tools = sent.filter((message) => message.role === "tool");
		expect(tools).toHaveLength(2);
		expect(tools[0]).toMatchObject({ tool_call_id: "c2", content: "small" });
		expect(tools[1]).toMatchObject({ tool_call_id: "c1" });
		expect(JSON.stringify(tools[1].content)).toContain("truncated");
	});

	it("fails with the provider's error when the answer is refused all the same", async () => {
		await expect(run({ ...turn, added: [toolResult(big)], lastRefused: true })).rejects.toThrow(
			"context length exceeded"
		);
	});

	it("asks the model to write down what it needs to carry on", async () => {
		const { sent } = await run({ ...turn, added: [toolResult(big)] });
		expect(String(sent.at(-1)?.content)).toContain("Write down in this reply every finding");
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
		expect(sent.filter((message) => message.role === "tool")).toEqual([
			{ role: "tool", tool_call_id: "c1", content: "cut " },
			{
				role: "tool",
				tool_call_id: "c2",
				content: [
					{ type: "text", text: " cut" },
					{ type: "text", text: "whole \ud83d\ude00" },
				],
			},
		]);
	});
});
