/**
 * Background tasks (ADR 0143) on the server: the real tools, runner, store and wake queue over a
 * scripted model. What is under test is the lifecycle (start, finish, fail, cancel, interrupt),
 * the limits and who may see a task, and that the chat is woken with the right words on the
 * right branch.
 */
import { ObjectId } from "mongodb";
import type { OpenAI } from "openai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { saveGrant } from "#lib/server/schedules/grants.ts";
import { setPersonKeyMigrationEnabledForTests } from "#lib/server/identity/personKey.ts";

const flags = vi.hoisted(() => ({
	max: 3,
	token: { ok: true, token: undefined } as
		| { ok: true; token: string | undefined }
		| { ok: false; reason: "missing" | "refused" | "error"; message: string },
	mcpError: "",
	turn: vi.fn(),
	notify: vi.fn(async () => ({})),
}));
vi.mock("#lib/server/backgroundTasks/limits.ts", () => ({
	maxRunningTasksPerUser: () => flags.max,
	backgroundTasksEnabled: () => true,
	DEFAULT_MAX_RUNNING_TASKS_PER_USER: 3,
}));
vi.mock("#lib/server/schedules/chatTurn.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/chatTurn.ts")>()),
	backgroundToken: async () => flags.token,
	driveTurn: async (input: unknown) => flags.turn(input),
}));
vi.mock("#lib/server/mcp/httpClient.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/httpClient.ts")>()),
	callMcpTool: async () => {
		throw new Error(flags.mcpError);
	},
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));
vi.mock("#lib/server/push/notify.ts", () => ({ notifyUser: flags.notify }));
vi.mock("../../../routes/conversation/+server", () => ({ POST: vi.fn() }));

const { scriptedTurn } = await import("#lib/server/schedules/testTurn.ts");
const { createBackgroundTaskTools } =
	await import("#lib/server/textGeneration/builtinTools/backgroundTaskTools.ts");
const { toDetail } = await import("./view");
const { recoverTasks, abortRunsOf, BACKGROUND_REFUSED, CONNECTOR_AUTH_FAILURE } =
	await import("./runner");
const { deleteConversationTasks, markInterrupted, finishRun, listTasks, takePending } =
	await import("./store");
const { runDueWakes, wakeHeader, wakeParent } = await import("#lib/server/code/chatWake.ts");
import type { driveTurn } from "#lib/server/schedules/chatTurn.ts";
import type { NestedAgentDeps } from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import type {
	BuiltinTool,
	BuiltinToolContext,
} from "#lib/server/textGeneration/builtinTools/types.ts";

type Person = Awaited<ReturnType<typeof createTestUser>>;
let person: Person;

type Reply = { content?: string | null; calls?: Array<{ name: string; args?: object }> };

/** A model that answers from a script; a function step may wait (a task that is still working). */
function scripted(script: Array<Reply | (() => Promise<Reply>)>) {
	let next = 0;
	type Msgs = Array<{ role: string; content?: unknown }>;
	const requests: Array<{ messages: Msgs; tools?: string[] }> = [];
	const create = vi.fn(
		async (req: { messages: Msgs; tools?: { function: { name: string } }[] }) => {
			requests.push({
				messages: [...req.messages],
				tools: req.tools?.map((tool) => tool.function.name),
			});
			const step = script[Math.min(next, script.length - 1)];
			next += 1;
			const reply = typeof step === "function" ? await step() : step;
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
				usage: { total_tokens: 10 },
			};
		}
	);
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

const searchTool = (): BuiltinTool => ({
	name: "web_search",
	definition: {
		type: "function",
		function: { name: "web_search", description: "search", parameters: { type: "object" } },
	},
	execute: async () => ({ resultText: "found: the sky is blue" }),
});

function depsFor(openai: OpenAI): NestedAgentDeps {
	return {
		openai,
		completionBase: { model: "m", stream: true },
		requestHeaders: {},
		servers: [],
		mapping: {},
		mcpTools: [],
		hostBuiltinTools: [searchTool()],
		toolApproval: { policy: "always-allow", approvedTools: new Set() },
	};
}

