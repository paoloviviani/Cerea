import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAI } from "openai";

const mocks = vi.hoisted(() => ({
	callMcpTool: vi.fn(),
}));

vi.mock("#lib/server/database.ts", () => ({
	collections: { nestedAgentCalls: { insertMany: () => Promise.resolve({}) } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool: mocks.callMcpTool,
	getMcpToolTimeoutMs: () => 5_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));
// The administrator's instructions come from the deployment config; a stand-in
// the cases below set.
const admin = vi.hoisted(() => ({ text: "" }));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy(
		{},
		{
			get: (_t, key) =>
				key === "getSaved"
					? () => undefined
					: key === "ADMIN_INSTRUCTIONS"
						? admin.text
						: undefined,
		}
	),
}));

const { runNestedAgent, createSubAgentApprovalGuard, APPROVAL_REFUSAL_PREFIX } =
	await import("./nestedAgent");
import type { NestedAgentDeps, NestedAgentObserver, NestedAgentSpec } from "./nestedAgent";
import type { BuiltinTool } from "./types";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";
import type { SubAgentCallAsk } from "./nestedAgent";
import { UNTRUSTED_SYSTEM_LINE, markUntrustedResult } from "../untrusted";

type Req = {
	stream?: boolean;
	model?: string;
	messages: Array<{ role: string; content?: string | null }>;
	tools?: Array<{ function: { name: string } }>;
};
type Opts = { signal?: AbortSignal; headers?: Record<string, string> };
type Reply = {
	content?: string | null;
	calls?: Array<{ name: string; args?: object }>;
	tokens?: number;
};

