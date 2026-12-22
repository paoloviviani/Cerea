/** What a `delegate` call keeps of its run, through the real tool, loop and database. */
import { ObjectId } from "mongodb";
import type { OpenAI } from "openai";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { requestHandoff } from "#lib/server/backgroundTasks/liveSubAgents.ts";
import type { SubAgentTranscript } from "#lib/types/SubAgentTranscript.ts";
import { createDelegateTools } from "./delegateTool";
import type { NestedAgentBuiltinTool, NestedAgentDeps } from "./nestedAgent";
import type { BuiltinTool, BuiltinToolContext } from "./types";

const mocks = vi.hoisted(() => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/httpClient.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/mcp/httpClient.ts")>()),
	callMcpTool: mocks.callMcpTool,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.subAgentTranscripts.deleteMany({});
	await collections.subAgentRuns.deleteMany({});
	await collections.backgroundTasks.deleteMany({});
	// A transcript is only kept for a chat that is there.
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockResolvedValue({ text: "mcp ok", isError: false, content: [] });
});

type Reply = {
	content?: string;
	calls?: Array<{ name: string; args?: object }>;
	hang?: boolean;
};

function upstream(script: Reply[]) {
	let next = 0;
	const create = vi.fn(async (_req: unknown, options?: { signal?: AbortSignal }) => {
		const reply = script[Math.min(next, script.length - 1)];
		next += 1;
		if (reply.hang) {
			await new Promise((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		}
		return {
			choices: [
				{
					finish_reason: reply.calls ? "tool_calls" : "stop",
					message: {
						content: reply.content ?? null,
						tool_calls: (reply.calls ?? []).map((call, i) => ({
							id: `call_${next}_${i}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
						})),
					},
				},
			],
			usage: { total_tokens: 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, create };
}

const fetchTool: BuiltinTool = {
	name: "web_fetch",
	definition: {
		type: "function",
		function: { name: "web_fetch", description: "f", parameters: { type: "object" } },
	},
	execute: async () => ({ error: "the page could not be read" }),
};

const mcpDef = {
	type: "function" as const,
	function: { name: "srv_do", description: "do", parameters: { type: "object", properties: {} } },
};

function delegateWith(openai: OpenAI, extra: Partial<NestedAgentDeps> = {}, background = false) {
	const [delegate] = createDelegateTools({
		models: [{ id: "test/model", name: "Test Model" }],
		research: false,
		background,
	});
	delegate.bind({
		openai,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: {},
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		mcpTools: [mcpDef],
		hostBuiltinTools: [fetchTool],
		toolApproval: { policy: "always-allow", approvedTools: new Set() },
		...extra,
	} as NestedAgentDeps);
	return delegate as NestedAgentBuiltinTool;
}

const conversationId = new ObjectId();
const userId = new ObjectId();
const context = (extra: Partial<BuiltinToolContext> = {}) =>
	({
		uuid: "u1",
		toolCallId: "t1",
		conversationId,
		messageId: "m1",
		userId,
		elicitationSink: { emit: () => undefined },
		...extra,
	}) as unknown as BuiltinToolContext;

const BRIEF = "Compare the licences of library A and library B and report the differences.";

const stored = async (): Promise<SubAgentTranscript> => {
	const row = await collections.subAgentTranscripts.findOne({ conversationId, uuid: "u1" });
	expect(row).not.toBeNull();
	return row as SubAgentTranscript;
};
const shape = (row: SubAgentTranscript) =>
	row.entries.map((e) => (e.kind === "call" ? `call:${e.tool}:${e.outcome}` : e.kind));

describe("delegate: the transcript", () => {
	it("keeps the brief, what was written, each call with its result, and the answer as it was", async () => {
		const { openai } = upstream([
			{
				content: "Looking now.",
				calls: [
					{ name: "web_fetch", args: { url: "https://a.test/page" } },
					{ name: "srv_do" },
					{ name: "nope" },
				],
			},
			{ content: "The answer." },
		]);
		await delegateWith(openai).execute({ task: BRIEF }, context());
		const row = await stored();
		expect(row).toMatchObject({ status: "done", model: "Test Model", messageId: "m1" });
		expect(shape(row)).toEqual([
			"asked",
			"wrote",
			"call:web_fetch:error",
			"call:srv_do:ok",
			"call:nope:refused",
			"wrote",
		]);
		expect(row.entries.at(-1)).toEqual({ kind: "wrote", text: "The answer." });
		expect(row.entries[2]).toMatchObject({ result: "the page could not be read" });
	});

	it("says why a run failed", async () => {
		const { openai } = upstream([{ content: "" }]);
		await delegateWith(openai).execute({ task: BRIEF }, context());
		const row = await stored();
		expect(row.status).toBe("failed");
		expect(row.entries.at(-1)).toMatchObject({ kind: "note", failed: true });
	});

	it("keeps what it had when the turn is stopped", async () => {
		const { openai, create } = upstream([{ calls: [{ name: "srv_do" }] }, { hang: true }]);
		const stop = new AbortController();
		const run = delegateWith(openai).execute(
			{ task: BRIEF },
			context({ abortSignal: stop.signal })
		);
		await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		stop.abort();
		await run;
		const row = await stored();
		expect(row.status).toBe("stopped");
		expect(shape(row).slice(0, 2)).toEqual(["asked", "call:srv_do:ok"]);
	});

	it("keeps everything across a pause for approval and the run that resumes", async () => {
		const { openai } = upstream([
			{
				content: "Two calls.",
				calls: [{ name: "web_fetch", args: { url: "https://a.test" } }, { name: "srv_do" }],
			},
			{ content: "Done after you allowed it." },
		]);
		const delegate = delegateWith(openai, {
			toolApproval: { policy: "manual", approvedTools: new Set(), relay: true },
		});
		const paused = await delegate.execute({ task: BRIEF }, context());
		expect(paused).toEqual({ awaitingInput: true });
		const waiting = await stored();
		expect(waiting.status).toBe("waiting");
		expect(shape(waiting)).toEqual([
			"asked",
			"wrote",
			"call:web_fetch:error",
			"call:srv_do:pending",
		]);

		const run = await collections.subAgentRuns.findOne({ conversationId });
		if (!run) throw new Error("no paused run");
		await delegate.resumeRun?.({ ...run, decision: { allow: true } }, context());
		const done = await stored();
		expect(done.status).toBe("done");
		expect(shape(done)).toEqual([
			"asked",
			"wrote",
			"call:web_fetch:error",
			"call:srv_do:ok",
			"wrote",
		]);
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(1);
	});

	it("ends as moved to the background, without the note meant for the assistant", async () => {
		const { openai, create } = upstream([{ calls: [{ name: "srv_do" }] }, { hang: true }]);
		const delegate = delegateWith(openai, {}, true);
		const run = delegate.execute({ task: BRIEF }, context());
		await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		expect(
			await requestHandoff("u1", {
				userId: userId.toString(),
				conversationId: conversationId.toString(),
			})
		).toEqual({ ok: true });
		await run;
		const row = await stored();
		expect(row.status).toBe("background");
		expect(shape(row)).toEqual(["asked", "call:srv_do:ok"]);
	});

	it("keeps nothing for a run with no conversation", async () => {
		const { openai } = upstream([{ content: "answer" }]);
		await delegateWith(openai).execute(
			{ task: BRIEF },
			context({ conversationId: undefined, messageId: undefined })
		);
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("runs and answers when the transcript cannot be written", async () => {
		const down = () => {
			throw new Error("down");
		};
		const insert = vi.spyOn(collections.subAgentTranscripts, "insertOne").mockImplementation(down);
		const update = vi.spyOn(collections.subAgentTranscripts, "updateOne").mockImplementation(down);
		try {
			const { openai } = upstream([{ content: "answer" }]);
			const result = await delegateWith(openai).execute({ task: BRIEF }, context());
			expect(result).toEqual({ resultText: "answer" });
		} finally {
			insert.mockRestore();
			update.mockRestore();
		}
	});
});