async function seedConversation(owner = person): Promise<ObjectId> {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [
			{ id: "r", from: "system", content: "", ancestors: [], children: ["u1"] },
			{ id: "u1", from: "user", content: "hi", ancestors: ["r"], children: ["a1", "a2"] },
			{ id: "a1", from: "assistant", content: "one", ancestors: ["r", "u1"], children: ["u2"] },
			{ id: "u2", from: "user", content: "more", ancestors: ["r", "u1", "a1"], children: ["a3"] },
			{
				id: "a3",
				from: "assistant",
				content: "three",
				ancestors: ["r", "u1", "a1", "u2"],
				children: [],
			},
			{ id: "a2", from: "assistant", content: "two", ancestors: ["r", "u1"], children: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

function toolsFor(deps: NestedAgentDeps) {
	const tools = createBackgroundTaskTools({ models: [] });
	for (const tool of tools) (tool as unknown as { bind(d: NestedAgentDeps): void }).bind(deps);
	const by = (name: string): BuiltinTool => {
		const found = tools.find((t) => t.name === name);
		if (!found) throw new Error(`no tool ${name}`);
		return found;
	};
	return {
		start: by("task_start"),
		read: by("task_read"),
		list: by("tasks"),
		cancel: by("task_cancel"),
		send: by("task_send"),
	};
}

const ctxFor = (
	conversationId: ObjectId,
	owner = person,
	messageId = "a1"
): BuiltinToolContext => ({
	uuid: "u",
	conversationId,
	userId: owner.user._id,
	toolCallId: "tc",
	messageId,
});

const text = (r: unknown): string =>
	"resultText" in (r as object)
		? (r as { resultText: string }).resultText
		: `ERR ${(r as { error: string }).error}`;
const idOf = (started: string): string => {
	const id = /task (\w{24})/.exec(started)?.[1];
	if (!id) throw new Error(`no task id in: ${started}`);
	return id;
};

async function until(check: () => Promise<boolean>, ms = 5_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("timed out waiting");
}
/**
 * The wake row is written after the task row settles, so a test that has waited for the task state
 * waits here for the wake too, instead of reading it once and racing the write.
 */
const wakeOf = async (conversationId: ObjectId) => {
	let wake = await collections.chatWakes.findOne({ conversationId });
	await until(async () => {
		wake = await collections.chatWakes.findOne({ conversationId });
		return !!wake?.tasks?.length;
	});
	return wake;
};
const taskById = async (id: string) => {
	const row = await collections.backgroundTasks.findOne({ _id: new ObjectId(id) });
	if (!row) throw new Error("no such task row");
	return row;
};
const stateOf = async (id: string) =>
	(await collections.backgroundTasks.findOne({ _id: new ObjectId(id) }))?.state;

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	flags.max = 3;
	flags.token = { ok: true, token: undefined };
	flags.turn.mockReset().mockImplementation(async () => scriptedTurn());
	flags.notify.mockClear();
	await cleanupTestData();
	await collections.backgroundTasks.deleteMany({});
	await collections.chatWakes.deleteMany({});
	person = await createTestUser();
});

afterEach(async () => {
	// Runs still going (a gate that never opened) must not outlive the case.
	const rows = await collections.backgroundTasks.find({}).toArray();
	await abortRunsOf(rows.map((r) => r.conversationId));
});

describe("listTasks", () => {
	it("lists the newest ones where there are more than it takes, oldest first", async () => {
		const userId = new ObjectId();
		const conversationId = new ObjectId();
		await collections.backgroundTasks.insertMany(
			Array.from({ length: 52 }, (_, i) => ({
				_id: new ObjectId(),
				userId,
				conversationId,
				title: `Task ${i}`,
				task: "brief",
				tools: [],
				state: "done" as const,
				thread: [],
				runs: 1,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
				updatedAt: new Date(),
			}))
		);
		const titles = (await listTasks(userId, conversationId)).map((task) => task.title);
		expect(titles).toHaveLength(50);
		expect(titles[0]).toBe("Task 2");
		expect(titles.at(-1)).toBe("Task 51");
	});
});

describe("task_start and the run", () => {
	it("says that an empty list is about background tasks, not sub-agents", async () => {
		const { list } = toolsFor({} as NestedAgentDeps);
		expect(text(await list.execute({}, ctxFor(new ObjectId())))).toContain(
			"sub-agents are listed by helpers"
		);
	});

	it("returns at once, runs to the end, keeps the thread and wakes the chat", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([
			{ calls: [{ name: "web_search", args: { query: "sky" } }] },
			{ content: "The sky is blue [https://example.org]." },
		]);
		const { start, read } = toolsFor(depsFor(openai));

		const started = text(
			await start.execute(
				{ title: "Sky", task: "Find the colour of the sky" },
				ctxFor(conversationId)
			)
		);
		expect(started).toContain("Started background task");
		const id = idOf(started);

		await until(async () => (await stateOf(id)) === "done");
		const row = await taskById(id);
		expect(row.result).toContain("The sky is blue");
		expect(row.runs).toBe(1);
		expect(row.originMessageId).toBe("a1");
		expect(row.runId).toBeUndefined();
		// The thread: the brief, the call, its result, the answer.
		expect(row.thread.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
		// The side view words the call as Cerea's own.
		expect(toDetail(row).thread).toContainEqual(
			expect.objectContaining({ tool: "web_search", builtin: true })
		);

		const readBack = text(await read.execute({ task_id: id }, ctxFor(conversationId)));
		expect(readBack).toContain("is done");
		expect(readBack).toContain("The sky is blue");

		const wake = await wakeOf(conversationId);
		expect(wake?.state).toBe("queued");
		expect(wake?.tasks).toEqual([
			{ taskId: id, title: "Sky", outcome: "done", originMessageId: "a1" },
		]);
	});

	it("a run that ends on an error is failed and wakes the chat", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([{ content: "" }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "Do something long" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "failed");
		const wake = await wakeOf(conversationId);
		expect(wake?.tasks?.[0].outcome).toBe("failed");
	});

	it("a tool that needs the user's approval is refused, and the task ends needing the user", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([
			{ calls: [{ name: "crm_lookup", args: { q: "x" } }] },
			{ content: "I could not look it up: it needs approval." },
		]);
		const deps = depsFor(openai);
		deps.mapping = { crm_lookup: { server: "crm", tool: "lookup" } } as never;
		deps.servers = [{ name: "crm", url: "http://crm.invalid" }] as never;
		deps.mcpTools = [
			{
				type: "function",
				function: { name: "crm_lookup", description: "look up", parameters: { type: "object" } },
			},
		];
		deps.toolApproval = { policy: "manual", approvedTools: new Set() };
		const { start } = toolsFor(deps);
		const id = idOf(
			text(await start.execute({ task: "Look the customer up" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "needs_user");
		const row = await taskById(id);
		expect(row.blocked).toEqual(["crm:lookup"]);
		expect(row.result).toContain("needs approval");
		const wake = await wakeOf(conversationId);
		expect(wake?.tasks?.[0].outcome).toBe("needs_user");
	});

	it("under Auto a task's writing call goes to the reviewer: sent on, the task ends needing the user", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([
			{ calls: [{ name: "crm_lookup", args: { q: "x" } }] },
			{ content: "It needs approval." },
		]);
		const deps = depsFor(openai);
		deps.mapping = { crm_lookup: { server: "crm", tool: "lookup" } } as never;
		deps.servers = [{ name: "crm", url: "http://crm.invalid" }] as never;
		deps.mcpTools = [
			{
				type: "function",
				function: { name: "crm_lookup", description: "look up", parameters: { type: "object" } },
			},
		];
		const review = vi.fn(async () => ({ allow: false as const, reason: "not sure" }));
		deps.toolApproval = { policy: "manual", approvedTools: new Set(), reviewer: { review } };
		const { start } = toolsFor(deps);
		const id = idOf(
			text(await start.execute({ task: "Look the customer up in the CRM" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "needs_user");
		expect(review).toHaveBeenCalledWith(
			{
				tool: "crm:lookup",
				args: { q: "x" },
				context: expect.objectContaining({
					modelPrompts: expect.stringContaining("Look the customer up in the CRM"),
				}),
			},
			expect.anything()
		);
		expect((await taskById(id)).blocked).toEqual(["crm:lookup"]);
	});

	it("under Auto a call the reviewer allows is not blocked", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([
			{ calls: [{ name: "crm_lookup", args: { q: "x" } }] },
			{ content: "Done." },
		]);
		const deps = depsFor(openai);
		deps.mapping = { crm_lookup: { server: "crm", tool: "lookup" } } as never;
		deps.servers = [{ name: "crm", url: "http://crm.invalid" }] as never;
		deps.mcpTools = [
			{
				type: "function",
				function: { name: "crm_lookup", description: "look up", parameters: { type: "object" } },
			},
		];
		const review = vi.fn(async () => ({ allow: true as const, reason: "ok" }));
		deps.toolApproval = { policy: "manual", approvedTools: new Set(), reviewer: { review } };
		const { start } = toolsFor(deps);
		const id = idOf(
			text(await start.execute({ task: "Look the customer up in the CRM" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) !== "running");
		expect(review).toHaveBeenCalledTimes(1);
		expect((await taskById(id)).blocked ?? []).toEqual([]);
	});

	it("refuses a start past the per-user limit, with a message, and counts only running tasks", async () => {
		flags.max = 1;
		const conversationId = await seedConversation();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { openai } = scripted([async () => (await gate, { content: "late" })]);
		const { start } = toolsFor(depsFor(openai));
		const first = text(
			await start.execute({ task: "First long job here" }, ctxFor(conversationId))
		);
		expect(first).toContain("Started");
		const second = text(
			await start.execute({ task: "Second long job here" }, ctxFor(conversationId))
		);
		expect(second).toContain("ERR");
		expect(second).toContain("1 background tasks running");
		expect(await collections.backgroundTasks.countDocuments({})).toBe(1);
		release();
		await until(
			async () => (await collections.backgroundTasks.countDocuments({ state: "running" })) === 0
		);
		// Finished tasks do not count: a new one starts.
		expect(
			text(await start.execute({ task: "Third long job here" }, ctxFor(conversationId)))
		).toContain("Started");
	});

	it("another user's limit and tasks are not touched", async () => {
		flags.max = 1;
		const other = await createTestUser();
		const mine = await seedConversation();
		const theirs = await seedConversation(other);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { openai } = scripted([async () => (await gate, { content: "late" })]);
		const { start, read, cancel } = toolsFor(depsFor(openai));
		expect(text(await start.execute({ task: "My long job here" }, ctxFor(mine)))).toContain(
			"Started"
		);
		const id = idOf(text(await start.execute({ task: "Their long job" }, ctxFor(theirs, other))));
		// Not theirs to read or cancel, and not another chat's either.
		expect(text(await read.execute({ task_id: id }, ctxFor(mine)))).toContain("no such task");
		expect(text(await cancel.execute({ task_id: id }, ctxFor(theirs, person)))).toContain(
			"no such task"
		);
		expect(text(await read.execute({ task_id: id }, ctxFor(theirs, other)))).toContain("working");
		release();
	});

	it("cancel stops a working task and wakes nothing", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([
			async () => {
				await new Promise((r) => setTimeout(r, 300));
				return { calls: [{ name: "web_search", args: { query: "x" } }] };
			},
		]);
		const { start, cancel, list } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "A long wait here" }, ctxFor(conversationId)))
		);
		expect(text(await list.execute({}, ctxFor(conversationId)))).toContain("working");
		expect(text(await cancel.execute({ task_id: id }, ctxFor(conversationId)))).toContain(
			"Cancelled"
		);
		expect(await stateOf(id)).toBe("cancelled");
		await new Promise((r) => setTimeout(r, 700));
		expect(await stateOf(id)).toBe("cancelled");
		expect(await collections.chatWakes.countDocuments({ conversationId })).toBe(0);
	});

	it("a stale run cannot write over a task that is no longer its own", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([{ content: "x" }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "A long wait here" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "done");
		const back = await finishRun(new ObjectId(id), "not-the-run", {
			state: "failed",
			error: "late",
		});
		expect(back).toBeNull();
		expect(await stateOf(id)).toBe("done");
	});
});

describe("the background grant", () => {
	const run = async (conversationId: ObjectId) => {
		const { openai, requests } = scripted([{ content: "Answer." }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "Find the sky colour" }, ctxFor(conversationId)))
		);
		return { id, requests };
	};

	it("runs when the grant gives a token", async () => {
		flags.token = { ok: true, token: "fresh" };
		const { id } = await run(await seedConversation());
		await until(async () => (await stateOf(id)) === "done");
	});

	it("a refused grant ends the task failed, with the reason, and wakes the chat; the model is never called", async () => {
		flags.token = { ok: false, reason: "refused", message: "x" };
		const conversationId = await seedConversation();
		const { id, requests } = await run(conversationId);
		await until(async () => (await stateOf(id)) === "failed");
		const row = await taskById(id);
		expect(row.error).toBe(BACKGROUND_REFUSED);
		expect(requests).toHaveLength(0);
		expect((await wakeOf(conversationId))?.tasks?.[0].outcome).toBe("failed");
	});

	it("a missing grant still runs a task started in the turn, on the turn's token", async () => {
		flags.token = { ok: false, reason: "missing", message: "x" };
		const { id } = await run(await seedConversation());
		await until(async () => (await stateOf(id)) === "done");
	});

	it("an error reading the grant also lets a task started in the turn run", async () => {
		flags.token = { ok: false, reason: "error", message: "x" };
		const { id } = await run(await seedConversation());
		await until(async () => (await stateOf(id)) === "done");
	});

	it("a run that starts outside its turn with no grant ends needing the user, with the schedules' words", async () => {
		const conversationId = await seedConversation();
		const { startRun } = await import("./runner");
		const { createTask } = await import("./store");
		const { NEEDS_GRANT } = await import("#lib/server/schedules/grants.ts");
		const { openai, requests } = scripted([{ content: "Answer." }]);
		const created = await createTask({
			userId: person.user._id,
			conversationId,
			title: "Later",
			task: "Find the sky colour",
			tools: ["web_search"],
		});
		flags.token = { ok: false, reason: "missing", message: "x" };
		startRun(created.task, created.runId, {
			deps: depsFor(openai),
			models: [],
			allowed: new Set(["web_search"]),
			withinTurn: false,
		});
		await until(async () => (await stateOf(created.task._id.toString())) === "needs_user");
		expect((await taskById(created.task._id.toString())).error).toBe(NEEDS_GRANT);
		expect(requests).toHaveLength(0);
		expect((await wakeOf(conversationId))?.tasks?.[0].outcome).toBe("needs_user");
	});
});

