/**
 * The two grants of a sub-agent resumed after a pause (`subAgentPolicy.ts`): what the model may call
 * is the run's own list, while a call that was already waiting may still run, though the resumed
 * run's list no longer names its tool (one it had loaded with `load_tools`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAI } from "openai";

const mocks = vi.hoisted(() => ({ callMcpTool: vi.fn() }));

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
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy({}, { get: (_t, key) => (key === "getSaved" ? () => undefined : undefined) }),
}));

const { runNestedAgent } = await import("../builtinTools/nestedAgent");
import type { NestedAgentDeps, NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { BuiltinTool } from "../builtinTools/types";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";

type Call = { name: string; args?: object };
type Req = {
	messages: Array<{ role: string; content?: string | null; tool_call_id?: string }>;
	tools?: Array<{ function: { name: string } }>;
};

/** An upstream that answers from a script: a round of calls, or the final text. */
function upstream(script: Array<Call[] | string>) {
	const requests: Req[] = [];
	let next = 0;
	const create = vi.fn(async (req: Req) => {
		requests.push(structuredClone(req));
		const step = script[Math.min(next, script.length - 1)];
		next += 1;
		const calls = typeof step === "string" ? [] : step;
		return {
			choices: [
				{
					finish_reason: calls.length ? "tool_calls" : "stop",
					message: {
						content: typeof step === "string" ? step : null,
						tool_calls: calls.map((call, index) => ({
							id: `call_${next}_${index}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
						})),
					},
				},
			],
			usage: { total_tokens: 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests, create };
}

const definition = (name: string) => ({
	type: "function" as const,
	function: { name, parameters: { type: "object", properties: {} } },
});

/** The turn's lists, with the `maps` connector already on them or still to be loaded. */
function deps(openai: OpenAI, loaded: boolean, approved: string[] = []): NestedAgentDeps {
	const state = { version: 0 };
	const d: NestedAgentDeps = {
		openai,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: {},
		servers: [],
		mapping: {},
		mcpTools: [],
		hostBuiltinTools: [],
		connectors: state,
		toolApproval: { policy: "manual", approvedTools: new Set(approved), relay: true },
	};
	const connect = (server: string, tool: string) => {
		const name = `${server}_${tool}`;
		d.servers.push({ name: server, url: `https://${server}.test/mcp` });
		d.mapping[name] = { fnName: name, server, tool };
		d.mcpTools.push(definition(name));
	};
	const loadTools: BuiltinTool = {
		name: "load_tools",
		definition: definition("load_tools"),
		execute: async () => {
			// `maps` first; a run that already has it loads `files`.
			if (d.mapping.maps_find) connect("files", "read");
			else connect("maps", "find");
			state.version += 1;
			return { resultText: "Loaded." };
		},
	};
	d.hostBuiltinTools.push(loadTools);
	if (loaded) connect("maps", "find");
	return d;
}

function spec(pauses: PausedNestedRun[], extra: Partial<NestedAgentSpec> = {}): NestedAgentSpec {
	return {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "system",
		task: "the brief",
		allowedTools: new Set(["load_tools"]),
		maxIterations: 6,
		truncateOutput: (text) => text,
		stop: {
			contextWarn: "warn",
			contextMax: "ctx-max",
			iterationLimit: "iteration-limit",
			repetition: "repetition",
		},
		failure: {
			noTools: "no tools",
			contextMax: "ctx failure",
			iterationLimit: "iteration failure",
			noSummary: "no summary",
			rateLimited: "rate limited",
		},
		progress: { start: "start", done: "done" },
		relay: {
			pause: async (paused) => {
				// What the database holds: plain JSON, nothing shared with the process that paused.
				pauses.push(JSON.parse(JSON.stringify(paused)) as PausedNestedRun);
				return true;
			},
		},
		...extra,
	};
}

const ctx = () => ({ uuid: "u1", toolCallId: "t1" });

/** Load `maps`, then make the given calls, which pause the run. */
async function pausedOn(calls: Call[]) {
	const pauses: PausedNestedRun[] = [];
	const first = upstream([[{ name: "load_tools" }], calls]);
	const result = await runNestedAgent(spec(pauses), ctx(), deps(first.openai, false));
	expect(result).toEqual({ awaitingInput: true });
	expect(mocks.callMcpTool).not.toHaveBeenCalled();
	return pauses[0];
}

beforeEach(() => {
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockResolvedValue({ text: "mcp ok", isError: false, content: [] });
});

describe("a sub-agent resumed on a tool it had loaded", () => {
	it("runs the waiting call once, and refuses the model the same tool afterwards", async () => {
		const paused = await pausedOn([{ name: "maps_find", args: { n: 1 } }]);
		const next = upstream([[{ name: "maps_find", args: { n: 2 } }], "done"]);
		const pauses: PausedNestedRun[] = [];

		// The tool is allowed for the conversation by now, so only the run's list can stop it.
		const result = await runNestedAgent(
			spec(pauses, { task: "", resume: { paused, allow: true } }),
			ctx(),
			deps(next.openai, true, ["maps:find"])
		);

		expect(result).toEqual({ resultText: "done" });
		expect(mocks.callMcpTool.mock.calls.map((call) => call[2])).toEqual([{ n: 1 }]);
		expect(next.requests[0].tools?.map((t) => t.function.name)).toEqual(["load_tools"]);
		const answer = next.requests[1].messages.filter((m) => m.role === "tool").at(-1);
		expect(answer?.content).toBe("Tool 'maps_find' not available for delegate.");
		expect(pauses).toHaveLength(0);
	});

	it("calls load_tools, then the tool it loaded: it runs", async () => {
		const paused = await pausedOn([{ name: "maps_find", args: { n: 1 } }]);
		const next = upstream([
			[{ name: "load_tools" }],
			[{ name: "files_read", args: { n: 2 } }],
			"done",
		]);
		const pauses: PausedNestedRun[] = [];

		const result = await runNestedAgent(
			spec(pauses, { task: "", resume: { paused, allow: true } }),
			ctx(),
			deps(next.openai, true, ["maps:find", "files:read"])
		);

		expect(result).toEqual({ resultText: "done" });
		expect(mocks.callMcpTool.mock.calls.map((call) => call[2])).toEqual([{ n: 1 }, { n: 2 }]);
		const answer = next.requests[2].messages.filter((m) => m.role === "tool").at(-1);
		expect(answer?.content).toContain("mcp ok");
		expect(pauses).toHaveLength(0);
	});

	it("asks about the second waiting call when only the first was answered", async () => {
		const paused = await pausedOn([
			{ name: "maps_find", args: { n: 1 } },
			{ name: "maps_find", args: { n: 2 } },
		]);
		expect(paused.round.waiting).toHaveLength(2);
		const next = upstream(["unused"]);
		const pauses: PausedNestedRun[] = [];

		const result = await runNestedAgent(
			spec(pauses, { task: "", resume: { paused, allow: true } }),
			ctx(),
			deps(next.openai, true)
		);

		expect(result).toEqual({ awaitingInput: true });
		expect(mocks.callMcpTool.mock.calls.map((call) => call[2])).toEqual([{ n: 1 }]);
		expect(pauses).toHaveLength(1);
		expect(pauses[0].round.waiting.map((call) => call.arguments)).toEqual(['{"n":2}']);
		expect(next.create).not.toHaveBeenCalled();
	});
});