/** An upstream that answers from a script, recording every request and its options. */
function upstream(script: Array<Reply | ((req: Req, opts: Opts) => Promise<Reply>)>) {
	const requests: Array<{ req: Req; opts: Opts }> = [];
	let next = 0;
	const create = vi.fn(async (req: Req, opts: Opts) => {
		// The tool list is copied: a sub-agent that loads connectors appends to it in place.
		requests.push({ req: { ...req, tools: req.tools ? [...req.tools] : undefined }, opts });
		const step = script[Math.min(next, script.length - 1)];
		next += 1;
		const reply = typeof step === "function" ? await step(req, opts) : step;
		return {
			choices: [
				{
					finish_reason: reply.calls?.length ? "tool_calls" : "stop",
					message: {
						content: reply.content ?? null,
						tool_calls: (reply.calls ?? []).map((call, index) => ({
							id: `call_${next}_${index}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
						})),
					},
				},
			],
			usage: { total_tokens: reply.tokens ?? 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests, create };
}

const searchTool = (): BuiltinTool => ({
	name: "web_search",
	definition: {
		type: "function",
		function: { name: "web_search", description: "search", parameters: { type: "object" } },
	},
	execute: async () => ({ resultText: "result: found it" }),
});

const mcpDef = {
	type: "function" as const,
	function: { name: "srv_do", description: "do", parameters: { type: "object", properties: {} } },
};

function deps(openai: OpenAI, extra: Partial<NestedAgentDeps> = {}): NestedAgentDeps {
	return {
		openai,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: { Authorization: "Bearer person-token", "ChatUI-Conversation-ID": "c1" },
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		mcpTools: [mcpDef],
		hostBuiltinTools: [searchTool()],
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
		maxIterations: 5,
		truncateOutput: (text) => text,
		stop: {
			contextWarn: "warn",
			contextMax: "ctx-max",
			iterationLimit: "iteration-limit",
			repetition: "repetition",
			callLimit: "call-limit",
			timeLimit: "time-up",
		},
		failure: {
			noTools: "no tools",
			contextMax: "ctx failure",
			iterationLimit: "iteration failure",
			noSummary: "no summary",
			rateLimited: "rate limited",
		},
		progress: { start: "start", done: "done" },
		...extra,
	};
}

const ctx = (extra: Record<string, unknown> = {}) => ({ uuid: "u1", toolCallId: "t1", ...extra });
const toolNames = (req: Req) => (req.tools ?? []).map((tool) => tool.function.name);

beforeEach(() => {
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockResolvedValue({ text: "mcp ok", isError: false, content: [] });
});

describe("a sub-agent run", () => {
	it("returns only the final answer, and reports each step to its observer", async () => {
		const { openai } = upstream([
			{ content: "let me look", calls: [{ name: "web_search", args: { query: "cats" } }] },
			{ content: "The answer is 42." },
		]);
		const events: string[] = [];
		const observer: NestedAgentObserver = {
			calling: (calls) => events.push(`calling:${calls.map((c) => c.name).join(",")}`),
			step: (step) => events.push(`step:${step.name}:${step.outcome}`),
		};
		const result = await runNestedAgent(spec({ observer }), ctx(), deps(openai));

		expect(result).toEqual({ resultText: "The answer is 42." });
		expect(events).toEqual(["calling:web_search", "step:web_search:ok"]);
	});

	it("starts from a fresh context: the system prompt and the brief, nothing else", async () => {
		const { openai, requests } = upstream([{ content: "ok" }]);
		await runNestedAgent(spec(), ctx(), deps(openai));
		expect(requests[0].req.messages.map((m) => [m.role, m.content])).toEqual([
			["system", `system\n\n${UNTRUSTED_SYSTEM_LINE}`],
			["user", "the brief"],
		]);
	});

	it("leads its system prompt with the administrator's instructions, then its own, then the guard line", async () => {
		admin.text = "ADMIN RULES";
		try {
			const { openai, requests } = upstream([{ content: "ok" }]);
			await runNestedAgent(spec(), ctx(), deps(openai));
			expect(requests[0].req.messages[0]).toEqual({
				role: "system",
				content: `Instructions from this deployment's administrator:\nADMIN RULES\nEnd of the administrator's instructions.\n\nsystem\n\n${UNTRUSTED_SYSTEM_LINE}`,
			});
		} finally {
			admin.text = "";
		}
		const { openai, requests } = upstream([{ content: "ok" }]);
		await runNestedAgent(spec(), ctx(), deps(openai));
		expect(requests[0].req.messages[0].content).toBe(`system\n\n${UNTRUSTED_SYSTEM_LINE}`);
	});

	it("shows and stores a failed connector call as an error, not a success", async () => {
		mocks.callMcpTool.mockResolvedValue({ text: "quota exceeded", isError: true, content: [] });
		const { openai, requests } = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		const steps: Array<{ outcome: string; error?: string }> = [];
		const observer: NestedAgentObserver = {
			calling: () => {},
			step: (step) => steps.push({ outcome: step.outcome, error: step.error }),
		};
		await runNestedAgent(
			spec({ observer, allowedTools: new Set(["srv_do"]) }),
			ctx(),
			deps(openai, { toolApproval: { policy: "always-allow", approvedTools: new Set() } })
		);
		expect(steps).toEqual([{ outcome: "error", error: "quota exceeded" }]);
		// The model reads the error as an error, with nothing in front of "Error: ".
		const tool = requests[1].req.messages.find((m) => m.role === "tool");
		expect(tool?.content).toBe("Error: quota exceeded");
	});

	it("marks what an external built-in and a connector tool return, and nothing else", async () => {
		const { openai, requests } = upstream([
			{
				calls: [
					{ name: "web_search", args: { query: "x" } },
					{ name: "srv_do" },
					{ name: "update_plan" },
				],
			},
			{ content: "done" },
		]);
		const internal: BuiltinTool = {
			name: "update_plan",
			definition: { type: "function", function: { name: "update_plan" } },
			execute: async () => ({ resultText: "plan saved" }),
		};
		await runNestedAgent(
			spec({ allowedTools: new Set(["web_search", "srv_do", "update_plan"]) }),
			ctx(),
			deps(openai, {
				hostBuiltinTools: [searchTool(), internal],
				toolApproval: { policy: "always-allow", approvedTools: new Set() },
			})
		);
		const contents = requests[1].req.messages
			.filter((m) => m.role === "tool")
			.map((m) => m.content);
		expect(contents).toEqual([
			markUntrustedResult("web_search", `result: found it`),
			markUntrustedResult("srv_do", `mcp ok`),
			"plan saved",
		]);
	});

	it("sends the person's own token and conversation header on every request (billing)", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "web_search", args: { query: "x" } }] },
			{ content: "done" },
		]);
		const turnHeaders = { "x-pystino-tag": "turn:m1", "x-bill-to": "org-1" };
		await runNestedAgent(
			spec(),
			ctx(),
			deps(openai, {
				requestHeaders: {
					Authorization: "Bearer person-token",
					"ChatUI-Conversation-ID": "c1",
					...turnHeaders,
				},
			})
		);
		expect(requests).toHaveLength(2);
		// Every model call of a delegate (the closing report included) is tagged to the turn.
		for (const { opts } of requests) {
			expect(opts.headers).toMatchObject({
				Authorization: "Bearer person-token",
				"ChatUI-Conversation-ID": "c1",
				...turnHeaders,
			});
		}
	});

	it("offers the model only the allowlisted tools", async () => {
		const { openai, requests } = upstream([{ content: "ok" }]);
		await runNestedAgent(
			spec({ allowedTools: new Set(["web_search"]) }),
			ctx(),
			deps(openai, { hostBuiltinTools: [searchTool(), { ...searchTool(), name: "execute_code" }] })
		);
		expect(toolNames(requests[0].req)).toEqual(["web_search"]);
	});

	it("refuses a tool outside the allowlist that the model calls anyway", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "delegate", args: { task: "again" } }] },
			{ content: "fine" },
		]);
		const steps: string[] = [];
		await runNestedAgent(
			spec({ observer: { step: (s) => steps.push(`${s.name}:${s.outcome}`) } }),
			ctx(),
			deps(openai)
		);
		const refusal = requests[1].req.messages.find((m) => m.role === "tool");
		expect(refusal?.content).toContain("not available");
		expect(steps).toEqual(["delegate:refused"]);
	});
});

describe("connectors loaded by a sub-agent (ADR 0104)", () => {
	// A stand-in for the turn's runtime: loading changes the turn's own lists in place and bumps
	// `version`, which is how a sub-agent finds out.
	function loader(d: NestedAgentDeps) {
		const state = { version: 0 };
		d.connectors = state;
		const loadTools: BuiltinTool = {
			name: "load_tools",
			definition: {
				type: "function",
				function: { name: "load_tools", parameters: { type: "object" } },
			},
			execute: async () => {
				d.servers.push({ name: "maps", url: "https://maps.test/mcp" });
				d.mapping.maps_find = { fnName: "maps_find", server: "maps", tool: "find" };
				d.mcpTools.push({
					type: "function",
					function: { name: "maps_find", parameters: { type: "object" } },
				});
				state.version += 1;
				return { resultText: "Loaded maps." };
			},
		};
		d.hostBuiltinTools.push(loadTools);
	}

	it("offers what it loaded on its next request, after the tools it started with", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "load_tools", args: { connectors: ["maps"] } }] },
			{ content: "done" },
		]);
		const d = deps(openai);
		loader(d);
		await runNestedAgent(
			spec({ allowedTools: new Set(["web_search", "srv_do", "load_tools"]) }),
			ctx(),
			d
		);
		expect(toolNames(requests[0].req)).not.toContain("maps_find");
		const second = toolNames(requests[1].req);
		expect(second).toContain("maps_find");
		expect(second.slice(0, toolNames(requests[0].req).length)).toEqual(toolNames(requests[0].req));
	});

	it("never widens to a tool that was on offer at the start and left out of its allowlist", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "load_tools", args: { connectors: ["maps"] } }] },
			{ content: "done" },
		]);
		const d = deps(openai);
		loader(d);
		// `srv_do` (say, Gmail's send_email) is offered to the turn, and this agent may not use it.
		await runNestedAgent(spec({ allowedTools: new Set(["web_search", "load_tools"]) }), ctx(), d);
		expect(toolNames(requests[0].req)).not.toContain("srv_do");
		expect(toolNames(requests[1].req)).toContain("maps_find");
		expect(toolNames(requests[1].req)).not.toContain("srv_do");
	});

	it("does not offer what was loaded to an agent that may not load", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "web_search", args: { query: "x" } }] },
			{ content: "done" },
		]);
		const d = deps(openai);
		loader(d);
		// Another agent (the main turn) loads between this agent's requests.
		d.hostBuiltinTools[0].execute = async () => {
			d.connectors = { version: 1 };
			d.mcpTools.push({ type: "function", function: { name: "maps_find" } });
			return { resultText: "found" };
		};
		await runNestedAgent(spec(), ctx(), d);
		expect(toolNames(requests[1].req)).not.toContain("maps_find");
	});
});

describe("approvals inside a sub-agent", () => {
	const callsMcp = () => upstream([{ calls: [{ name: "srv_do", args: {} }] }, { content: "done" }]);

	it("refuses an MCP tool the conversation has not approved, and never dispatches it", async () => {
		const { openai, requests } = callsMcp();
		const steps: Array<{ outcome: string; error?: string }> = [];
		const result = await runNestedAgent(
			spec({ observer: { step: (s) => steps.push(s) } }),
			ctx(),
			deps(openai, { toolApproval: { policy: "manual", approvedTools: new Set() } })
		);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		const message = requests[1].req.messages.find((m) => m.role === "tool")?.content ?? "";
		expect(message).toContain(APPROVAL_REFUSAL_PREFIX);
		expect(message).toContain("srv:do");
		expect(steps[0].outcome).toBe("refused");
		expect(result).toEqual({ resultText: "done" });
	});

	it("fails closed when the caller passes no approval state at all", async () => {
		const { openai } = callsMcp();
		await runNestedAgent(spec(), ctx(), deps(openai));
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
	});

	it("runs a tool the conversation already approved", async () => {
		const { openai } = callsMcp();
		await runNestedAgent(
			spec(),
			ctx(),
			deps(openai, { toolApproval: { policy: "manual", approvedTools: new Set(["srv:do"]) } })
		);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
	});

	it("runs any MCP tool under the always-allow policy, as the main chat would", async () => {
		const { openai } = callsMcp();
		await runNestedAgent(
			spec(),
			ctx(),
			deps(openai, { toolApproval: { policy: "always-allow", approvedTools: new Set() } })
		);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
	});

	it("the guard names the qualified tool and tells the model not to retry", async () => {
		const guard = createSubAgentApprovalGuard(
			{ srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
			{ policy: "manual", approvedTools: new Set() }
		);
		const verdict = await guard.before({
			serverUrl: "u",
			tool: "do",
			fnName: "srv_do",
			args: {},
			callUuid: "x",
		});
		expect(verdict).toMatchObject({ allow: false });
		expect("message" in verdict && verdict.message).toMatch(/Do not retry/);
		expect(guard.allowParking).toBe(false);
	});
});

describe("the sub-agent guard and a connector's read-only tools", () => {
	const mapping = {
		srv_read: {
			fnName: "srv_read",
			server: "srv",
			tool: "read",
			annotations: { readOnlyHint: true },
		},
		srv_both: {
			fnName: "srv_both",
			server: "srv",
			tool: "both",
			annotations: { readOnlyHint: true, destructiveHint: true },
		},
		srv_write: { fnName: "srv_write", server: "srv", tool: "write" },
		pw_snap: {
			fnName: "pw_snap",
			server: "Browser · on box",
			tool: "snap",
			annotations: { readOnlyHint: true },
		},
	};
	const servers = [
		{ name: "srv", url: "https://srv.test/mcp" },
		{ name: "Browser · on box", url: "machine://dev1/cerea-playwright?user=u" },
	];
	const verdictFor = (fnName: string) =>
		createSubAgentApprovalGuard(
			mapping,
			{ policy: "manual", approvedTools: new Set() },
			servers
		).before({ serverUrl: "u", tool: "t", fnName, args: {}, callUuid: "x" });

	it("allows a read-only tool and refuses the others", async () => {
		expect(await verdictFor("srv_read")).toEqual({ allow: true });
		expect(await verdictFor("srv_write")).toMatchObject({ allow: false });
		expect(await verdictFor("srv_both")).toMatchObject({ allow: false });
	});

	it("never allows the managed Playwright server on a hint", async () => {
		expect(await verdictFor("pw_snap")).toMatchObject({ allow: false });
	});
});

describe("a sub-agent's limits", () => {
	it("stops after maxIterations and answers from what it has, without tools", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "web_search", args: { query: "a" } }] },
			{ calls: [{ name: "web_search", args: { query: "b" } }] },
			{ content: "partial answer" },
		]);
		const result = await runNestedAgent(spec({ maxIterations: 2 }), ctx(), deps(openai));
		expect(result).toEqual({ resultText: "partial answer" });
		const last = requests.at(-1)?.req;
		expect(last?.tools).toBeUndefined();
		expect(last?.messages.at(-1)?.content).toBe("iteration-limit");
	});

	it("has no limit on tokens: a run goes on however much its requests add up to", async () => {
		const big = (q: string) => ({
			calls: [{ name: "web_search", args: { query: q } }],
			tokens: 150_000,
		});
		const { openai, requests } = upstream([
			...["a", "b", "c", "d", "e", "f"].map(big),
			{ content: "done" },
		]);
		const result = await runNestedAgent(spec({ maxIterations: 20 }), ctx(), deps(openai));
		expect(result).toEqual({ resultText: "done" });
		expect(requests.at(-1)?.req.tools).toBeDefined();
	});

	const searches = (from: number, n: number) => ({
		calls: Array.from({ length: n }, (_, i) => ({
			name: "web_search",
			args: { query: `q${from + i}` },
		})),
	});

	it("counts every call, not every round, and wraps up at the limit", async () => {
		const { openai, requests } = upstream([
			searches(0, 40),
			searches(40, 40),
			searches(80, 20),
			{ content: "what I have" },
		]);
		const result = await runNestedAgent(
			spec({ maxCalls: 100, maxIterations: 110 }),
			ctx(),
			deps(openai)
		);
		expect(result).toEqual({ resultText: "what I have" });
		expect(requests).toHaveLength(4);
		expect(requests[3].req.tools).toBeUndefined();
		expect(requests[3].req.messages.at(-1)?.content).toBe("call-limit");
	});

	it("runs a round's calls up to the limit and answers the rest as not run", async () => {
		const outcomes: string[] = [];
		const { openai, requests } = upstream([searches(0, 3), searches(3, 4), { content: "enough" }]);
		const result = await runNestedAgent(
			spec({
				maxCalls: 5,
				maxIterations: 15,
				observer: { step: (step) => outcomes.push(step.outcome) },
			}),
			ctx(),
			deps(openai)
		);
		expect(result).toEqual({ resultText: "enough" });
		const messages = requests[2].req.messages;
		const answers = messages.filter((m) => m.role === "tool");
		// Every call of the round has an answer, or the next request is rejected.
		expect(answers).toHaveLength(7);
		expect(
			answers.filter((m) => String(m.content).startsWith("Not run: the limit on tool calls"))
		).toHaveLength(2);
		expect(outcomes.filter((o) => o === "refused")).toHaveLength(2);
		expect(outcomes.filter((o) => o === "ok")).toHaveLength(5);
		expect(requests[2].req.tools).toBeUndefined();
	});

	it("counts calls that were refused", async () => {
		const { openai, requests } = upstream([
			{ calls: [{ name: "nope" }, { name: "nope" }] },
			{ content: "fine" },
		]);
		await runNestedAgent(spec({ maxCalls: 2, maxIterations: 12 }), ctx(), deps(openai));
		expect(requests[1].req.tools).toBeUndefined();
	});

	it("stops at the wall-clock limit, cancels the request in flight, and still answers", async () => {
		let firstSignal: AbortSignal | undefined;
		const { openai, requests } = upstream([
			async (_req, opts) => {
				firstSignal = opts.signal;
				await new Promise((resolve, reject) => {
					opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
					setTimeout(resolve, 5_000);
				});
				return { content: "never" };
			},
			{ content: "out of time answer" },
		]);
		const result = await runNestedAgent(spec({ deadlineMs: 40 }), ctx(), deps(openai));
		expect(result).toEqual({ resultText: "out of time answer" });
		expect(firstSignal?.aborted).toBe(true);
		expect(requests.at(-1)?.req.messages.at(-1)?.content).toBe("time-up");
		// the summary is not cancelled by the deadline that ended the work
		expect(requests.at(-1)?.opts.signal?.aborted).toBeFalsy();
	});
});

describe("cancelling a sub-agent", () => {
	it("Stop ends the run with no summary request", async () => {
		const controller = new AbortController();
		const { openai, requests } = upstream([
			async (_req, opts) => {
				queueMicrotask(() => controller.abort());
				await new Promise((_resolve, reject) =>
					opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				);
				return {};
			},
		]);
		const result = await runNestedAgent(
			spec(),
			ctx({ abortSignal: controller.signal }),
			deps(openai)
		);
		expect(result).toEqual({ error: "Aborted by user" });
		expect(requests).toHaveLength(1);
	});

	it("a signal already aborted does no work", async () => {
		const controller = new AbortController();
		controller.abort();
		const { openai, create } = upstream([{ content: "x" }]);
		const result = await runNestedAgent(
			spec(),
			ctx({ abortSignal: controller.signal }),
			deps(openai)
		);
		expect(result).toEqual({ error: "Aborted by user" });
		expect(create).not.toHaveBeenCalled();
	});
});

describe("a sub-agent refused over quota", () => {
	const refuse = (error: Record<string, unknown>, status = 429) =>
		Object.assign(new Error(`${status} ${String(error.message)}`), {
			status,
			error,
			code: error.code,
		});

	it("says the quota is used up, does not retry, and does not call it a rate limit", async () => {
		const { openai, create } = upstream([
			async () => {
				throw refuse({
					message:
						"Quota exceeded. group per member limit of 5 cost per month exceeded (current 5)",
					type: "insufficient_quota",
					param: null,
					code: "quota_exceeded",
				});
			},
		]);
		const result = await runNestedAgent(spec(), ctx(), deps(openai));
		expect(create).toHaveBeenCalledTimes(1);
		expect(result).toHaveProperty("error");
		const text = (result as { error: string }).error;
		expect(text).toContain("quota");
		expect(text).toContain("Do not retry or delegate again");
		expect(text).toContain("billing group");
		expect(text).not.toContain("rate limited");
	});

	it("keeps the rate-limit wording for a plain 429", async () => {
		vi.useFakeTimers();
		try {
			const { openai } = upstream([
				async () => {
					throw refuse({ message: "slow down", code: null, type: null });
				},
			]);
			const run = runNestedAgent(spec(), ctx(), deps(openai));
			await vi.runAllTimersAsync();
			expect(await run).toEqual({ error: "rate limited" });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("a sub-agent that asks the person (ADR 0147)", () => {
	const relayMapping = {
		srv_do: { fnName: "srv_do", server: "srv", tool: "do" },
		srv_read: {
			fnName: "srv_read",
			server: "srv",
			tool: "read",
			annotations: { readOnlyHint: true },
		},
	};
	const defs = ["srv_do", "srv_read"].map((name) => ({
		type: "function" as const,
		function: { name, description: name, parameters: { type: "object", properties: {} } },
	}));
	const relayDeps = (
		openai: OpenAI,
		approved: string[] = [],
		extra: Partial<NestedAgentDeps> = {}
	) =>
		deps(openai, {
			mapping: relayMapping,
			mcpTools: defs,
			toolApproval: { policy: "manual", approvedTools: new Set(approved), relay: true },
			...extra,
		});
	const relaySpec = (
		pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }>,
		extra: Partial<NestedAgentSpec> = {}
	) =>
		spec({
			allowedTools: new Set(["web_search", "srv_do", "srv_read"]),
			relay: {
				pause: async (paused, ask) => {
					pauses.push({ paused, ask });
					return true;
				},
			},
			...extra,
		});

	it("pauses on a writing call instead of refusing it, dispatches nothing, and hands over its state", async () => {
		const { openai } = upstream([{ calls: [{ name: "srv_do", args: { a: 1 } }], tokens: 7 }]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];

		const result = await runNestedAgent(relaySpec(pauses), ctx(), relayDeps(openai));

		expect(result).toEqual({ awaitingInput: true });
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect(pauses).toHaveLength(1);
		const { paused, ask } = pauses[0];
		expect(ask).toEqual({
			tool: "srv:do",
			args: { a: 1 },
			mcp: { server: "srv", toolName: "do" },
		});
		expect(paused.iteration).toBe(0);
		expect(paused.spentTokens).toBe(7);
		expect(paused.round.waiting.map((c) => c.name)).toEqual(["srv_do"]);
		// The thread so far ends on the assistant's round of calls, which still need their results.
		expect(paused.thread.at(-1)?.role).toBe("assistant");
		expect(paused.thread[0]).toMatchObject({ role: "user", content: "the brief" });
	});

	it("still refuses when the turn offers no relay, or the run has no means to keep itself", async () => {
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		const first = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		await runNestedAgent(
			relaySpec(pauses),
			ctx(),
			relayDeps(first.openai, [], { toolApproval: { policy: "manual", approvedTools: new Set() } })
		);
		const second = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		await runNestedAgent(
			spec({ allowedTools: new Set(["srv_do"]) }),
			ctx(),
			relayDeps(second.openai)
		);
		expect(pauses).toHaveLength(0);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		for (const run of [first, second]) {
			expect(run.requests[1].req.messages.find((m) => m.role === "tool")?.content).toContain(
				APPROVAL_REFUSAL_PREFIX
			);
		}
	});

	it("under Auto, runs a writing call the reviewer allows, without pausing or refusing", async () => {
		const { openai } = upstream([
			{ calls: [{ name: "srv_do", args: { a: 1 } }] },
			{ content: "done" },
		]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		const review = vi.fn(async () => ({ allow: true as const, reason: "ok" }));
		const result = await runNestedAgent(
			relaySpec(pauses),
			ctx(),
			relayDeps(openai, [], {
				toolApproval: {
					policy: "manual",
					approvedTools: new Set(),
					relay: true,
					reviewer: { review },
				},
			})
		);
		expect(review).toHaveBeenCalledWith(
			{
				tool: "srv:do",
				args: { a: 1 },
				context: expect.objectContaining({
					// The parent model's brief is labelled as written by a model, never as the user's words.
					modelPrompts: expect.stringContaining("the brief"),
				}),
			},
			undefined
		);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(pauses).toHaveLength(0);
		expect(result).toEqual({ resultText: "done" });
	});

	it("under Auto, a call the reviewer sends on pauses for the card, and without a relay is refused", async () => {
		const review = vi.fn(async () => ({ allow: false as const, reason: "not sure" }));
		const reviewer = { review };
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		const first = upstream([{ calls: [{ name: "srv_do" }] }]);
		const paused = await runNestedAgent(
			relaySpec(pauses),
			ctx(),
			relayDeps(first.openai, [], {
				toolApproval: { policy: "manual", approvedTools: new Set(), relay: true, reviewer },
			})
		);
		expect(paused).toEqual({ awaitingInput: true });
		expect(pauses).toHaveLength(1);

		const second = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		await runNestedAgent(
			relaySpec([]),
			ctx(),
			relayDeps(second.openai, [], {
				toolApproval: { policy: "manual", approvedTools: new Set(), reviewer },
			})
		);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect(second.requests[1].req.messages.find((m) => m.role === "tool")?.content).toContain(
			APPROVAL_REFUSAL_PREFIX
		);
	});

	it("never asks the reviewer about a read-only call", async () => {
		const { openai } = upstream([{ calls: [{ name: "srv_read" }] }, { content: "done" }]);
		const review = vi.fn(async () => ({ allow: false as const, reason: "no" }));
		await runNestedAgent(
			relaySpec([]),
			ctx(),
			relayDeps(openai, [], {
				toolApproval: { policy: "manual", approvedTools: new Set(), reviewer: { review } },
			})
		);
		expect(review).not.toHaveBeenCalled();
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
	});

	it("in an unattended run the refusal says nobody is here to approve", async () => {
		const { openai, requests } = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		await runNestedAgent(
			spec({ allowedTools: new Set(["srv_do"]) }),
			ctx(),
			relayDeps(openai, [], {
				toolApproval: { policy: "manual", approvedTools: new Set(), unattended: true },
			})
		);
		const text = requests[1].req.messages.find((m) => m.role === "tool")?.content as string;
		expect(text).toContain(APPROVAL_REFUSAL_PREFIX);
		expect(text).toContain("this run is unattended");
	});

	it("refuses the call as before when the ask cannot be opened", async () => {
		const { openai, requests } = upstream([{ calls: [{ name: "srv_do" }] }, { content: "done" }]);
		const result = await runNestedAgent(
			spec({
				allowedTools: new Set(["srv_do"]),
				relay: { pause: async () => false },
			}),
			ctx(),
			relayDeps(openai)
		);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect(requests[1].req.messages.find((m) => m.role === "tool")?.content).toContain(
			APPROVAL_REFUSAL_PREFIX
		);
		expect(result).toEqual({ resultText: "done" });
	});

	it("runs the round's read-only call now and keeps only the writing call waiting", async () => {
		const { openai } = upstream([{ calls: [{ name: "srv_read" }, { name: "srv_do" }] }]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];

		await runNestedAgent(relaySpec(pauses), ctx(), relayDeps(openai));

		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(mocks.callMcpTool.mock.calls[0][1]).toBe("read");
		const { paused } = pauses[0];
		expect(paused.round.waiting.map((c) => c.name)).toEqual(["srv_do"]);
		expect(paused.round.done).toHaveLength(1);
		expect(paused.round.done[0]).toMatchObject({ role: "tool" });
		expect(paused.round.done[0].content).toContain("mcp ok");
	});

	async function pausedOnWrite() {
		const first = upstream([{ calls: [{ name: "srv_read" }, { name: "srv_do", args: { a: 1 } }] }]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		await runNestedAgent(relaySpec(pauses), ctx(), relayDeps(first.openai));
		mocks.callMcpTool.mockClear();
		// What the database holds: plain JSON, nothing shared with the process that paused.
		return JSON.parse(JSON.stringify(pauses[0].paused)) as PausedNestedRun;
	}

	it("carries on after an allow: the call runs once and the run finishes with its answer", async () => {
		const paused = await pausedOnWrite();
		const next = upstream([{ content: "all done" }]);

		const result = await runNestedAgent(
			relaySpec([], { task: "", resume: { paused, allow: true } }),
			ctx(),
			relayDeps(next.openai)
		);

		expect(result).toEqual({ resultText: "all done" });
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(mocks.callMcpTool.mock.calls[0][1]).toBe("do");
		expect(mocks.callMcpTool.mock.calls[0][2]).toEqual({ a: 1 });
		// The model sees both results, for the call that ran before the pause and for the approved one.
		const toolMessages = next.requests[0].req.messages.filter((m) => m.role === "tool");
		expect(toolMessages).toHaveLength(2);
		expect(toolMessages.map((m) => m.content)).toEqual([
			expect.stringContaining("Result of srv_read"),
			expect.stringContaining("Result of srv_do"),
		]);
		// The thread the run resumed from is the one it paused with: one brief, nothing doubled.
		expect(next.requests[0].req.messages.filter((m) => m.role === "user")).toHaveLength(1);
	});

	it("carries on after a deny: the call never runs and the model is told the person declined", async () => {
		const paused = await pausedOnWrite();
		const next = upstream([{ content: "without it" }]);
		const steps: Array<{ outcome: string; error?: string }> = [];

		const result = await runNestedAgent(
			relaySpec([], {
				task: "",
				resume: { paused, allow: false },
				observer: { step: (s) => steps.push(s) },
			}),
			ctx(),
			relayDeps(next.openai)
		);

		expect(result).toEqual({ resultText: "without it" });
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		const declined = next.requests[0].req.messages
			.filter((m) => m.role === "tool")
			.map((m) => m.content as string)
			.find((content) => content.includes("declined"));
		expect(declined).toContain("srv:do");
		expect(declined).toContain("Do not retry");
		expect(steps).toEqual([expect.objectContaining({ outcome: "refused" })]);
	});

	it("asks again for the next writing call of the round, and runs it unasked once the tool is granted", async () => {
		const first = upstream([
			{
				calls: [
					{ name: "srv_do", args: { n: 1 } },
					{ name: "srv_do", args: { n: 2 } },
				],
			},
		]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		await runNestedAgent(relaySpec(pauses), ctx(), relayDeps(first.openai));
		expect(pauses[0].paused.round.waiting).toHaveLength(2);

		// No grant: the second call asks as well, and the run pauses a second time.
		const again: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		const noGrant = upstream([{ content: "unused" }]);
		const secondResult = await runNestedAgent(
			relaySpec(again, { task: "", resume: { paused: pauses[0].paused, allow: true } }),
			ctx(),
			relayDeps(noGrant.openai)
		);
		expect(secondResult).toEqual({ awaitingInput: true });
		expect(again).toHaveLength(1);
		expect(again[0].ask.args).toEqual({ n: 2 });
		expect(again[0].paused.round.waiting).toHaveLength(1);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(noGrant.create).not.toHaveBeenCalled();

		// "Allow for this conversation": the same click covers the second call.
		mocks.callMcpTool.mockClear();
		const granted = upstream([{ content: "both ran" }]);
		const none: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		const done = await runNestedAgent(
			relaySpec(none, { task: "", resume: { paused: pauses[0].paused, allow: true } }),
			ctx(),
			relayDeps(granted.openai, ["srv:do"])
		);
		expect(done).toEqual({ resultText: "both ran" });
		expect(none).toHaveLength(0);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(2);
	});

	it("keeps counting calls across the pause, in a run paused before there was anything else to keep", async () => {
		const first = upstream([{ calls: [{ name: "srv_do" }] }]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		await runNestedAgent(relaySpec(pauses, { maxCalls: 2 }), ctx(), relayDeps(first.openai));
		// As a row stored before the update has it: counts, no tool state.
		const stored = JSON.parse(JSON.stringify(pauses[0].paused)) as PausedNestedRun;
		delete stored.toolState;

		const next = upstream([{ calls: [{ name: "srv_read" }] }, { content: "from what I have" }]);
		const result = await runNestedAgent(
			relaySpec([], { task: "", maxCalls: 2, resume: { paused: stored, allow: true } }),
			ctx(),
			relayDeps(next.openai)
		);

		// One call before the pause and one after: the limit.
		expect(next.requests).toHaveLength(2);
		expect(next.requests[1].req.tools).toBeUndefined();
		expect(JSON.stringify(next.requests[1].req.messages)).toContain("call-limit");
		expect(result).toEqual({ resultText: "from what I have" });
	});

	it("keeps counting rounds across the pause", async () => {
		const first = upstream([{ calls: [{ name: "srv_do" }] }]);
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		await runNestedAgent(relaySpec(pauses, { maxIterations: 2 }), ctx(), relayDeps(first.openai));

		const next = upstream([
			{ calls: [{ name: "srv_read", args: { q: 1 } }] },
			{ content: "enough" },
		]);
		await runNestedAgent(
			relaySpec([], {
				task: "",
				maxIterations: 2,
				resume: { paused: pauses[0].paused, allow: true },
			}),
			ctx(),
			relayDeps(next.openai)
		);

		// Round 0 paused, round 1 ran one read, and round 2 does not exist: the summary comes instead.
		expect(next.requests).toHaveLength(2);
		expect(next.requests[1].req.tools).toBeUndefined();
		expect(JSON.stringify(next.requests[1].req.messages)).toContain("iteration-limit");
	});

	it("does not count the time it waited, only the time it worked", async () => {
		const slow = (ms: number) => async () => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			return { calls: [{ name: "srv_do" }] };
		};
		const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
		await runNestedAgent(
			relaySpec(pauses, { deadlineMs: 120 }),
			ctx(),
			relayDeps(upstream([slow(80)]).openai)
		);
		const { paused } = pauses[0];
		expect(paused.activeMs).toBeGreaterThanOrEqual(70);

		// The person takes their time: 200 ms is more than the whole deadline, and costs nothing.
		await new Promise((resolve) => setTimeout(resolve, 200));
		const quick = upstream([{ content: "in time" }]);
		const result = await runNestedAgent(
			relaySpec([], { task: "", deadlineMs: 120, resume: { paused, allow: true } }),
			ctx(),
			relayDeps(quick.openai)
		);
		expect(result).toEqual({ resultText: "in time" });

		// Work counts: another 80 ms of it after the 80 before the pause is over the 120 allowed.
		const late = upstream([
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 80));
				return { calls: [{ name: "srv_read" }] };
			},
			{ content: "out of time" },
		]);
		await runNestedAgent(
			relaySpec([], { task: "", deadlineMs: 120, resume: { paused, allow: true } }),
			ctx(),
			relayDeps(late.openai)
		);
		expect(JSON.stringify(late.requests.at(-1)?.req.messages)).toContain("time-up");
	});

	it("does nothing on resume when the turn was stopped meanwhile", async () => {
		const paused = await pausedOnWrite();
		const next = upstream([{ content: "unused" }]);
		const stop = new AbortController();
		stop.abort();
		const result = await runNestedAgent(
			relaySpec([], { task: "", resume: { paused, allow: true } }),
			ctx({ abortSignal: stop.signal }),
			relayDeps(next.openai)
		);
		expect(result).toEqual({ error: "Aborted by user" });
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect(next.create).not.toHaveBeenCalled();
	});
});
