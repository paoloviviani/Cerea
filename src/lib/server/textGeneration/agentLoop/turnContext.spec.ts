/**
 * What the chat turn does with what its tools add to the thread: it keeps it whole-charactered, and
 * answers without tools when the model's window is full or the provider refuses it for its size.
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
const {
	answerAllowance,
	commonCap,
	estimateTokens,
	loweredTokenLimits,
	mayBeTooLarge,
	MAX_TOOL_ROUNDS,
} = await import("./budgets");
const { trimPlaywrightPageText } = await import("#lib/server/browser/playwrightTrim.ts");
const { UNTRUSTED_PICTURE_INTRO_START } = await import("../untrusted");
const { m } = await import("#lib/paraglide/messages.js");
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
	/** What the tool round adds to the thread; by round when it differs. */
	added?: ChatCompletionMessageParam[] | ChatCompletionMessageParam[][];
	/** A provider that counts its own tokens, so many characters each, and reports them. */
	counts?: number;
	/** It also refuses input and token limit over the window, not only input. */
	strict?: boolean;
	/** Requests (from 0) it refuses, with a 400 unless `refusal` says another status. */
	refused?: number[];
	refusal?: number;
	/** Token limit keys of the request base, when not `max_tokens`. */
	base?: Record<string, number>;
	/** A tool definition loaded while the first round's calls run. */
	loads?: unknown;
	/** The user stops the turn while the request without tools is under way. */
	stopOnLast?: boolean;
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

interface Request {
	tools?: unknown[];
	messages: ChatCompletionMessageParam[];
	max_tokens?: number;
	max_completion_tokens?: number;
	max_new_tokens?: number;
}

const badRequest = (status = 400) => Object.assign(new Error("bad request"), { status });

