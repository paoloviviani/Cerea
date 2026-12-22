/**
 * Characterisation pins for what the background-task runner hands to `runNestedAgent` and what it
 * makes of the answer (ADR 0164, "Pin first, then port"). `backgroundTasks.spec.ts` and
 * `handoff.spec.ts` cover the behaviour end to end; these record the boundary itself, so the port
 * cannot change a budget, a prompt, a hook or a dependency unnoticed. Transcripts are in
 * `backgroundBoundary.pins/`.
 *
 * A key whose value is `undefined` is recorded as absent: to the loop it is the same. The long fixed
 * texts (the system prompts, the stop and failure messages) are written out in the scenarios named
 * in `FULL_TEXT` and are placeholders elsewhere, so an edit of their wording changes few files.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { readdirSync } from "node:fs";

const h = vi.hoisted(() => ({
	entries: [] as Array<[string, unknown]>,
	log(kind: string, data?: unknown) {
		this.entries.push([kind, data === undefined ? null : JSON.parse(JSON.stringify(data))]);
	},
	loop: undefined as undefined | ((spec: unknown, ctx: unknown, deps: unknown) => Promise<unknown>),
	pending: [] as string[][],
	finishedPending: [] as string[][],
}));

const refresh = vi.hoisted(() => ({ made: vi.fn(async (headers: unknown) => headers) }));
const createRefreshAuth = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/textGeneration/utils/freshAuth.ts", () => ({
	createRefreshAuth: createRefreshAuth.mockReturnValue(refresh.made),
}));
// A task may be stored under the person key (ADR 0161): the run acts as the Cerea user.
vi.mock("#lib/server/identity/personKey.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/personKey.ts")>()),
	userIdOfOwner: async () => USER_ID,
}));
vi.mock("#lib/server/database.ts", () => ({
	collections: { backgroundTasks: { countDocuments: async () => 0 } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/textGeneration/builtinTools/nestedAgent.ts", async (original) => ({
	...(await original<typeof import("#lib/server/textGeneration/builtinTools/nestedAgent.ts")>()),
	runNestedAgent: (spec: unknown, ctx: unknown, deps: unknown) => h.loop?.(spec, ctx, deps),
}));
vi.mock("#lib/server/backgroundTasks/store.ts", async (original) => ({
	...(await original<typeof import("#lib/server/backgroundTasks/store.ts")>()),
	createTask: async (input: Record<string, unknown>) => {
		h.log("store.createTask", input);
		return {
			task: {
				...input,
				_id: TASK_ID,
				state: "running",
				thread: input.thread ?? [{ role: "user", content: input.task }],
			},
			runId: "run-1",
		};
	},
	heartbeat: async () => true,
	saveThread: async (_id: unknown, runId: string, thread: unknown) =>
		h.log("store.saveThread", { runId, thread }),
	takePending: async () => h.pending.shift() ?? [],
	finishRun: async (_id: unknown, runId: string, outcome: Record<string, unknown>) => {
		h.log("store.finishRun", { runId, outcome });
		const pending = h.finishedPending.shift();
		return { _id: TASK_ID, userId: USER_ID, thread: outcome.thread, pending };
	},
	claimResume: async (_user: unknown, _id: unknown, thread: unknown) => {
		h.log("store.claimResume", { thread });
		return { task: { ...baseTask(), thread }, runId: "run-2" };
	},
}));
vi.mock("#lib/server/schedules/chatTurn.ts", () => ({
	backgroundToken: async () => ({ ok: true, token: "background-token" }),
}));
vi.mock("#lib/server/code/chatWake.ts", () => ({
	onBackgroundTaskEnded: async (_task: unknown, kind: string) => h.log("wake", kind),
}));
vi.mock("#lib/server/appConfig.ts", () => ({
	appConfig: new Proxy({}, { get: (_t, key) => (key === "USE_USER_TOKEN" ? true : undefined) }),
}));

const TASK_ID = new ObjectId("bbbbbbbbbbbbbbbbbbbbbbbb");
const USER_ID = new ObjectId("cccccccccccccccccccccccc");
const CONVERSATION_ID = new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");

const { startRun, TASK_SYSTEM_PROMPT } = await import("#lib/server/backgroundTasks/runner.ts");
const { moveToBackground, startBackgroundTask } =
	await import("#lib/server/backgroundTasks/handoff.ts");
const { RESEARCH_SYSTEM_PROMPT, stopMessages, failureMessages } =
	await import("#lib/server/textGeneration/builtinTools/delegateTool.ts");
import type { RunEnv } from "#lib/server/backgroundTasks/runner.ts";
import type {
	NestedAgentDeps,
	NestedAgentSpec,
} from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import type { BuiltinToolContext } from "#lib/server/textGeneration/builtinTools/types.ts";
import type { BackgroundTask } from "#lib/types/BackgroundTask.ts";

const thread = [
	{ role: "user" as const, content: "old brief" },
	{ role: "assistant" as const, content: "old answer" },
	{ role: "user" as const, content: "follow up" },
];

function baseTask(extra: Partial<BackgroundTask> = {}): BackgroundTask {
	return {
		_id: TASK_ID,
		userId: USER_ID,
		conversationId: CONVERSATION_ID,
		originMessageId: "message-1",
		title: "Sky",
		task: "old brief",
		tools: ["web_search"],
		budgets: { maxSteps: 7, maxTokens: 1234, timeoutMs: 4321 },
		state: "running",
		thread,
		...extra,
	} as BackgroundTask;
}

const deps = (): NestedAgentDeps => ({
	openai: {} as never,
	completionBase: { model: "main/model", stream: true, temperature: 0.1 },
	requestHeaders: { Authorization: "Bearer turn-token", "ChatUI-Conversation-ID": "conv" },
	servers: [{ name: "crm", url: "https://crm.test/mcp" }],
	mapping: { crm_lookup: { fnName: "crm_lookup", server: "crm", tool: "lookup" } },
	mcpTools: [],
	hostBuiltinTools: [],
	contextLengthTokens: 50_000,
	toolApproval: {
		policy: "manual",
		approvedTools: new Set(["crm:lookup", "crm:search"]),
		relay: true,
		reviewer: { review: async () => ({ allow: false, reason: "unused" }) } as never,
	},
	reviewUserMessages: [{ text: "user words", origin: "typed" }],
	browserLeases: {
		grants: new Set<string>(),
		ensure: async () => undefined,
		releaseAll: async () => {},
	},
});

const env = (extra: Partial<RunEnv> = {}): RunEnv => ({
	deps: deps(),
	models: [{ id: "other/model", name: "Other", contextLength: 9_000, maxTokens: 500 }] as never,
	allowed: new Set(["web_search", "crm_lookup"]),
	withinTurn: true,
	...extra,
});

/** What `truncateOutput` keeps of a text numbered in blocks of ten, and where it starts to cut. */
function truncation(truncate: (text: string) => string) {
	const numbered = Array.from({ length: 2_000 }, (_, i) => `[${String(i).padStart(8, "0")}]`);
	const out = truncate(numbered.join(""));
	const marker = "\n...(truncated)...\n";
	const cut = out.indexOf(marker);
	return {
		length: out.length,
		headChars: cut,
		tailChars: out.length - cut - marker.length,
		headStart: out.slice(0, 20),
		beforeCut: out.slice(cut - 20, cut),
		afterCut: out.slice(cut + marker.length, cut + marker.length + 20),
		tailEnd: out.slice(-20),
		lengthAt12000: truncate("x".repeat(12_000)).length,
		lengthAt12001: truncate("x".repeat(12_001)).length,
	};
}

