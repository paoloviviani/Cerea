import { describe, it, expect, vi, beforeEach } from "vitest";
import type { OpenAI } from "openai";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { agentRows, expectedOutcome, rowName, type Outcome, type Row } from "./decisionTable";

/**
 * A helper's approval path (a sub-agent, a background task, a scheduled run's helper: `runNestedAgent`)
 * against the decision table. Written against the code as it stood before ADR 0154's refactor, and
 * kept as its regression: it must pass before and after.
 */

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

const { runNestedAgent } = await import("../textGeneration/builtinTools/nestedAgent");
import type {
	NestedAgentDeps,
	NestedAgentSpec,
	SubAgentCallAsk,
} from "../textGeneration/builtinTools/nestedAgent";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";

const SERVERS = [
	{ name: "srv", url: "https://srv.test/mcp" },
	{ name: "Browser · on box", url: "machine://dev1/cerea-playwright?user=u" },
];
const MAPPING = {
	plain: { fnName: "plain", server: "srv", tool: "plain" },
	readOnly: {
		fnName: "readOnly",
		server: "srv",
		tool: "readOnly",
		annotations: { readOnlyHint: true },
	},
	readOnlyDestructive: {
		fnName: "readOnlyDestructive",
		server: "srv",
		tool: "readOnlyDestructive",
		annotations: { readOnlyHint: true, destructiveHint: true },
	},
	ownGate: {
		fnName: "ownGate",
		server: "Browser · on box",
		tool: "ownGate",
		annotations: { readOnlyHint: true },
	},
};
const DEFS = Object.keys(MAPPING).map((name) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object", properties: {} } },
}));

/** An upstream that asks for one call, then answers. */
function upstream(callName: string) {
	let next = 0;
	const requests: Array<{ messages: Array<{ role: string; content?: string | null }> }> = [];
	const create = vi.fn(async (req: (typeof requests)[number]) => {
		requests.push({ messages: [...req.messages] });
		const calling = next === 0;
		next += 1;
		return {
			choices: [
				{
					finish_reason: calling ? "tool_calls" : "stop",
					message: {
						content: calling ? null : "done",
						tool_calls: calling
							? [{ id: "call_1", type: "function", function: { name: callName, arguments: "{}" } }]
							: [],
					},
				},
			],
			usage: { total_tokens: 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

async function observe(row: Row): Promise<{ outcome: Outcome; reviewed: boolean }> {
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockResolvedValue({ text: "mcp ok", isError: false, content: [] });
	const reviews: string[] = [];
	const reviewer: ToolReviewer | undefined =
		row.reviewer === "none"
			? undefined
			: {
					review: async (ask) => {
						reviews.push(ask.tool);
						if (row.reviewer === "throws") throw new Error("down");
						return row.reviewer === "allow"
							? { allow: true, reason: "ok" }
							: { allow: false, reason: "not sure" };
					},
				};
	const pauses: Array<{ paused: PausedNestedRun; ask: SubAgentCallAsk }> = [];
	const { openai, requests } = upstream(row.tool);
	const server = row.tool === "ownGate" ? "Browser · on box" : "srv";
	const deps: NestedAgentDeps = {
		openai,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: { Authorization: "Bearer person-token", "ChatUI-Conversation-ID": "c1" },
		servers: SERVERS,
		mapping: MAPPING,
		mcpTools: DEFS,
		hostBuiltinTools: [],
		toolApproval: {
			policy: row.policy,
			approvedTools: new Set(row.granted ? [`${server}:${row.tool}`] : []),
			...(row.runKind === "subAgent" && row.relay ? { relay: true } : {}),
			...(row.runKind === "scheduled" ? { unattended: true } : {}),
			...(reviewer ? { reviewer } : {}),
		},
	};
	const spec: NestedAgentSpec = {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "system",
		task: "the brief",
		allowedTools: new Set(Object.keys(MAPPING)),
		maxIterations: 5,
		truncateOutput: (text) => text,
		stop: {
			contextWarn: "warn",
			contextMax: "ctx-max",
			iterationLimit: "iteration-limit",
			repetition: "repetition",
			budget: "budget-spent",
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
		// A sub-agent started by a turn may ask through the turn's card; a background task never can.
		...(row.runKind === "subAgent"
			? {
					relay: {
						pause: async (paused: PausedNestedRun, ask: SubAgentCallAsk) => {
							pauses.push({ paused, ask });
							return true;
						},
					},
				}
			: {}),
	};
	const result = await runNestedAgent(spec, { uuid: "u1", toolCallId: "t1" }, deps);
	const toolText =
		(requests[1]?.messages.find((m) => m.role === "tool")?.content as string | undefined) ?? "";
	let outcome: Outcome;
	if (pauses.length > 0 && "awaitingInput" in result) outcome = "card";
	else if (toolText.includes("this run is unattended")) outcome = "refused: unattended";
	else if (toolText.includes("a sub-agent cannot ask")) outcome = "refused: a sub-agent cannot ask";
	else if (row.tool === "ownGate") {
		// The managed browser keeps its own gate: "run" means the call got past decide() and reached it.
		// The spec's tool name is not a real browser tool, so the gate's own "not available" answer is the proof.
		if (!toolText.includes("is not available in this browser"))
			throw new Error(`the browser's gate was not reached: ${toolText}`);
		outcome = "run";
	} else if (mocks.callMcpTool.mock.calls.length > 0) outcome = "run";
	else throw new Error(`neither ran nor asked: ${JSON.stringify(result)} ${toolText}`);
	return { outcome, reviewed: reviews.length > 0 };
}

beforeEach(() => mocks.callMcpTool.mockReset());

describe("a helper's approval decision, row by row", () => {
	it.each(agentRows.map((row) => [rowName(row), row] as const))("%s", async (_name, row) => {
		expect(await observe(row)).toEqual(expectedOutcome(row));
	});
});