/** Runs one turn against a scripted model, and tells what it sent and how it ended. */
async function run(turn: Turn) {
	const { toolRounds = 1 } = turn;
	const requests: Request[] = [];
	const turnStats = new TurnStatsCollector();
	const tools = [...(turn.tools ?? [])];
	let stopped = false;
	let rounds = 0;
	const create = vi.fn(async (request: Request) => {
		const round = requests.push({ ...request, tools: request.tools?.slice() }) - 1;
		if (turn.stopOnLast && request.tools === undefined) stopped = true;
		if (turn.refused?.includes(round)) throw badRequest(turn.refusal);
		if (turn.lastRefused && request.tools === undefined) throw badRequest();
		let used = turn.usage?.[round];
		if (turn.counts) {
			const characters =
				(estimateTokens(request.messages) + JSON.stringify(request.tools ?? []).length / 4) * 4;
			used = Math.ceil(characters / turn.counts);
			const limit = turn.strict ? (request.max_tokens ?? request.max_completion_tokens ?? 0) : 0;
			if (used + limit > (turn.contextLength ?? Infinity)) throw badRequest();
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
	const base = turn.base ?? (turn.maxTokens ? { max_tokens: turn.maxTokens } : {});
	const policy = buildTurnPolicy({
		openai: { chat: { completions: { create } } },
		completionBase: { model: "m", tools, ...base },
		mayEchoReasoning: true,
		messages: [{ role: "user", content: turn.history ?? "Hi" }],
		contextLength: turn.contextLength,
		maxTokens: turn.maxTokens ?? turn.base?.max_completion_tokens,
		turnStats,
		forModel: turn.forModel ?? ((messages: ChatCompletionMessageParam[]) => messages),
		conversationId: new ObjectId(),
		checkAborted: () => stopped,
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
			if (turn.loads && rounds === 0) tools.push(turn.loads);
			const { added = [toolResult("ok")] } = turn;
			const byRound = Array.isArray(added[0]);
			const toolMessages = byRound
				? (added as ChatCompletionMessageParam[][])[rounds]
				: (added as ChatCompletionMessageParam[]);
			rounds += 1;
			yield {
				type: "complete",
				summary: { toolMessages, toolRuns: [] },
			} as unknown as ToolExecutionEvent;
		},
	};
	const loop = runAgentLoop(policy);
	const streamed: string[] = [];
	let step = await loop.next();
	while (!step.done) {
		const update = step.value as { token?: string };
		if (update.token) streamed.push(update.token);
		step = await loop.next();
	}
	const last = requests[requests.length - 1];
	const toolTexts = last.messages
		.filter((message) => message.role === "tool")
		.map((message) => String(message.content));
	return {
		requests: requests.length,
		all: requests,
		last,
		result: step.value,
		streamed: streamed.join(""),
		/** Whether the last request was the answer without tools the limit asks for. */
		stopped:
			last.tools === undefined &&
			String(last.messages.at(-1)?.content).includes("context window is full"),
		stoppedAt: turnStats.snapshot().stoppedAt,
		sent: last.messages,
		/** The tool results of the last request. */
		toolTexts,
	};
}

// A window of 10,000 tokens stops at 9,500. A round's call and its result "ok" add two.
const WINDOW = 10_000;
const picture: ChatCompletionMessageParam = {
	role: "user",
	content: [
		{ type: "text", text: UNTRUSTED_PICTURE_INTRO_START },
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

	it("does not keep the reply allowance free", async () => {
		const result = await run({ contextLength: WINDOW, maxTokens: 4000, usage: [9000] });
		expect(result).toMatchObject({ requests: 2, stopped: false });
	});

	it("counts the tools loaded during the turn", async () => {
		const loads = { type: "function", function: { name: "r", description: "x".repeat(40_000) } };
		const result = await run({ contextLength: WINDOW, usage: [100], loads });
		expect(result).toMatchObject({ requests: 2, stopped: true });
	});

	it("does not count twice the tools the provider counted", async () => {
		const tools = [{ type: "function", function: { name: "r", description: "x".repeat(40_000) } }];
		const result = await run({ contextLength: WINDOW, usage: [100], tools });
		expect(result).toMatchObject({ requests: 2, stopped: false });
	});

	it("compares with what was sent, not with the thread", async () => {
		const history = "x".repeat(40_000);
		const forModel = (messages: ChatCompletionMessageParam[]) =>
			messages.map((m) => (m.content === history ? { ...m, content: "Hi" } : m));
		const added = [toolResult("x".repeat(4_000))];
		const result = await run({
			contextLength: WINDOW,
			usage: [9000],
			history: history as string,
			forModel: forModel as Turn["forModel"],
			added,
		});
		expect(result).toMatchObject({ requests: 2, stopped: true });
	});
});

/** A result of about `tokens` tokens. */
const sized = (tokens: number) => toolResult("x".repeat(tokens * 4));

describe("a large reply allowance", () => {
	it("leaves a long chat its tools' results when none is asked for", async () => {
		const added = [sized(2000)];
		const result = await run({ contextLength: 200_000, usage: [185_000], added });
		expect(result).toMatchObject({ requests: 2, stopped: false });
		expect(result.toolTexts[0]).toHaveLength(8000);
	});

	const half = {
		contextLength: 200_000,
		maxTokens: 64_000,
		history: "x".repeat(520_000),
		added: [sized(8000)],
		counts: 4,
	};

	it("goes on with tools when the provider accepts it", async () => {
		const result = await run({ ...half, toolRounds: 2, added: [sized(8000)] });
		expect(result).toMatchObject({ requests: 3, stopped: false, result: "completed" });
		expect(result.all[2].tools).toBeDefined();
	});

	it("answers with the whole result and a lower limit when the provider refuses it", async () => {
		const result = await run({ ...half, strict: true });
		expect(result).toMatchObject({ requests: 3, stopped: true, result: "completed" });
		expect(result.stoppedAt).toBe("context");
		expect(result.toolTexts[0]).toHaveLength(32_000);
		expect(result.last.max_tokens).toBeLessThan(64_000);
		expect(result.last.max_tokens).toBeGreaterThan(50_000);
	});

	it.each(["max_completion_tokens", "max_new_tokens"] as const)("lowers %s", async (key) => {
		const result = await run({
			contextLength: 200_000,
			base: { [key]: 64_000 },
			maxTokens: 64_000,
			usage: [130_000],
			refused: [1],
		});
		expect(result).toMatchObject({ requests: 3, stopped: true });
		expect(result.last[key]).toBeLessThan(70_000);
		expect(result.last.max_tokens).toBeUndefined();
	});

	it("goes on when a result is small beside the window", async () => {
		const result = await run({
			contextLength: 128_000,
			maxTokens: 120_000,
			usage: [1000],
			added: [sized(30_000)],
		});
		expect(result).toMatchObject({ requests: 2, stopped: false });
	});
});

describe("a refused request", () => {
	const turn = { contextLength: WINDOW, usage: [7000] };

	it("is thrown on the turn's first request", async () => {
		const create = run({ ...turn, history: "x".repeat(36_000), refused: [0] });
		await expect(create).rejects.toThrow("bad request");
	});

	it("is thrown with no other request while the context is small", async () => {
		// A second request would be answered, and so would not throw.
		await expect(run({ ...turn, usage: [100], refused: [1] })).rejects.toThrow("bad request");
	});

	it("is answered without tools when it may be too large", async () => {
		const result = await run({ ...turn, refused: [1] });
		expect(result).toMatchObject({ requests: 3, stopped: true, result: "completed" });
	});

	it("is thrown when the refusal is not about the request, however large the context", async () => {
		const turn = { contextLength: 200_000, usage: [150_000], refused: [1], refusal: 403 };
		await expect(run(turn)).rejects.toMatchObject({ status: 403 });
	});

	it("throws the error of the answer when that is refused too", async () => {
		await expect(run({ ...turn, refused: [1, 2] })).rejects.toThrow("bad request");
	});

	it("is retried without pictures first", async () => {
		const result = await run({ ...turn, added: [toolResult("ok"), picture], refused: [1] });
		expect(result).toMatchObject({ requests: 3, stopped: false, result: "completed" });
		expect(result.last.tools).toBeDefined();
		expect(JSON.stringify(result.sent)).not.toContain("image_url");
	});

	it("is answered without tools when refused without the pictures too", async () => {
		const result = await run({ ...turn, added: [toolResult("ok"), picture], refused: [1, 2] });
		expect(result).toMatchObject({ requests: 4, stopped: true, result: "completed" });
	});

	it("is thrown when refused without the pictures and the context is small", async () => {
		const added = [toolResult("ok"), picture];
		await expect(run({ ...turn, usage: [100], added, refused: [1, 2] })).rejects.toThrow(
			"bad request"
		);
	});
});

describe("a tool result too large for the window", () => {
	const big = `HEAD${"x".repeat(100_000)}TAIL`;
	const turn = { contextLength: WINDOW, usage: [1000] };

	it("is shortened for the answer, keeping head, tail and id", async () => {
		const added = [toolResult(big)];
		const { sent, result, last } = await run({ ...turn, added, maxTokens: 8000 });
		expect(result).toBe("completed");
		const tool = sent.find((message) => message.role === "tool");
		expect(tool).toMatchObject({ role: "tool", tool_call_id: "c1" });
		const content = String(tool?.content);
		expect(content).toContain(TRUNCATED_MARK);
		expect(content.startsWith("HEAD")).toBe(true);
		expect(content.endsWith("TAIL")).toBe(true);
		// 8,750 tokens of room at 2.5 characters each.
		expect(content.length).toBeGreaterThan(18_000);
		expect(content.length).toBeLessThan(22_000);
		expect(last.max_tokens).toBeLessThanOrEqual(1100);
		expect(last.max_tokens).toBeGreaterThanOrEqual(1024);
	});

	it.each([4, 3, 2.5])(
		"is answered when the provider counts %s characters a token",
		async (counts) => {
			const added = [toolResult("x".repeat(500_000))];
			const result = await run({ contextLength: 128_000, maxTokens: 32_000, counts, added });
			expect(result).toMatchObject({ requests: 2, stopped: true, result: "completed" });
		}
	);

	it("is shortened after a refusal the estimate did not foresee", async () => {
		const added = [toolResult("x".repeat(340_000))];
		const result = await run({ contextLength: 128_000, counts: 2.5, added });
		expect(result).toMatchObject({ requests: 3, stopped: true, result: "completed" });
		expect(result.toolTexts[0].length).toBeLessThan(320_000);
	});

	it("cuts results to one cap, leaves a small one and the older rounds", async () => {
		const result = (id: string, content: string): ChatCompletionMessageParam => ({
			role: "tool",
			tool_call_id: id,
			content,
		});
		const older = result("c0", "o".repeat(20_000));
		const latest: ChatCompletionMessageParam[] = [
			result("c2", "small"),
			result("c3", "a".repeat(50_000)),
			{ role: "tool", tool_call_id: "c4", content: [{ type: "text", text: "b".repeat(20_000) }] },
		];
		const { sent } = await run({ ...turn, toolRounds: 2, added: [[older], latest] });
		const tools = sent.filter((message) => message.role === "tool");
		expect(tools.map((m) => (m as { tool_call_id: string }).tool_call_id)).toEqual([
			"c0",
			"c2",
			"c3",
			"c4",
		]);
		expect(tools[0].content).toBe(older.content);
		expect(tools[1].content).toBe("small");
		const big = String(tools[2].content);
		const parts = tools[3].content as Array<{ type: string; text: string }>;
		expect(parts[0].text).toContain(TRUNCATED_MARK);
		expect(big.length).toBe(parts[0].text.length);
	});

	it("fails with the provider's error when the answer is refused all the same", async () => {
		await expect(run({ ...turn, added: [toolResult(big)], lastRefused: true })).rejects.toThrow(
			"bad request"
		);
	});

	it("ends as stopped when the user stops during that answer", async () => {
		const added = [toolResult(big)];
		const result = await run({ ...turn, added, lastRefused: true, stopOnLast: true });
		expect(result.result).toBe("aborted");
	});

	it("asks the model to write down what it needs to carry on", async () => {
		const { sent } = await run({ ...turn, added: [toolResult(big)] });
		expect(String(sent.at(-1)?.content)).toContain("Write down in this reply every finding");
	});
});

describe("the other limits", () => {
	it("cut nothing, lower nothing and keep the canned text", async () => {
		const added = [toolResult("x".repeat(400))];
		const result = await run({
			toolRounds: MAX_TOOL_ROUNDS,
			contextLength: 1_000_000,
			maxTokens: 999_000,
			added,
			lastRefused: true,
		});
		expect(result).toMatchObject({ result: "exhausted", stoppedAt: "rounds" });
		expect(result.streamed).toContain(m["chat.no_answer"]());
		expect(result.last.max_tokens).toBe(999_000);
		expect(result.toolTexts.at(-1)).toHaveLength(400);
	});
});

describe("the arithmetic", () => {
	it("keeps at most 4,096 tokens for the answer", () => {
		expect([answerAllowance(8000), answerAllowance(200_000)]).toEqual([1000, 4096]);
	});

	it("takes a refusal for size from 60 % of the window, or with the limit over it", () => {
		expect(mayBeTooLarge(599, undefined, 1000)).toBe(false);
		expect(mayBeTooLarge(600, undefined, 1000)).toBe(true);
		expect(mayBeTooLarge(100, 901, 1000)).toBe(true);
		expect(mayBeTooLarge(100, 900, 1000)).toBe(false);
	});

	it("finds the largest common cap", () => {
		expect(commonCap([10, 500, 900], 810, 100, 0)).toBe(400);
		expect(commonCap([10, 500, 900], 850, 100, 20)).toBe(400);
		expect(commonCap([500, 900], 10, 200, 0)).toBe(200);
	});

	it("lowers only the limits there are, and never raises one", () => {
		const base = { max_tokens: 5000, max_new_tokens: 100, temperature: 1 };
		expect(loweredTokenLimits(base, 7000, 10_000)).toEqual({
			max_tokens: 2744,
			max_new_tokens: 100,
		});
		expect(loweredTokenLimits(base, 20_000, 10_000).max_tokens).toBe(1024);
		expect(loweredTokenLimits({}, 1, 10_000)).toEqual({});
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
