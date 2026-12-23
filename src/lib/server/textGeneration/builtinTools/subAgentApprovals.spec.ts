/**
 * A helper (sub-agent) that meets a call the person has to approve pauses, asks through the parent
 * turn's card and carries on when the turn resumes (ADR 0147, C317). Everything is real except the
 * model upstream and the connector: the database, the approval prompts, the answer path
 * (`resumeParkedToolCall`), the paused loop and its resumption. A "restart" is a second set of
 * tools, built from nothing, that picks the run up from what the database holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { OpenAI } from "openai";

const mocks = vi.hoisted(() => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool: mocks.callMcpTool,
	getMcpToolTimeoutMs: () => 5_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));

import { collections, ready } from "#lib/server/database.ts";
import { endRoundOnStop } from "#lib/server/generation/parkedSweeper.ts";
import { resumeParkedToolCall } from "#lib/server/mcp/resumeElicitation.ts";
import { createDelegateTools } from "./delegateTool";
import { pauseSubAgent, resumeAnsweredSubAgents } from "./subAgentApprovals";
import type { NestedAgentBuiltinTool, NestedAgentDeps } from "./nestedAgent";
import type { BuiltinToolContext } from "./types";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageSubAgentUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import {
	isMessageElicitationRequestUpdate,
	isMessageSubAgentUpdate,
} from "#lib/utils/messageUpdates.ts";

await ready;

const conversationId = new ObjectId();
const userId = new ObjectId();
const messageId = "asst-1";

type Req = { messages: Array<{ role: string; content?: string | null }> };

/**
 * A model that works out what to do from the thread it is sent, so it answers the same whichever
 * process sends it, and whichever of several helpers: a thread with no tool result yet calls the
 * connector's writing tool with its task; one with a result answers.
 */
