/**
 * A sub-agent that works for long outlasts the token it started with (`utils/freshAuth.ts`): its
 * requests, its tools and the tool reviewer it asks all get the current one.
 */
import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type OpenAI from "openai";
import type { BuiltinTool } from "../builtinTools/types";
import type { ToolReviewAsk } from "#lib/types/ChatToolReview.ts";

vi.mock("#lib/server/database.ts", () => ({
	collections: { nestedAgentCalls: { insertMany: async () => ({}) } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));

const { makeTruncator, runNestedAgent } = await import("../builtinTools/nestedAgent");
const { stopMessages, failureMessages } = await import("../builtinTools/delegateTool");

const call = (name: string, args = "{}") => ({
	id: `call_${name}`,
	type: "function" as const,
	function: { name, arguments: args },
});

describe("a sub-agent's token", () => {
	it("is refreshed for its requests, its tools and the reviewer", async () => {
		const sent: unknown[] = [];
		const replies = [{ tool_calls: [call("probe"), call("srv_do")] }, { content: "done" }];
		const create = vi.fn(async (_request: unknown, options: { headers?: unknown }) => {
			sent.push(options.headers);
			return { choices: [{ message: replies[sent.length - 1], finish_reason: "stop" }] };
		});
		const seen: string[] = [];
		const definition = {
			type: "function" as const,
			function: { name: "probe", description: "probe", parameters: { type: "object" } },
		};
		const probe: BuiltinTool = {
			name: "probe",
			definition,
			execute: async (_args, ctx) => {
				seen.push((await ctx.freshToken?.("turn-token")) ?? "none");
				return { resultText: "ok" };
			},
		};
		const asked: ToolReviewAsk[] = [];

		await runNestedAgent(
			{
				label: "delegate",
				displayName: "Sub-agent",
				systemPrompt: "s",
				task: "do it",
				allowedTools: new Set(["probe", "srv_do"]),
				maxIterations: 5,
				truncateOutput: makeTruncator(1_000, 500, 200),
				stop: stopMessages("the task"),
				failure: failureMessages("Sub-agent"),
				progress: { start: "start", done: "done" },
			},
			{ uuid: "u", toolCallId: "c", conversationId: new ObjectId() },
			{
				openai: { chat: { completions: { create } } } as unknown as OpenAI,
				completionBase: { model: "m", stream: true },
				requestHeaders: { Authorization: "Bearer turn-token" },
				refreshAuth: async (headers) => ({ ...headers, Authorization: "Bearer fresh-token" }),
				servers: [{ name: "srv", url: "https://srv.test/mcp" }],
				mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
				mcpTools: [
					{
						type: "function",
						function: { name: "srv_do", description: "do", parameters: { type: "object" } },
					},
				],
				hostBuiltinTools: [probe],
				toolApproval: {
					policy: "manual",
					approvedTools: new Set(),
					reviewer: {
						review: async (ask) => {
							asked.push(ask);
							return { allow: false, reason: "no" };
						},
					},
				},
			}
		);

		const fresh = { Authorization: "Bearer fresh-token", "x-session-id": expect.any(String) };
		expect(sent).toEqual([fresh, fresh]);
		expect(seen).toEqual(["fresh-token"]);
		expect(await asked[0]?.freshToken?.("turn-token")).toBe("fresh-token");
	});
});
