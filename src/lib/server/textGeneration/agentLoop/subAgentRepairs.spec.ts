/**
 * The repairs a sub-agent shares with the chat turn: a tool call cut off by the output limit, and a
 * call written as text (and the answer kept while it is asked for again). The real loop and tool executor over a scripted model.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAI } from "openai";

const callMcpTool = vi.fn(async () => ({ text: "done", isError: false, content: [] }));
vi.mock("#lib/server/database.ts", () => ({
	collections: { nestedAgentCalls: { insertMany: () => Promise.resolve({}) } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool,
	getMcpToolTimeoutMs: () => 5_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy({}, { get: (_t, key) => (key === "getSaved" ? () => undefined : undefined) }),
}));

const { THINK_OPEN, THINK_CLOSE } = await import("#lib/utils/thinkTags.ts");
const { runNestedAgent } = await import("../builtinTools/nestedAgent");
const { LOAD_TOOLS_TOOL_NAME } = await import("../builtinTools/loadToolsTool");
import type { NestedAgentDeps, NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { BuiltinTool } from "../builtinTools/types";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";

type Call = { name?: string; args?: string };
type Reply = {
	content?: string;
	calls?: Call[];
	finish?: string;
	fail?: { status: number; message?: string; code?: string };
	/** Run as the request is answered. */
	before?(): void;
};
type Req = {
	messages: Array<{ role: string; content?: string | null; tool_call_id?: string }>;
	tools?: Array<{ function: { name: string } }>;
};