function model(opts: { calls?: (task: string) => Array<{ name: string; args: object }> } = {}) {
	const create = vi.fn(async (req: Req) => {
		const task = String(req.messages.find((m) => m.role === "user")?.content ?? "");
		const results = req.messages.filter((m) => m.role === "tool");
		const calls =
			results.length === 0 ? (opts.calls?.(task) ?? [{ name: "srv_write", args: { task } }]) : [];
		const resultText = results.map((m) => String(m.content)).join(" | ");
		return {
			choices: [
				{
					finish_reason: calls.length ? "tool_calls" : "stop",
					message: {
						content: calls.length ? null : `answer for ${task}: ${resultText}`,
						tool_calls: calls.map((call, index) => ({
							id: `call_${index}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.args) },
						})),
					},
				},
			],
			usage: { total_tokens: 10 },
		};
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, create };
}

const writeDef = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object", properties: {} } },
});

/** One "process": tools bound to a turn's plumbing, with the grants it read at its start. */
function process_(upstream: OpenAI, approved: string[] = []) {
	const [delegate] = createDelegateTools({ models: [], research: false }) as [
		NestedAgentBuiltinTool,
	];
	const deps: NestedAgentDeps = {
		openai: upstream,
		completionBase: { model: "test/model", stream: true },
		requestHeaders: {},
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: {
			srv_write: { fnName: "srv_write", server: "srv", tool: "write" },
			srv_other: { fnName: "srv_other", server: "srv", tool: "other" },
		},
		mcpTools: [writeDef("srv_write"), writeDef("srv_other")],
		hostBuiltinTools: [],
		toolApproval: { policy: "manual", approvedTools: new Set(approved), relay: true },
	};
	delegate.bind(deps);
	return { delegate, deps };
}

/** The parent turn's side: what the helper's call emits, collected like the stream would be. */
function turn(uuid: string) {
	const updates: MessageUpdate[] = [];
	const ctx: BuiltinToolContext = {
		uuid,
		toolCallId: `call-${uuid}`,
		conversationId,
		messageId,
		generationId: "gen-1",
		userId,
		elicitationSink: { conversationId, generationId: "gen-1", emit: (u) => updates.push(u) },
	};
	return { ctx, updates };
}

async function answer(elicitationId: string, action: "accept" | "decline", scope = "once") {
	await collections.mcpElicitations.updateOne(
		{ elicitationId },
		{
			$set: {
				status: "resolved",
				action,
				...(action === "accept" ? { content: { scope } } : {}),
				resolvedAt: new Date(),
			},
		}
	);
	return resumeParkedToolCall({ conversationId, elicitationId, viaServer: true });
}

const pendingPrompts = () =>
	collections.mcpElicitations.find({ conversationId, status: "pending" }).toArray();

async function drain(gen: AsyncGenerator<MessageUpdate, void, undefined>) {
	const out: MessageUpdate[] = [];
	for await (const update of gen) out.push(update);
	return out;
}

const resultOf = (updates: MessageUpdate[], uuid: string) =>
	updates.find(
		(u) =>
			u.type === MessageUpdateType.Tool &&
			(u.subtype === MessageToolUpdateType.Result || u.subtype === MessageToolUpdateType.Error) &&
			u.uuid === uuid
	);

beforeEach(async () => {
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockResolvedValue({ text: "wrote it", isError: false, content: [] });
});

afterEach(async () => {
	await collections.subAgentRuns.deleteMany({ conversationId });
	await collections.mcpElicitations.deleteMany({ conversationId });
	await collections.parkedCalls.deleteMany({ conversationId });
	await collections.turnStates.deleteMany({ conversationId });
	await collections.conversations.deleteMany({ _id: conversationId });
});

describe("a helper that needs the person's approval (ADR 0147)", () => {
	it("pauses and opens the card in the parent turn, labelled as the helper's; nothing runs", async () => {
		const { delegate } = process_(model().openai);
		const { ctx, updates } = turn("d1");

		const result = await delegate.execute({ task: "Update the note with the notes" }, ctx);

		expect(result).toEqual({ awaitingInput: true });
		expect(mocks.callMcpTool).not.toHaveBeenCalled();

		const [prompt, ...others] = await pendingPrompts();
		expect(others).toHaveLength(0);
		expect(prompt.request.helper).toEqual({
			kind: "delegate",
			title: "Update the note with the notes",
		});
		expect(prompt.request.toolApproval?.tool).toBe("srv:write");
		// The ask belongs to the parent's call, so the turn parks on it like any other approval.
		expect(prompt.pending).toMatchObject({
			kind: "tool-approval",
			tool: "srv:write",
			toolUuid: "d1",
			toolCallId: "call-d1",
			messageId,
			queue: [],
		});

		// What the parent turn's stream shows: the card waiting, the ask, the turn parked, no result.
		const card = updates.filter(isMessageSubAgentUpdate).at(-1) as MessageSubAgentUpdate;
		expect(card).toMatchObject({ uuid: "d1", status: "waiting" });
		expect(updates.some(isMessageElicitationRequestUpdate)).toBe(true);
		expect(updates).toContainEqual(
			expect.objectContaining({ type: MessageUpdateType.TurnState, state: "awaiting_input" })
		);
		expect(resultOf(updates, "d1")).toBeUndefined();

		const run = await collections.subAgentRuns.findOne({ conversationId });
		expect(run).toMatchObject({
			status: "waiting",
			tool: "delegate",
			toolUuid: "d1",
			elicitationId: prompt.elicitationId,
		});
		expect(run?.paused.round.waiting.map((c) => c.name)).toEqual(["srv_write"]);
	});

	it("asks nothing once the turn was stopped", async () => {
		const { delegate } = process_(model().openai);
		const { ctx } = turn("d1");
		const stop = new AbortController();
		// Stopped while the round that needs the approval was on its way.
		const upstream = model({
			calls: () => {
				stop.abort();
				return [{ name: "srv_write", args: {} }];
			},
		});
		delegate.bind({ ...process_(upstream.openai).deps });

		await delegate.execute({ task: "Update the note" }, { ...ctx, abortSignal: stop.signal });

		expect(await pendingPrompts()).toHaveLength(0);
		expect(await collections.subAgentRuns.countDocuments({ conversationId })).toBe(0);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
	});

	it.each(["before it asks", "while it asks"])(
		"withdraws the ask when stopped %s",
		async (when) => {
			const stop = new AbortController();
			const { ctx, updates } = turn("d1");
			if (when === "before it asks") stop.abort();
			const asked = await pauseSubAgent({
				ctx: { ...ctx, abortSignal: stop.signal },
				tool: "delegate",
				params: { title: "A job", allowed: ["srv_write"] },
				paused: {} as never,
				ask: { tool: "srv:write", args: {}, mcp: { server: "srv", toolName: "write" } },
				card: {
					waiting: () => stop.abort(),
					running: () => undefined,
					snapshot: () => ({}) as never,
				},
			});

			expect(asked).toBe(false);
			expect(await pendingPrompts()).toHaveLength(0);
			expect(await collections.subAgentRuns.countDocuments({ conversationId })).toBe(0);
			expect(await collections.turnStates.countDocuments({ conversationId })).toBe(0);
			expect(updates).toEqual([]);
		}
	);

	it("a Stop ends a helper that carries on, while its model is still working", async () => {
		const first = process_(model().openai);
		const { ctx } = turn("d1");
		await first.delegate.execute({ task: "Update the note" }, ctx);
		const [prompt] = await pendingPrompts();
		await answer(prompt.elicitationId, "accept");

		const stop = new AbortController();
		const create = vi.fn(
			(_req: unknown, opts?: { signal?: AbortSignal }) =>
				new Promise((_, reject) => {
					opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
					stop.abort();
				})
		);
		const second = process_({ chat: { completions: { create } } } as unknown as OpenAI);
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				generationId: "gen-2",
				tools: [second.delegate],
				abortSignal: stop.signal,
			})
		);

		expect(create).toHaveBeenCalledTimes(1);
		expect(updates.filter(isMessageSubAgentUpdate).at(-1)?.status).toBe("stopped");
		expect(resultOf(updates, "d1")).toMatchObject({ subtype: MessageToolUpdateType.Error });
	});

	it("carries on as the session the turn now runs as, not the one that started it", async () => {
		// Asks to write, and once that is done asks for another call.
		const create = vi.fn(async (req: Req) => {
			const done = req.messages.filter((m) => m.role === "tool").length;
			return {
				choices: [
					{
						finish_reason: "tool_calls",
						message: {
							content: null,
							tool_calls: [
								{
									id: `call_${done}`,
									type: "function",
									function: { name: done ? "srv_other" : "srv_write", arguments: "{}" },
								},
							],
						},
					},
				],
				usage: { total_tokens: 10 },
			};
		});
		const upstream = { chat: { completions: { create } } } as unknown as OpenAI;
		const first = process_(upstream);
		const { ctx } = turn("d1");
		await first.delegate.execute({ task: "Update the note" }, { ...ctx, sessionId: "asker" });
		const [prompt] = await pendingPrompts();
		await answer(prompt.elicitationId, "accept");

		const second = process_(upstream);
		await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				generationId: "gen-2",
				sessionId: "answerer",
				tools: [second.delegate],
			})
		);

		const [next] = await pendingPrompts();
		expect(next.pending).toMatchObject({ sessionId: "answerer" });
	});

	it("still has the connector tools it loaded after a pause, and only those", async () => {
		const loader = (deps: NestedAgentDeps, connectors: { version: number }) =>
			deps.hostBuiltinTools.push({
				name: "load_tools",
				definition: writeDef("load_tools"),
				execute: async () => {
					deps.mapping.maps_find = { fnName: "maps_find", server: "srv", tool: "find" };
					deps.mcpTools.push(writeDef("maps_find"));
					connectors.version += 1;
					return { resultText: "Loaded." };
				},
			});
		const offered: string[][] = [];
		const scripted = (rounds: string[]) => {
			let next = 0;
			const create = vi.fn(async (req: { tools?: Array<{ function: { name: string } }> }) => {
				offered.push((req.tools ?? []).map((t) => t.function.name));
				const name = rounds[next++];
				return {
					choices: [
						{
							finish_reason: name ? "tool_calls" : "stop",
							message: {
								content: name ? null : "done",
								tool_calls: name
									? [{ id: `c${next}`, type: "function", function: { name, arguments: "{}" } }]
									: [],
							},
						},
					],
					usage: { total_tokens: 10 },
				};
			});
			return { chat: { completions: { create } } } as unknown as OpenAI;
		};
		const first = process_(scripted(["load_tools", "maps_find"]));
		const connectors = { version: 0 };
		const deps = { ...first.deps, connectors };
		loader(deps, connectors);
		first.delegate.bind(deps);
		const { ctx } = turn("d1");
		// `srv_write` and `srv_other` are on offer in the turn, and left out for this helper.
		await first.delegate.execute({ task: "Find the place", tools: ["load_tools"] }, ctx);
		const [prompt] = await pendingPrompts();
		await answer(prompt.elicitationId, "accept");
		offered.length = 0;

		// The turn that resumes has the connector from the start: it is loaded in the conversation.
		const second = process_(scripted([]));
		loader(second.deps, { version: 0 });
		second.deps.mapping.maps_find = { fnName: "maps_find", server: "srv", tool: "find" };
		second.deps.mcpTools.push(writeDef("maps_find"));
		await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				generationId: "gen-2",
				tools: [second.delegate],
			})
		);

		expect(offered).toEqual([["load_tools", "maps_find"]]);
	});

	it("on allow the call runs and the helper carries on and answers, in a process that never saw it pause", async () => {
		const upstream = model();
		const first = process_(upstream.openai);
		const { ctx } = turn("d1");
		await first.delegate.execute({ task: "Update the note" }, ctx);
		const [prompt] = await pendingPrompts();

		const answered = await answer(prompt.elicitationId, "accept");
		// The click records the decision; it does not run the call, and the parent's call has no result yet.
		expect(answered.parkedAgain).toBeUndefined();
		expect(resultOf(answered.updates, "d1")).toBeUndefined();
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect(await collections.subAgentRuns.findOne({ conversationId })).toMatchObject({
			status: "answered",
			decision: { allow: true },
		});

		// The server restarts: nothing of the first process survives but what the database holds.
		const second = process_(upstream.openai);
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				generationId: "gen-2",
				tools: [second.delegate],
			})
		);

		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(mocks.callMcpTool.mock.calls[0][1]).toBe("write");
		expect(mocks.callMcpTool.mock.calls[0][2]).toEqual({ task: "Update the note" });
		const result = resultOf(updates, "d1");
		expect(result).toMatchObject({ subtype: MessageToolUpdateType.Result });
		expect(JSON.stringify(result)).toContain("answer for Update the note");
		expect(JSON.stringify(result)).toContain("wrote it");
		expect(updates.filter(isMessageSubAgentUpdate).at(-1)).toMatchObject({
			uuid: "d1",
			status: "done",
		});
		expect(await collections.subAgentRuns.findOne({ conversationId })).toMatchObject({
			status: "done",
		});
		// A run that was carried on is not carried on a second time.
		expect(
			await drain(
				resumeAnsweredSubAgents({
					conversationId,
					messageId,
					tools: [second.delegate],
				})
			)
		).toEqual([]);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
	});

	it("on deny the call never runs and the helper carries on with the usual refusal", async () => {
		const upstream = model();
		const first = process_(upstream.openai);
		await first.delegate.execute({ task: "Update the note" }, turn("d1").ctx);
		const [prompt] = await pendingPrompts();

		await answer(prompt.elicitationId, "decline");
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				tools: [process_(upstream.openai).delegate],
			})
		);

		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		const result = resultOf(updates, "d1");
		expect(result).toMatchObject({ subtype: MessageToolUpdateType.Result });
		expect(JSON.stringify(result)).toContain("declined");
		expect(updates.filter(isMessageSubAgentUpdate).at(-1)).toMatchObject({ status: "done" });
	});

	it("two helpers with a pending call queue up: one card at a time, in order", async () => {
		const upstream = model();
		const { delegate } = process_(upstream.openai);
		const one = turn("d1");
		const two = turn("d2");

		const results = await Promise.all([
			delegate.execute({ task: "First job please" }, one.ctx),
			delegate.execute({ task: "Second job please" }, two.ctx),
		]);
		expect(results).toEqual([{ awaitingInput: true }, { awaitingInput: true }]);

		// One card shows; the other helper's ask waits behind it.
		const shown = await pendingPrompts();
		expect(shown).toHaveLength(1);
		const runs = await collections.subAgentRuns.find({ conversationId }).toArray();
		expect(runs).toHaveLength(2);
		expect(runs.every((run) => run.status === "waiting")).toBe(true);
		const first = shown[0];
		if (first.pending?.kind !== "tool-approval") throw new Error("expected a tool approval");
		expect(first.pending.queue).toHaveLength(1);
		const queuedRunId = first.pending.queue[0].subAgent?.runId;
		expect(queuedRunId).toBeDefined();
		expect(queuedRunId).not.toBe(first.pending.subAgent?.runId);
		// Only the one that opened has an ask of its own so far.
		const queuedRun = runs.find((run) => run.runId === queuedRunId);
		expect(queuedRun?.elicitationId).toBeUndefined();

		// Answering the first opens the second, as the main turn's queue does; the first helper is not
		// carried on until the whole round is answered.
		const afterFirst = await answer(first.elicitationId, "accept");
		expect(afterFirst.parkedAgain).toBe(true);
		const next = await pendingPrompts();
		expect(next).toHaveLength(1);
		expect(next[0].elicitationId).not.toBe(first.elicitationId);
		expect(next[0].request.helper?.title).toBe(queuedRun?.params.title);
		expect(afterFirst.updates.some(isMessageElicitationRequestUpdate)).toBe(true);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
		expect((await collections.subAgentRuns.findOne({ runId: queuedRunId }))?.elicitationId).toBe(
			next[0].elicitationId
		);

		await answer(next[0].elicitationId, "accept");
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				tools: [process_(upstream.openai).delegate],
			})
		);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(resultOf(updates, "d1"))).toContain("answer for First job please");
		expect(JSON.stringify(resultOf(updates, "d2"))).toContain("answer for Second job please");
	});

	it("'allow for this conversation' carries into the helper queued behind and into later calls", async () => {
		const upstream = model();
		const { delegate } = process_(upstream.openai);
		await Promise.all([
			delegate.execute({ task: "First job please" }, turn("d1").ctx),
			delegate.execute({ task: "Second job please" }, turn("d2").ctx),
		]);
		const [shown] = await pendingPrompts();

		const answered = await answer(shown.elicitationId, "accept", "conversation");

		// The same click covers the second helper's call: no second card.
		expect(answered.grantedTools).toEqual(["srv:write"]);
		expect(answered.parkedAgain).toBeUndefined();
		expect(await pendingPrompts()).toHaveLength(0);
		const runs = await collections.subAgentRuns.find({ conversationId }).toArray();
		expect(runs.map((r) => r.status)).toEqual(["answered", "answered"]);

		// And the resumed process, reading the conversation's grants, runs a later call of the same
		// tool without asking.
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				tools: [process_(upstream.openai, ["srv:write"]).delegate],
			})
		);
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(2);
		expect(resultOf(updates, "d1")).toBeDefined();
		expect(resultOf(updates, "d2")).toBeDefined();
	});

	it("asks again when the carried-on helper meets another writing call, one card at a time", async () => {
		const upstream = model();
		const twoWrites = (task: string) => [
			{ name: "srv_write", args: { task, n: 1 } },
			{ name: "srv_other", args: { task, n: 2 } },
		];
		const { delegate } = process_(model({ calls: twoWrites }).openai);
		await delegate.execute({ task: "Do two things" }, turn("d1").ctx);
		const [first] = await pendingPrompts();
		expect(first.request.toolApproval?.tool).toBe("srv:write");
		await answer(first.elicitationId, "accept");

		const asking = turn("d1");
		const updates = await drain(
			resumeAnsweredSubAgents({
				conversationId,
				messageId,
				generationId: "gen-2",
				tools: [process_(model({ calls: twoWrites }).openai).delegate],
			})
		);

		// The first call ran; the second is asked about, in a new card, and the helper waits again.
		expect(mocks.callMcpTool).toHaveBeenCalledTimes(1);
		expect(resultOf(updates, "d1")).toBeUndefined();
		const [second] = await pendingPrompts();
		expect(second.request.toolApproval?.tool).toBe("srv:other");
		expect(second.request.helper).toBeDefined();
		expect(updates.filter(isMessageSubAgentUpdate).at(-1)).toMatchObject({ status: "waiting" });
		expect(asking.updates).toEqual([]);
		void upstream;
	});

	it("a Stop while a helper waits ends it cleanly: no card left open, nothing runs later", async () => {
		const upstream = model();
		const { delegate } = process_(upstream.openai);
		await collections.conversations.insertOne({
			_id: conversationId,
			userId,
			model: "test/model",
			title: "t",
			rootMessageId: "sys",
			messages: [
				{ id: "sys", from: "system", content: "", children: ["u1"] },
				{ id: "u1", from: "user", content: "go", ancestors: ["sys"], children: [messageId] },
				{
					id: messageId,
					from: "assistant",
					content: "",
					ancestors: ["sys", "u1"],
					children: [],
					updates: [],
				},
			],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await delegate.execute({ task: "Update the note" }, turn("d1").ctx);
		const [prompt] = await pendingPrompts();

		await endRoundOnStop(conversationId);

		expect(await pendingPrompts()).toHaveLength(0);
		expect(
			(await collections.mcpElicitations.findOne({ elicitationId: prompt.elicitationId }))?.stopped
		).toBe(true);
		expect(await collections.subAgentRuns.findOne({ conversationId })).toMatchObject({
			status: "abandoned",
		});
		// The helper's card says it was stopped, in what the turn keeps.
		const stored = await collections.conversations.findOne({ _id: conversationId });
		const card = stored?.messages
			.find((m) => m.id === messageId)
			?.updates?.filter(isMessageSubAgentUpdate)
			.at(-1);
		expect(card).toMatchObject({ uuid: "d1", status: "stopped" });
		// Nothing is left to carry on, and a late answer to the stopped card does nothing.
		expect(
			await drain(
				resumeAnsweredSubAgents({
					conversationId,
					messageId,
					tools: [process_(upstream.openai).delegate],
				})
			)
		).toEqual([]);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
	});

	it("stays as before for a turn that cannot ask: a scheduled run's helper is refused, never paused", async () => {
		const upstream = model();
		const [delegate] = createDelegateTools({ models: [], research: false }) as [
			NestedAgentBuiltinTool,
		];
		delegate.bind({
			openai: upstream.openai,
			completionBase: { model: "test/model", stream: true },
			requestHeaders: {},
			servers: [{ name: "srv", url: "https://srv.test/mcp" }],
			mapping: { srv_write: { fnName: "srv_write", server: "srv", tool: "write" } },
			mcpTools: [writeDef("srv_write")],
			hostBuiltinTools: [],
			// What runMcpFlow passes for a scheduled run: manual, nobody to ask.
			toolApproval: { policy: "manual", approvedTools: new Set(), relay: false },
		});

		const result = await delegate.execute({ task: "Update the note" }, turn("d1").ctx);

		expect("resultText" in result && result.resultText).toContain("needs the person's approval");
		expect(await pendingPrompts()).toHaveLength(0);
		expect(await collections.subAgentRuns.countDocuments({ conversationId })).toBe(0);
		expect(mocks.callMcpTool).not.toHaveBeenCalled();
	});
});
