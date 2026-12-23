/**
 * A sub-agent's requests go out on the turn's client, which names the chat in `x-session-id`. Each
 * run names itself instead, so that a routed alias keeps it on one target without moving the chat.
 */
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import type OpenAI from "openai";
import type { NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";

vi.mock("#lib/server/database.ts", () => ({
	collections: { nestedAgentCalls: { insertMany: async () => ({}) } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	getMcpToolTimeoutMs: () => 5_000,
	callMcpTool: async () => ({ text: "ok", isError: false, content: [] }),
}));

const { makeTruncator, runNestedAgent } = await import("../builtinTools/nestedAgent");
const { stopMessages, failureMessages } = await import("../builtinTools/delegateTool");

const conversationId = new ObjectId();
const keyOf = (toolCallId: string) =>
	`${conversationId}:${createHash("sha256").update(toolCallId).digest("hex").slice(0, 16)}`;

/** Runs one sub-agent that asks for a call needing approval, then resumes it; its requests' headers. */
async function sessionsOf(toolCallId: string, conversation?: ObjectId) {
	const sent: unknown[] = [];
	const create = async (_request: unknown, options: { headers: Record<string, unknown> }) => {
		sent.push(options.headers["x-session-id"]);
		const message =
			sent.length === 1
				? {
						tool_calls: [
							{ id: "c1", type: "function", function: { name: "srv_do", arguments: "{}" } },
						],
					}
				: { content: "done" };
		return { choices: [{ message, finish_reason: "stop" }] };
	};
	const kept: PausedNestedRun[] = [];
	const spec: NestedAgentSpec = {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "s",
		task: "do it",
		allowedTools: new Set(["srv_do"]),
		maxIterations: 5,
		truncateOutput: makeTruncator(1_000, 500, 200),
		stop: stopMessages("the task"),
		failure: failureMessages("Sub-agent"),
		progress: { start: "start", done: "done" },
		relay: {
			pause: async (paused) => {
				kept.push(paused);
				return true;
			},
		},
	};
	const ctx = {
		uuid: "u",
		toolCallId,
		...(conversation ? { conversationId: conversation } : {}),
	};
	const deps = {
		openai: { chat: { completions: { create } } } as unknown as OpenAI,
		completionBase: { model: "m", stream: true as const },
		requestHeaders: {},
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		mcpTools: [
			{
				type: "function" as const,
				function: { name: "srv_do", description: "do", parameters: { type: "object" } },
			},
		],
		hostBuiltinTools: [],
		toolApproval: { policy: "manual" as const, approvedTools: new Set<string>(), relay: true },
	};
	await runNestedAgent(spec, ctx, deps);
	expect(kept).toHaveLength(1);
	await runNestedAgent({ ...spec, resume: { paused: kept[0], allow: true } }, ctx, deps);
	return sent;
}

describe("a sub-agent's session", () => {
	it("is its own, the same after a resume, and different for another call", async () => {
		// An id a header could not carry as it is.
		const first = `call/é\n${"x".repeat(600)}`;
		expect(await sessionsOf(first, conversationId)).toEqual([keyOf(first), keyOf(first)]);
		expect(await sessionsOf("task:42", conversationId)).toEqual([
			keyOf("task:42"),
			keyOf("task:42"),
		]);
		expect(keyOf(first)).not.toBe(keyOf("task:42"));
		expect(keyOf(first)).not.toBe(conversationId.toString());
	});

	it("drops the client's header when there is no conversation", async () => {
		// `null` is how the SDK removes a default header from one request.
		expect(await sessionsOf("c")).toEqual([null, null]);
	});
});