describe("connector credentials", () => {
	it("a connector that refuses its sign-in ends the task needing the user, naming it", async () => {
		flags.mcpError = "401 Unauthorized";
		const conversationId = await seedConversation();
		const { openai } = scripted([
			{ calls: [{ name: "crm_lookup", args: { q: "x" } }] },
			{ content: "The CRM would not let me in." },
		]);
		const deps = depsFor(openai);
		deps.mapping = { crm_lookup: { server: "crm", tool: "lookup" } } as never;
		deps.servers = [{ name: "crm", url: "http://crm.invalid" }] as never;
		deps.mcpTools = [
			{
				type: "function",
				function: { name: "crm_lookup", description: "look up", parameters: { type: "object" } },
			},
		];
		const { start } = toolsFor(deps);
		const id = idOf(
			text(await start.execute({ task: "Look the customer up" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "needs_user");
		const row = await taskById(id);
		expect(row.error).toContain("(crm)");
		expect(row.result).toContain("CRM");
	});

	it("tells an authentication failure from other errors", () => {
		for (const bad of [
			"401 Unauthorized",
			"HTTP 403",
			"invalid_token",
			"Token expired",
			"authentication failed",
		]) {
			expect(CONNECTOR_AUTH_FAILURE.test(bad), bad).toBe(true);
		}
		for (const fine of ["timeout after 120s", "HTTP 500", "page 4010 not found", "no results"]) {
			expect(CONNECTOR_AUTH_FAILURE.test(fine), fine).toBe(false);
		}
	});
});

describe("restart", () => {
	it("marks running tasks interrupted and wakes their chats", async () => {
		const conversationId = await seedConversation();
		const _id = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id,
			userId: person.user._id,
			conversationId,
			originMessageId: "a1",
			title: "Long read",
			task: "read it all",
			tools: ["web_search"],
			state: "running",
			thread: [{ role: "user", content: "read it all" }],
			runs: 1,
			runId: "gone",
			heartbeatAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		expect(await recoverTasks(true)).toBe(1);
		expect(await stateOf(_id.toString())).toBe("interrupted");
		const wake = await collections.chatWakes.findOne({ conversationId });
		expect(wake?.tasks?.[0]).toMatchObject({ taskId: _id.toString(), outcome: "interrupted" });
	});

	it("later sweeps only take tasks whose heartbeat stopped", async () => {
		const conversationId = await seedConversation();
		const base = {
			userId: person.user._id,
			conversationId,
			title: "t",
			task: "t",
			tools: [],
			state: "running" as const,
			thread: [],
			runs: 1,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		const alive = new ObjectId();
		const dead = new ObjectId();
		await collections.backgroundTasks.insertMany([
			{ ...base, _id: alive, runId: "a", heartbeatAt: new Date() },
			{ ...base, _id: dead, runId: "b", heartbeatAt: new Date(Date.now() - 10 * 60_000) },
		]);
		const marked = await markInterrupted(120_000);
		expect(marked.map((t) => t._id.toString())).toEqual([dead.toString()]);
	});
});

describe("the wake", () => {
	it("names the task and never its text, and frames it for the conversation's current context", () => {
		const header = wakeHeader(
			[],
			[{ taskId: "a".repeat(24), title: 'Sky "[x]"', outcome: "done" }]
		);
		expect(header).toContain('Background task "Sky x" finished');
		expect(header).toContain("task_read");
		expect(header).toContain("moved on");
		expect(header).not.toContain("[x]");
	});

	it("continues the branch that started the task, down to its newest message", () => {
		const messages = [
			{ id: "r", children: ["u1"] },
			{ id: "u1", children: ["a1", "a2"] },
			{ id: "a1", children: ["u2"] },
			{ id: "u2", children: ["a3"] },
			{ id: "a3", children: [] },
			{ id: "a2", children: [] },
		];
		expect(
			wakeParent(messages, [{ taskId: "t", title: "t", outcome: "done", originMessageId: "a1" }])
		).toBe("a3");
		expect(
			wakeParent(messages, [{ taskId: "t", title: "t", outcome: "done", originMessageId: "a2" }])
		).toBe("a2");
		// An origin that is gone falls back to the last message.
		expect(
			wakeParent(messages, [{ taskId: "t", title: "t", outcome: "done", originMessageId: "zz" }])
		).toBe("a2");
		expect(wakeParent(messages, [])).toBe("a2");
	});

	it("runs a turn on the origin's branch with the task header", async () => {
		const conversationId = await seedConversation();
		await saveGrant(person.user._id, {
			refresh_token: "rt",
			access_token: "at",
			expires_at: Math.floor((Date.now() + 3600_000) / 1000),
		} as never);
		const { openai } = scripted([{ content: "Answer." }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(
				await start.execute({ title: "Sky", task: "Find the sky colour" }, ctxFor(conversationId))
			)
		);
		await until(async () => (await stateOf(id)) === "done");
		expect(await wakeOf(conversationId)).toBeTruthy();
		expect(await runDueWakes(new Date(Date.now() + 120_000))).toBe(1);
		expect(flags.turn).toHaveBeenCalledTimes(1);
		const turn = flags.turn.mock.calls[0][0] as Parameters<typeof driveTurn>[0];
		expect(turn.conversationId.toString()).toBe(conversationId.toString());
		// a1 started it: its branch's newest message is a3.
		expect(turn.parentMessageId).toBe("a3");
		expect(turn.text).toContain('Background task "Sky" finished');
		expect(turn.text).toContain("task_read");
		expect(turn.text).not.toContain("Answer.");
	});

	it("drops a task that was resumed or cancelled before the wake ran", async () => {
		const conversationId = await seedConversation();
		const { openai } = scripted([{ content: "Answer." }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "Find the sky colour" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "done");
		expect(await wakeOf(conversationId)).toBeTruthy();
		await collections.backgroundTasks.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { state: "cancelled" } }
		);
		await runDueWakes(new Date(Date.now() + 120_000));
		expect(flags.turn).not.toHaveBeenCalled();
		expect((await collections.chatWakes.findOne({ conversationId }))?.result).toBe("nothing");
	});
});

describe("deleting the chat", () => {
	it("deletes its tasks and stops their runs", async () => {
		const conversationId = await seedConversation();
		const other = await seedConversation();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { openai } = scripted([async () => (await gate, { content: "late" })]);
		const { start } = toolsFor(depsFor(openai));
		await start.execute({ task: "A long wait here" }, ctxFor(conversationId));
		await start.execute({ task: "Another long wait" }, ctxFor(other));
		await deleteConversationTasks(conversationId);
		expect(await listTasks(person.user._id, conversationId)).toHaveLength(0);
		expect(await listTasks(person.user._id, other)).toHaveLength(1);
		release();
	});

	it("takePending hands over queued messages once", async () => {
		const conversationId = await seedConversation();
		const _id = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id,
			userId: person.user._id,
			conversationId,
			title: "t",
			task: "t",
			tools: [],
			state: "running",
			thread: [],
			runs: 1,
			runId: "r1",
			pending: ["one", "two"],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		expect(await takePending(_id, "r1")).toEqual(["one", "two"]);
		expect(await takePending(_id, "r1")).toEqual([]);
		expect(await takePending(_id, "other")).toEqual([]);
	});
});

describe("task_send", () => {
	it("resumes a task stored before the limits changed on the current ones", async () => {
		const conversationId = await seedConversation();
		const _id = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id,
			userId: person.user._id,
			conversationId,
			originMessageId: "a1",
			title: "Old task",
			task: "read it all",
			tools: ["web_search"],
			// As stored before the update: one round, ten tokens and one millisecond.
			budgets: { maxSteps: 1, maxTokens: 10, timeoutMs: 1 },
			state: "done",
			thread: [{ role: "user", content: "read it all" }],
			runs: 1,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const search = { calls: [{ name: "web_search", args: { query: "a" } }] };
		const { openai, requests } = scripted([search, search, { content: "all of it" }]);
		const tools = toolsFor(depsFor(openai));
		await tools.send.execute({ task_id: _id.toString(), message: "go on" }, ctxFor(conversationId));
		await until(async () => (await stateOf(_id.toString())) === "done" && requests.length >= 3);
		const row = await collections.backgroundTasks.findOne({ _id });
		expect(row?.result).toBe("all of it");
	});

	it("keeps the connector tools a run loaded for the next one", async () => {
		const conversationId = await seedConversation();
		const { openai, requests } = scripted([
			{ calls: [{ name: "load_tools" }] },
			{ content: "Loaded and done." },
			{ content: "Again." },
		]);
		const connectors = { version: 0 };
		const deps: NestedAgentDeps = { ...depsFor(openai), connectors };
		deps.hostBuiltinTools.push({
			name: "load_tools",
			definition: {
				type: "function",
				function: { name: "load_tools", description: "load", parameters: { type: "object" } },
			},
			execute: async () => {
				deps.mapping.maps_find = { fnName: "maps_find", server: "maps", tool: "find" };
				deps.mcpTools.push({
					type: "function",
					function: { name: "maps_find", description: "find", parameters: { type: "object" } },
				});
				connectors.version += 1;
				return { resultText: "Loaded." };
			},
		});
		const { start, send } = toolsFor(deps);
		const id = idOf(
			text(
				await start.execute(
					{ title: "Map", task: "Find the place on the map", tools: ["load_tools"] },
					ctxFor(conversationId)
				)
			)
		);
		await until(async () => (await stateOf(id)) === "done");
		expect((await taskById(id)).tools).toEqual(["load_tools", "maps_find"]);

		await send.execute({ task_id: id, message: "And the next one?" }, ctxFor(conversationId));
		await until(async () => (await taskById(id)).runs === 2 && (await stateOf(id)) === "done");
		// `web_search` was on offer and left out from the start: still out.
		expect(requests.at(-1)?.tools).toEqual(["load_tools", "maps_find"]);
	});

	it("continues a finished task on its own thread, with a fresh run, and wakes the chat again", async () => {
		const conversationId = await seedConversation();
		const { openai, requests } = scripted([
			{ content: "The sky is blue." },
			{ content: "At sunset it is orange." },
		]);
		const { start, send, read } = toolsFor(depsFor(openai));
		const id = idOf(
			text(
				await start.execute({ title: "Sky", task: "Find the sky colour" }, ctxFor(conversationId))
			)
		);
		await until(async () => (await stateOf(id)) === "done");
		await collections.chatWakes.deleteMany({});

		const sent = text(
			await send.execute({ task_id: id, message: "And at sunset?" }, ctxFor(conversationId))
		);
		expect(sent).toContain("run 2");
		await until(async () => (await taskById(id)).runs === 2 && (await stateOf(id)) === "done");
		const row = await taskById(id);
		expect(row.result).toBe("At sunset it is orange.");
		// The second run saw its whole earlier thread: the brief, its answer, and the new message.
		const seen = JSON.stringify(requests.at(-1)?.messages);
		expect(seen).toContain("Find the sky colour");
		expect(seen).toContain("The sky is blue.");
		expect(seen).toContain("And at sunset?");
		expect(row.thread.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(text(await read.execute({ task_id: id }, ctxFor(conversationId)))).toContain("run 2");
		expect((await wakeOf(conversationId))?.tasks?.[0].outcome).toBe("done");
	});

	it("hands a message to a working task, which takes it at its next step", async () => {
		const conversationId = await seedConversation();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { openai, requests } = scripted([
			async () => (await gate, { calls: [{ name: "web_search", args: { query: "sky" } }] }),
			{ content: "Done, and I also looked at sunsets." },
		]);
		const { start, send } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "Find the sky colour" }, ctxFor(conversationId)))
		);
		const sent = text(
			await send.execute({ task_id: id, message: "Also check sunsets." }, ctxFor(conversationId))
		);
		expect(sent).toContain("next step");
		release();
		await until(async () => (await stateOf(id)) === "done");
		const row = await taskById(id);
		expect(row.runs).toBe(1);
		expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Also check sunsets.");
		expect(row.thread.some((m) => m.role === "user" && m.content === "Also check sunsets.")).toBe(
			true
		);
	});

	it("resumes an interrupted task from where it stopped", async () => {
		const conversationId = await seedConversation();
		const _id = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id,
			userId: person.user._id,
			conversationId,
			title: "Long read",
			task: "read it all",
			tools: ["web_search"],
			state: "interrupted",
			thread: [
				{ role: "user", content: "read it all" },
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } },
					],
				},
				{ role: "tool", tool_call_id: "c1", content: "page one says A" },
			],
			runs: 1,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const { openai, requests } = scripted([{ content: "Page one says A; that is all." }]);
		const { send } = toolsFor(depsFor(openai));
		expect(
			text(
				await send.execute(
					{ task_id: _id.toString(), message: "Carry on." },
					ctxFor(conversationId)
				)
			)
		).toContain("run 2");
		await until(async () => (await stateOf(_id.toString())) === "done");
		const seen = JSON.stringify(requests.at(-1)?.messages);
		expect(seen).toContain("page one says A");
		expect(seen).toContain("Carry on.");
	});

	it("goes on from a task that needed approval once the tool is approved", async () => {
		const conversationId = await seedConversation();
		const deps = (openai: OpenAI, approved: boolean) => {
			const d = depsFor(openai);
			d.mapping = { crm_lookup: { server: "crm", tool: "lookup" } } as never;
			d.servers = [{ name: "crm", url: "http://crm.invalid" }] as never;
			d.mcpTools = [
				{
					type: "function",
					function: { name: "crm_lookup", description: "look up", parameters: { type: "object" } },
				},
			];
			d.toolApproval = { policy: "manual", approvedTools: new Set(approved ? ["crm:lookup"] : []) };
			return d;
		};
		const first = scripted([
			{ calls: [{ name: "crm_lookup", args: { q: "x" } }] },
			{ content: "It needs approval." },
		]);
		const { start } = toolsFor(deps(first.openai, false));
		const id = idOf(
			text(await start.execute({ task: "Look the customer up" }, ctxFor(conversationId)))
		);
		await until(async () => (await stateOf(id)) === "needs_user");
		// A later turn, the tool now approved: the stored allowlist still covers it.
		const second = scripted([{ content: "Looked it up." }]);
		const { send } = toolsFor(deps(second.openai, true));
		expect(
			text(
				await send.execute({ task_id: id, message: "It is approved now." }, ctxFor(conversationId))
			)
		).toContain("run 2");
		await until(async () => (await stateOf(id)) === "done");
		const row = await taskById(id);
		expect(row.blocked).toEqual([]);
		expect(row.result).toBe("Looked it up.");
	});

	it("refuses past the limit and leaves the task as it was", async () => {
		flags.max = 1;
		const conversationId = await seedConversation();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const { openai } = scripted([{ content: "first answer" }]);
		const { start, send } = toolsFor(depsFor(openai));
		const id = idOf(text(await start.execute({ task: "A job to finish" }, ctxFor(conversationId))));
		await until(async () => (await stateOf(id)) === "done");
		// Another task is working, so the one slot is taken.
		const busy = scripted([async () => (await gate, { content: "late" })]);
		const { start: startBusy } = toolsFor(depsFor(busy.openai));
		await startBusy.execute({ task: "A slow job that waits" }, ctxFor(conversationId));
		const refused = text(
			await send.execute({ task_id: id, message: "Once more please" }, ctxFor(conversationId))
		);
		expect(refused).toContain("ERR");
		const row = await taskById(id);
		expect(row.state).toBe("done");
		expect(row.runs).toBe(1);
		expect(row.result).toBe("first answer");
		release();
	});

	it("a resume with no background grant ends needing the user, and with a refused one fails", async () => {
		const conversationId = await seedConversation();
		const { openai, requests } = scripted([{ content: "first" }, { content: "second" }]);
		const { start, send } = toolsFor(depsFor(openai));
		const id = idOf(text(await start.execute({ task: "A job to finish" }, ctxFor(conversationId))));
		await until(async () => (await stateOf(id)) === "done");
		const before = requests.length;
		const { NEEDS_GRANT } = await import("#lib/server/schedules/grants.ts");

		flags.token = { ok: false, reason: "missing", message: "x" };
		text(await send.execute({ task_id: id, message: "Once more please" }, ctxFor(conversationId)));
		await until(async () => (await stateOf(id)) === "needs_user");
		expect((await taskById(id)).error).toBe(NEEDS_GRANT);

		flags.token = { ok: false, reason: "refused", message: "x" };
		text(await send.execute({ task_id: id, message: "And again please" }, ctxFor(conversationId)));
		await until(async () => (await stateOf(id)) === "failed");
		expect((await taskById(id)).error).toBe(BACKGROUND_REFUSED);
		expect(requests).toHaveLength(before);

		// With the grant back, the same task goes on.
		flags.token = { ok: true, token: "fresh" };
		text(await send.execute({ task_id: id, message: "Now please" }, ctxFor(conversationId)));
		await until(async () => (await stateOf(id)) === "done");
		expect((await taskById(id)).result).toBe("second");
	});

	it("another conversation's task is not found", async () => {
		const mine = await seedConversation();
		const other = await seedConversation();
		const { openai } = scripted([{ content: "x" }]);
		const { start, send } = toolsFor(depsFor(openai));
		const id = idOf(text(await start.execute({ task: "A job to finish" }, ctxFor(mine))));
		await until(async () => (await stateOf(id)) === "done");
		expect(
			text(await send.execute({ task_id: id, message: "hello there" }, ctxFor(other)))
		).toContain("no such task");
	});
});