/** Records what the loop was given. */
function recordCall(spec: NestedAgentSpec, ctx: BuiltinToolContext, d: NestedAgentDeps) {
	const { allowedTools, truncateOutput, observer, onThread, pullMessages, ...plain } = spec;
	h.log("loop.spec", {
		...plain,
		allowedTools: [...allowedTools],
		truncate: truncation(truncateOutput),
		hooks: {
			observer: Object.keys(observer ?? {}),
			onThread: Boolean(onThread),
			pullMessages: Boolean(pullMessages),
		},
	});
	const { abortSignal, ...rest } = ctx;
	h.log("loop.ctx", { ...rest, abortSignal: abortSignal ? "present" : "none" });
	const { toolApproval, browserLeases, ...kept } = d;
	h.log("loop.deps", {
		...kept,
		openai: undefined,
		hostBuiltinTools: undefined,
		toolApproval: toolApproval && {
			...toolApproval,
			approvedTools: [...toolApproval.approvedTools],
			reviewer: toolApproval.reviewer ? "present" : "none",
		},
		browserLeases: browserLeases ? "present" : "none",
	});
}

/** Wait for the detached run to finish: nothing left to record for a few ticks. */
async function settle() {
	let seen = -1;
	while (seen !== h.entries.length) {
		seen = h.entries.length;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const transcript = () =>
	h.entries.map(([kind, data], i) => `#${i + 1} ${kind} ${JSON.stringify(data)}`).join("\n") + "\n";

/** The scenarios whose transcripts write the long fixed texts out. */
const FULL_TEXT = new Set(["resumed from its stored thread", "own model and research preset"]);
/** Each text as JSON, and what stands for it. Only an exact match is replaced. */
const FIXED_TEXTS: Array<[string, string]> = [
	[JSON.stringify(TASK_SYSTEM_PROMPT), '"<TASK_SYSTEM_PROMPT>"'],
	[JSON.stringify(RESEARCH_SYSTEM_PROMPT), '"<RESEARCH_SYSTEM_PROMPT>"'],
	[JSON.stringify(stopMessages("the task")), '"<stopMessages: the task>"'],
	[JSON.stringify(failureMessages("The background task")), '"<failureMessages: background>"'],
];

/** The files the scenarios write, gathered as they are declared. */
const pinned: string[] = [];

function pin(name: string, body: () => Promise<void>) {
	const file = `${name.replace(/ /g, "-")}.txt`;
	pinned.push(file);
	it(name, async () => {
		await body();
		await settle();
		const text = FULL_TEXT.has(name)
			? transcript()
			: FIXED_TEXTS.reduce((t, [full, short]) => t.replaceAll(full, short), transcript());
		await expect(text).toMatchFileSnapshot(`./backgroundBoundary.pins/${file}`);
	});
}

beforeEach(() => {
	h.entries.length = 0;
	h.pending = [];
	h.finishedPending = [];
});

type Loop = (spec: NestedAgentSpec, ctx: BuiltinToolContext, deps: NestedAgentDeps) => unknown;
const loop = (body: Loop) => {
	h.loop = async (spec, ctx, d) => {
		recordCall(spec as NestedAgentSpec, ctx as BuiltinToolContext, d as NestedAgentDeps);
		return body(spec as NestedAgentSpec, ctx as BuiltinToolContext, d as NestedAgentDeps);
	};
};

describe("the runner around runNestedAgent", () => {
	pin("resumed from its stored thread", async () => {
		h.pending = [["sent meanwhile"]];
		loop(async (spec) => {
			await spec.onThread?.([...thread, { role: "assistant", content: "working" }]);
			h.log("pulled", await spec.pullMessages?.());
			return { resultText: "done now" };
		});
		startRun(baseTask(), "run-1", env());
	});

	pin("an unattended turn's approval state is handed on", async () => {
		loop(() => ({ resultText: "ok" }));
		startRun(
			baseTask(),
			"run-1",
			env({
				deps: {
					...deps(),
					toolApproval: { policy: "manual", approvedTools: new Set(), unattended: true },
				},
			})
		);
	});

	pin("own model and research preset", async () => {
		loop(() => ({ resultText: "ok" }));
		startRun(baseTask({ model: "other/model", preset: "research" }), "run-1", env());
	});

	pin("an unknown model falls back to the turn's", async () => {
		loop(() => ({ resultText: "ok" }));
		startRun(baseTask({ model: "gone/model" }), "run-1", env());
	});

	pin("refused approval and sign in end needing the user", async () => {
		loop((spec) => {
			const step = { id: "1", name: "crm_lookup", arguments: "{}" };
			spec.observer?.step?.({
				...step,
				outcome: "refused",
				error: "This tool needs the person's approval (crm:lookup), and more",
			});
			spec.observer?.step?.({ ...step, outcome: "error", error: "401 Unauthorized" });
			return { resultText: "partly" };
		});
		startRun(baseTask(), "run-1", env());
	});

	pin("an error outcome", async () => {
		loop(() => ({ error: "the model broke" }));
		startRun(baseTask(), "run-1", env());
	});

	pin("an awaiting input outcome", async () => {
		loop(() => ({ awaitingInput: true }));
		startRun(baseTask(), "run-1", env());
	});

	pin("the loop throwing", async () => {
		loop(async (spec) => {
			await spec.onThread?.([{ role: "user", content: "so far" }]);
			throw new Error("boom");
		});
		startRun(baseTask(), "run-1", env());
	});

	pin("a message arriving as the run ends starts another run", async () => {
		let runs = 0;
		h.finishedPending = [["one more thing"]];
		loop(() => ({ resultText: `answer ${++runs}` }));
		startRun(baseTask(), "run-1", env());
	});

	pin("a task started in the turn", async () => {
		loop(() => ({ resultText: "ok" }));
		await startBackgroundTask({
			ctx: {
				uuid: "card",
				toolCallId: "call",
				userId: USER_ID,
				conversationId: CONVERSATION_ID,
				messageId: "message-1",
			},
			deps: deps(),
			models: [],
			title: "Sky",
			task: "find it",
			allowed: new Set(["web_search"]),
		});
	});

	pin("a sub-agent moved to the background", async () => {
		loop(() => ({ resultText: "ok" }));
		// The run is detached: the call's answer is logged once the run has ended, so that the
		// pin does not depend on which of the two paths gets further first.
		const moved = await moveToBackground({
			ctx: {
				uuid: "card",
				toolCallId: "call",
				userId: USER_ID,
				conversationId: CONVERSATION_ID,
			},
			deps: deps(),
			models: [],
			title: "Sky",
			task: "find it",
			allowed: new Set(["web_search"]),
			thread: thread.slice(0, 2),
		});
		await vi.waitFor(() => expect(h.entries.map(([kind]) => kind)).toContain("wake"));
		h.log("moved", moved);
	});
});

describe("the token of a background run", () => {
	it("is refreshed from the background grant of the task's user, stored under either key", async () => {
		createRefreshAuth.mockClear();
		let given: NestedAgentDeps | undefined;
		h.loop = async (_spec, _ctx, d) => {
			given = d as NestedAgentDeps;
			return { resultText: "ok" };
		};
		startRun(baseTask({ userId: "person-key" }), "run-1", env());
		await settle();
		expect(createRefreshAuth).toHaveBeenCalledExactlyOnceWith(USER_ID, { forSchedule: true });
		expect(given?.refreshAuth).toBe(refresh.made);
		expect(given?.requestHeaders.Authorization).toBe("Bearer background-token");
	});
});

// Last, so that every scenario has been declared, and has run, when the folder is read.
it("has one transcript file for each scenario and no other", () => {
	const files = readdirSync(new URL("./backgroundBoundary.pins/", import.meta.url));
	expect(files.filter((f) => f.endsWith(".txt")).sort()).toEqual([...pinned].sort());
});