function upstream(script: Reply[]) {
	const requests: Req[] = [];
	const create = vi.fn(async (req: Req) => {
		requests.push({ ...req, tools: req.tools ? [...req.tools] : undefined });
		const n = requests.length;
		const reply = script[Math.min(n - 1, script.length - 1)];
		reply.before?.();
		if (reply.fail) {
			const { status, message = "upstream broke", code } = reply.fail;
			throw Object.assign(new Error(message), {
				status,
				code,
				headers: new Headers({ "retry-after-ms": "1" }),
			});
		}
		return {
			choices: [
				{
					finish_reason: reply.finish ?? (reply.calls ? "tool_calls" : "stop"),
					message: {
						content: reply.content ?? null,
						tool_calls: reply.calls?.map((call, i) => ({
							id: `c${n}_${i}`,
							type: "function",
							function: { name: call.name, arguments: call.args ?? "{}" },
						})),
					},
				},
			],
			usage: { total_tokens: 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

const good: Call = { name: "web_search", args: '{"q":"a"}' };
const broken: Call = { name: "web_search", args: '{"q":"a' };
const cut = (...calls: Call[]): Reply => ({ calls, finish: "length" });
const done: Reply = { content: "the answer" };
const LEAK = '<web_search>{"q":"a"}</web_search>';

const searched = vi.fn(async () => ({ resultText: "found" }));
const builtin = (name: string, extra: Partial<BuiltinTool> = {}): BuiltinTool => ({
	name,
	definition: {
		type: "function",
		function: { name, description: name, parameters: { type: "object" } },
	},
	execute: searched,
	...extra,
});
const mcpTool = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object", properties: {} } },
});

function deps(openai: OpenAI, extra: Partial<NestedAgentDeps> = {}): NestedAgentDeps {
	return {
		openai,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: {},
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		mcpTools: [mcpTool("srv_do")],
		hostBuiltinTools: [builtin("web_search")],
		toolApproval: { policy: "always-allow", approvedTools: new Set() },
		...extra,
	};
}

function spec(extra: Partial<NestedAgentSpec> = {}): NestedAgentSpec {
	return {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "system",
		task: "the brief",
		allowedTools: new Set(["web_search", "srv_do"]),
		maxIterations: 8,
		truncateOutput: (text) => text,
		stop: {
			contextWarn: "warn",
			contextMax: "ctx-max",
			iterationLimit: "iteration-limit",
			repetition: "repetition",
		},
		failure: {
			noTools: "no tools",
			contextMax: "context",
			iterationLimit: "iterations",
			noSummary: "no summary",
			rateLimited: "rate",
		},
		progress: { start: "start", done: "done" },
		...extra,
	};
}

const run = (script: Reply[], extra: Partial<NestedAgentSpec> = {}, ctx: object = {}) => {
	const model = upstream(script);
	return runNestedAgent(spec(extra), ctx as never, deps(model.openai)).then((result) => ({
		result,
		requests: model.requests,
	}));
};
const said = (request: Req) => request.messages.map((m) => m.content ?? "").join("\n");
const times = (request: Req, part: string) => said(request).split(part).length - 1;
const CUT_NUDGE = "hit the output limit before the tool call was complete";
const LEAK_NUDGE = "wrote a tool call as text markup";

beforeEach(() => {
	searched.mockClear();
	callMcpTool.mockClear();
});

describe("a tool call cut off by the output limit", () => {
	it("is asked for again, without running the broken one", async () => {
		const { result, requests } = await run([cut(broken), { calls: [good] }, done]);
		expect(result).toEqual({ resultText: "the answer" });
		expect(searched).toHaveBeenCalledTimes(1);
		const nudge = requests[1].messages.at(-1)?.content ?? "";
		expect(nudge).toContain(CUT_NUDGE);
		expect(nudge).toContain("or say in your answer that it is too large to send.");
		expect(nudge).not.toContain("$file");
		expect(nudge).not.toContain("tell the user");
		expect(requests[1].messages.some((m) => m.role === "tool")).toBe(false);
	});

	it("is handed on after two retries, and the run goes on", async () => {
		const { result, requests } = await run([cut(broken), cut(broken), cut(broken), done]);
		expect(result).toEqual({ resultText: "the answer" });
		expect(requests).toHaveLength(4);
		expect(times(requests[3], CUT_NUDGE)).toBe(2);
		expect(requests[3].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c3_0" });
		expect(requests[3].messages.at(-1)?.content).toMatch(/^Error: /);
		expect(searched).not.toHaveBeenCalled();
	});

	it("is not judged for markup once it is handed on", async () => {
		const third = { ...cut(broken), content: LEAK };
		const { requests } = await run([cut(broken), cut(broken), third, done]);
		expect(times(requests[3], LEAK_NUDGE)).toBe(0);
		expect(requests[3].messages.at(-1)).toMatchObject({ role: "tool" });
	});

	it("leaves a complete call that ended on the limit to run", async () => {
		const { requests } = await run([cut(good), done]);
		expect(searched).toHaveBeenCalledTimes(1);
		expect(times(requests[1], CUT_NUDGE)).toBe(0);
	});

	it("asks again for all the calls when one of several is broken", async () => {
		const { requests } = await run([cut(good, broken), { calls: [good] }, done]);
		expect(times(requests[1], CUT_NUDGE)).toBe(1);
		expect(searched).toHaveBeenCalledTimes(1);
	});

	it("counts a call that never got its name as cut", async () => {
		const { requests } = await run([cut({ args: "{}" }), done]);
		expect(times(requests[1], CUT_NUDGE)).toBe(1);
	});

	it("does not count the discarded calls against the call limit", async () => {
		const { requests } = await run([cut(broken), { calls: [good] }, done], { maxCalls: 1 });
		expect(searched).toHaveBeenCalledTimes(1);
		expect(times(requests[1], CUT_NUDGE)).toBe(1);
	});

	it("spends rounds, so the round limit still ends the run", async () => {
		const { result, requests } = await run([cut(broken), cut(broken), done], { maxIterations: 2 });
		expect(result).toEqual({ resultText: "the answer" });
		expect(requests).toHaveLength(3);
		expect(requests[2].tools).toBeUndefined();
	});
});

describe("a tool call written as text", () => {
	it("is asked for again", async () => {
		const { result, requests } = await run([{ content: LEAK }, { calls: [good] }, done]);
		expect(result).toEqual({ resultText: "the answer" });
		expect(searched).toHaveBeenCalledTimes(1);
		const nudge = requests[1].messages.at(-1)?.content ?? "";
		expect(nudge).toContain("<web_search> tags");
		expect(nudge).toContain("your answer would have been that broken markup");
		expect(nudge).not.toContain("the user");
		expect(nudge).toContain(
			"If that text was a quotation, not a call, send your full answer again.]"
		);
	});

	it("is returned as it is the second time", async () => {
		const { result, requests } = await run([{ content: LEAK }]);
		expect(result).toEqual({ resultText: LEAK });
		expect(requests).toHaveLength(2);
	});

	it("is found by its closing tags when the name is gone", async () => {
		const tail = "q</arg_key><arg_value>a</arg_value></tool_call>";
		const { requests } = await run([{ content: tail }, done]);
		expect(times(requests[1], LEAK_NUDGE)).toBe(1);
	});

	it.each([
		"Use the web_search tool to look it up.",
		"A feed looks like <item><title>x</title></item>.",
		"The output sits in <web_search_results> tags.",
		"Close it with </tool_call>.",
		`Write it like this:\n\`\`\`xml\n${LEAK}\n\`\`\`\nThat is all.`,
		"Start with `<web_search>` and end with `</tool_call>`.",
		`A block that is never closed:\n\`\`\`\n${LEAK}`,
	])("is not seen in %s", async (content) => {
		const { result, requests } = await run([{ content }]);
		expect(result).toEqual({ resultText: content });
		expect(requests).toHaveLength(1);
	});

	it("is asked for again when it sits outside the code", async () => {
		const content = `\`\`\`\nan example\n\`\`\`\nand \`a span\`\n${LEAK}`;
		const { requests } = await run([{ content }, done]);
		expect(times(requests[1], LEAK_NUDGE)).toBe(1);
	});

	it("is first asked to finish when the reply was also cut", async () => {
		const { requests } = await run([{ content: LEAK, finish: "length" }, done]);
		expect(times(requests[1], "Continue: finish the step")).toBe(1);
		expect(times(requests[1], LEAK_NUDGE)).toBe(0);
	});

	it("is still asked for once the cut retries are spent", async () => {
		const half: Reply = { content: LEAK, finish: "length" };
		const { requests } = await run([half, half, half, done]);
		expect(times(requests[3], LEAK_NUDGE)).toBe(1);
	});

	it("means nothing for a tool that was withdrawn", async () => {
		let used = false;
		const model = upstream([{ calls: [{ name: "one_shot" }] }, { content: "<one_shot>" }]);
		const oneShot = builtin("one_shot", {
			execute: async () => {
				used = true;
				return { resultText: "once" };
			},
			usedUp: () => used,
		});
		const result = await runNestedAgent(
			spec({ allowedTools: new Set(["one_shot", "web_search"]) }),
			{} as never,
			deps(model.openai, { hostBuiltinTools: [oneShot, builtin("web_search")] })
		);
		expect(result).toEqual({ resultText: "<one_shot>" });
		expect(model.requests).toHaveLength(2);
	});

	it("is not asked for when no tool is left to call", async () => {
		let used = false;
		const content = "x</arg_value></tool_call>";
		const model = upstream([{ calls: [{ name: "one_shot" }] }, { content }]);
		const oneShot = builtin("one_shot", {
			execute: async () => {
				used = true;
				return { resultText: "once" };
			},
			usedUp: () => used,
		});
		const result = await runNestedAgent(
			spec({ allowedTools: new Set(["one_shot"]) }),
			{} as never,
			deps(model.openai, { hostBuiltinTools: [oneShot] })
		);
		expect(result).toEqual({ resultText: content });
		expect(model.requests).toHaveLength(2);
	});

	it("is seen for a tool loaded during the run", async () => {
		const connectors = { version: 0 };
		const model = upstream([
			{ calls: [{ name: LOAD_TOOLS_TOOL_NAME }] },
			{ content: "<srv_late></srv_late>" },
			done,
		]);
		const given = deps(model.openai, { connectors: connectors as never });
		given.hostBuiltinTools = [
			builtin(LOAD_TOOLS_TOOL_NAME, {
				execute: async () => {
					given.mcpTools.push(mcpTool("srv_late"));
					connectors.version += 1;
					return { resultText: "loaded" };
				},
			}),
		];
		await runNestedAgent(
			spec({ allowedTools: new Set([LOAD_TOOLS_TOOL_NAME]) }),
			{} as never,
			given
		);
		expect(times(model.requests[2], LEAK_NUDGE)).toBe(1);
	});
});

describe("the answer that was asked for again", () => {
	const first: Reply = { content: `The syntax is ${LEAK}` };
	const kept = { resultText: first.content };
	const broke: Reply = { fail: { status: 500 } };
	const quota: Reply = {
		fail: { status: 429, code: "quota_exceeded", message: "Quota exceeded." },
	};

	it.each([
		["the retry keeps failing", broke],
		["the quota is used up", quota],
		["the request is refused", { fail: { status: 400 } }],
		["the reply is empty", {}],
		["the reply is only reasoning", { content: `${THINK_OPEN}hmm${THINK_CLOSE}` }],
	] as Array<[string, Reply]>)("is returned when %s", async (_, second) => {
		const { result } = await run([first, second]);
		expect(result).toEqual(kept);
	});

	it.each([
		["fails", broke],
		["is empty", {}],
		["is only reasoning", { content: `${THINK_OPEN}hmm${THINK_CLOSE}` }],
	] as Array<[string, Reply]>)("is returned when the summary at a limit %s", async (_, summary) => {
		const { result, requests } = await run([first, summary], { maxIterations: 1 });
		expect(requests[1].tools).toBeUndefined();
		expect(result).toEqual(kept);
	});

	it.each([503, 429])("is returned when every retry answers %i", async (status) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let settled = false;
			const running = run([first, { fail: { status } }]).finally(() => (settled = true));
			while (!settled) await vi.advanceTimersToNextTimerAsync();
			const { result, requests } = await running;
			expect(result).toEqual(kept);
			expect(requests).toHaveLength(5);
		} finally {
			vi.useRealTimers();
		}
	});

	const FIRST = "FINDINGS: a, b, c <web_search>x</web_search>";
	const found: Reply = { content: FIRST };
	const onlyMarkup: Reply = { content: "<web_search>y</web_search>" };
	const half: Reply = { content: "FINDINGS: a", finish: "length" };
	const tail: Reply = { content: "and c." };

	it("is returned when the second reply writes a call as text again", async () => {
		const { result, requests } = await run([found, onlyMarkup]);
		expect(result).toEqual({ resultText: FIRST });
		expect(requests).toHaveLength(2);
	});

	it("is returned when the second reply is cut and no cut retry is left", async () => {
		const { result, requests } = await run([half, half, found, half]);
		expect(result).toEqual({ resultText: FIRST });
		expect(requests).toHaveLength(4);
	});

	it("is returned when the second reply is cut and then continued", async () => {
		const { result, requests } = await run([found, half, tail]);
		expect(result).toEqual({ resultText: FIRST });
		expect(requests).toHaveLength(3);
	});

	it("gives way to a full reply after cuts that came before it", async () => {
		const { result } = await run([half, found, tail]);
		expect(result).toEqual({ resultText: tail.content });
	});

	it.each([
		["writes a call as text", 1, [found, onlyMarkup]],
		["is cut", 1, [found, half]],
		["follows a cut reply", 2, [found, half, tail]],
	] as Array<[string, number, Reply[]]>)(
		"is returned when the summary at a limit %s",
		async (_, maxIterations, script) => {
			const { result, requests } = await run(script, { maxIterations });
			expect(requests.at(-1)?.tools).toBeUndefined();
			expect(result).toEqual({ resultText: FIRST });
		}
	);

	it("gives way to a second reply with text", async () => {
		const { result } = await run([first, { content: "see above" }]);
		expect(result).toEqual({ resultText: "see above" });
	});

	it("is dropped once calls run", async () => {
		const { result } = await run([first, { calls: [good] }, quota]);
		expect(result).toEqual({
			error: expect.stringContaining("Sub-agent could not run."),
		});
		expect(searched).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the request is stopped", { fail: { status: 500 } }],
		["an empty reply arrives after the stop", {}],
	] as Array<[string, Reply]>)("does not outlast a stop: %s", async (_, second) => {
		const stop = new AbortController();
		const { result } = await run(
			[first, { ...second, before: () => stop.abort() }],
			{},
			{ abortSignal: stop.signal }
		);
		expect(result).toEqual({ error: "Aborted by user" });
	});

	it("does not outlast a stop during the summary at a limit", async () => {
		const stop = new AbortController();
		const { result } = await run(
			[first, { fail: { status: 500 }, before: () => stop.abort() }],
			{ maxIterations: 1 },
			{ abortSignal: stop.signal }
		);
		expect(result).toEqual({ error: "Aborted by user" });
	});
});

describe("the retries across a pause", () => {
	const gated: Call = { name: "srv_do" };

	/** Run until the call that needs approval, and give back what was stored. */
	async function pauseAfter(script: Reply[]) {
		let stored: PausedNestedRun | undefined;
		const model = upstream(script);
		const result = await runNestedAgent(
			spec({
				relay: {
					pause: async (paused) => {
						stored = JSON.parse(JSON.stringify(paused));
						return true;
					},
				},
			}),
			{} as never,
			deps(model.openai, {
				toolApproval: { policy: "manual", approvedTools: new Set(), relay: true },
			})
		);
		expect(result).toEqual({ awaitingInput: true });
		if (!stored) throw new Error("not paused");
		return stored;
	}
	const resume = (paused: PausedNestedRun, script: Reply[]) =>
		run(script, { resume: { paused, allow: true } });

	it("keeps the counts", async () => {
		const paused = await pauseAfter([cut(broken), { content: LEAK }, { calls: [gated] }]);
		expect(paused).toMatchObject({ truncatedCallRetries: 1, leakedMarkupRetries: 1 });
		const { result, requests } = await resume(paused, [
			cut(broken),
			cut(broken),
			{ content: LEAK },
		]);
		// One retry was left for the cut call, none for the markup.
		expect(times(requests[2], CUT_NUDGE)).toBe(2);
		expect(requests[2].messages.at(-1)).toMatchObject({ role: "tool" });
		expect(requests).toHaveLength(3);
		expect(result).toEqual({ resultText: LEAK });
	});

	it("keeps the answer that was asked for again", async () => {
		const paused = await pauseAfter([{ content: LEAK }, { calls: [gated] }]);
		expect(paused.keptAnswer).toBe(LEAK);
		const declined = await run([{ fail: { status: 400 } }], {
			resume: { paused, allow: false },
		});
		expect(declined.result).toEqual({ resultText: LEAK });
		const allowed = await run([{ fail: { status: 400 } }], { resume: { paused, allow: true } });
		expect(allowed.result).toHaveProperty("error");
	});

	it("keeps when the answer was kept, so a cut before the pause still counts", async () => {
		const first = `FINDINGS: a, b, c ${LEAK}`;
		const paused = await pauseAfter([
			{ content: first },
			{ content: "FINDINGS: a", finish: "length" },
			{ calls: [gated] },
		]);
		expect(paused).toMatchObject({ keptAnswerCuts: 0, lengthCutRetries: 1 });
		const declined = await run([{ content: "and c." }], { resume: { paused, allow: false } });
		expect(declined.result).toEqual({ resultText: first });
	});

	it("resumes a run stored without them", async () => {
		const paused = await pauseAfter([{ calls: [gated] }]);
		expect(paused).not.toHaveProperty("truncatedCallRetries");
		expect(paused).not.toHaveProperty("leakedMarkupRetries");
		expect(paused).not.toHaveProperty("keptAnswer");
		const { result, requests } = await resume(paused, [
			cut(broken),
			cut(broken),
			{ content: LEAK },
			done,
		]);
		expect(result).toEqual({ resultText: "the answer" });
		expect(times(requests[3], CUT_NUDGE)).toBe(2);
		expect(times(requests[3], LEAK_NUDGE)).toBe(1);
		expect(callMcpTool).toHaveBeenCalledTimes(1);
	});
});