describe("with the re-key on, on rows keyed by the person (ADR 0161)", () => {
	beforeEach(() => setPersonKeyMigrationEnabledForTests(true));
	afterEach(() => setPersonKeyMigrationEnabledForTests(undefined));

	it("runs the task and the wake as the Cerea user behind the key", async () => {
		await collections.users.updateOne(
			{ _id: person.user._id },
			{ $set: { gatewayUserId: "gw-bg" } }
		);
		// The re-key is over: no row of this user is left under their `ObjectId`.
		const conversationId = await seedConversation();
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $set: { userId: "gw-bg" as never } }
		);
		const { openai } = scripted([{ content: "done" }]);
		const { start } = toolsFor(depsFor(openai));
		const id = idOf(
			text(await start.execute({ task: "Find the colour of the sky" }, ctxFor(conversationId)))
		);

		await until(async () => (await stateOf(id)) === "done");
		expect((await taskById(id)).userId).toBe("gw-bg");
		expect((await wakeOf(conversationId))?.userId).toBe("gw-bg");
		// An earlier test's run can write its wake after that test's clean-up: only this one is due.
		await collections.chatWakes.deleteMany({ conversationId: { $ne: conversationId } });

		expect(await runDueWakes(new Date(Date.now() + 120_000))).toBe(1);
		expect(flags.turn).toHaveBeenCalledTimes(1);
		const turn = flags.turn.mock.calls[0][0] as Parameters<typeof driveTurn>[0];
		expect(turn.user?._id).toStrictEqual(person.user._id);
		expect((await collections.chatWakes.findOne({ conversationId }))?.result).toBe("turn");
	});
});
