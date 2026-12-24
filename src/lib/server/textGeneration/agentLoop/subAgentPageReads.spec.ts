/**
 * Each sub-agent run reads its own pages, and `web_fetch` does not ask again for a page that
 * failed. The real tools and the real loop over a scripted model; only fetching is stood in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAI } from "openai";
import { FetchStatusError } from "#lib/server/fetching/status.ts";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";

const fetchPage = vi.fn();
vi.mock("#lib/server/fetching/index.ts", () => ({ fetchPage }));
const snapshot = vi.fn(async (address: string) => ({
	url: address,
	title: "A page",
	snapshot: "- heading",
}));
vi.mock("#lib/server/fetching/playwright.ts", () => ({
	accessibilitySnapshotWithPlaywright: snapshot,
}));
vi.mock("#lib/server/files/extractDocument.ts", () => ({ extractDocument: vi.fn() }));
vi.mock("#lib/server/database.ts", () => ({
	collections: { nestedAgentCalls: { insertMany: () => Promise.resolve({}) } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy({}, { get: (_t, key) => (key === "getSaved" ? () => undefined : undefined) }),
}));
const callMcpTool = vi.fn(async () => ({ text: "done", isError: false, content: [] }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool,
	getMcpToolTimeoutMs: () => 5_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));

const { createWebFetchBuiltin, MAX_FETCHES_PER_TURN, NOT_FETCHED_AGAIN_NOTE } =
	await import("../builtinTools/webFetchTool");
const { createWebFetchStructuredBuiltin } = await import("../builtinTools/webFetchStructuredTool");
const { PermanentFetchError, isPermanentFetchFailure } =
	await import("#lib/server/fetching/failure.ts");
const { runNestedAgent } = await import("../builtinTools/nestedAgent");
import type { NestedAgentDeps, NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { BuiltinTool } from "../builtinTools/types";

const url = (n: number | string) => `https://pages.example.test/${n}`;
const page = (address: string) => ({
	url: address,
	title: "A page",
	content: "<p>Some words on the page.</p>",
	contentType: "text/html",
	backend: "direct",
});
const allowed = () => new Set(Array.from({ length: 60 }, (_, i) => url(i)));
const fetchTool = () => createWebFetchBuiltin({ allowedUrls: allowed() });
const ctx = {} as never;

type Reply = { content?: string; calls?: Array<{ name: string; args?: object }> };
type Req = {
	messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
	tools?: Array<{ function: { name: string } }>;
};

function upstream(script: Reply[]) {
	const requests: Req[] = [];
	let next = 0;
	const create = vi.fn(async (req: Req) => {
		requests.push({ ...req, tools: req.tools ? [...req.tools] : undefined });
		const reply = script[Math.min(next, script.length - 1)];
		next += 1;
		return {
			choices: [
				{
					finish_reason: reply.calls ? "tool_calls" : "stop",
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
	});
	return { openai: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

const reads = (from: number, n: number) => ({
	calls: Array.from({ length: n }, (_, i) => ({ name: "web_fetch", args: { url: url(from + i) } })),
});

function deps(openai: OpenAI, tool: BuiltinTool): NestedAgentDeps {
	return {
		openai,
		completionBase: { model: "m", stream: true },
		requestHeaders: {},
		servers: [],
		mapping: {},
		mcpTools: [],
		hostBuiltinTools: [tool],
	};
}

function spec(extra: Partial<NestedAgentSpec> = {}): NestedAgentSpec {
	return {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "system",
		task: "the brief",
		allowedTools: new Set(["web_fetch", "srv_do"]),
		maxIterations: 20,
		truncateOutput: (text) => text,
		stop: { contextWarn: "w", contextMax: "m", iterationLimit: "i", repetition: "r" },
		failure: {
			noTools: "no tools",
			contextMax: "c",
			iterationLimit: "i",
			noSummary: "s",
			rateLimited: "l",
		},
		progress: { start: "start", done: "done" },
		...extra,
	};
}

const toolTexts = (req: Req) =>
	req.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
const offered = (req: Req) => (req.tools ?? []).map((t) => t.function.name);

beforeEach(() => {
	fetchPage.mockReset();
	snapshot.mockClear();
	fetchPage.mockImplementation(async (address: string) => page(address));
});

describe("page reads of sub-agents", () => {
	it("gives each run its own 20 and leaves the turn its 20", async () => {
		const tool = fetchTool();
		const run = async () => {
			const up = upstream([reads(0, 12), reads(12, 9), reads(30, 1), { content: "done" }]);
			await runNestedAgent(spec(), ctx, deps(up.openai, tool));
			return up.requests;
		};
		for (const requests of [await run(), await run()]) {
			const texts = toolTexts(requests[3]);
			expect(texts.filter((t) => t.includes("Title:"))).toHaveLength(MAX_FETCHES_PER_TURN);
			// The twenty-first says why, as does a call of the withdrawn tool.
			const refused = texts.filter((t) =>
				t.includes(`${MAX_FETCHES_PER_TURN} pages is the most one sub-agent may read`)
			);
			expect(refused).toHaveLength(2);
			expect(offered(requests[1])).toContain("web_fetch");
			expect(offered(requests[2])).not.toContain("web_fetch");
		}
		for (let i = 0; i < MAX_FETCHES_PER_TURN; i += 1) {
			expect(await tool.execute({ url: url(i) }, ctx)).toHaveProperty("resultText");
		}
		expect(await tool.execute({ url: url(40) }, ctx)).toEqual({
			error: "This turn may read at most 20 web pages.",
		});
	});

	const connector: Partial<NestedAgentDeps> = {
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: { srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		mcpTools: [
			{
				type: "function",
				function: { name: "srv_do", description: "do", parameters: { type: "object" } },
			},
		],
		toolApproval: { policy: "manual", approvedTools: new Set(), relay: true },
	};
	const structured = (from: number, n: number) => ({
		calls: reads(from, n).calls.map((call) => ({ ...call, name: "web_fetch_structured" })),
	});
	const bothTools = () => [
		fetchTool(),
		createWebFetchStructuredBuiltin({ toolApprovalPolicy: "always-allow" }),
	];
	const both = new Set(["web_fetch", "web_fetch_structured", "srv_do"]);

	it("counts both page-reading tools together and takes both away at 20", async () => {
		const tools = bothTools();
		const run = async () => {
			const up = upstream([
				reads(0, 12),
				structured(12, 7),
				reads(19, 1),
				{ calls: [...reads(20, 1).calls, ...structured(21, 1).calls] },
				{ content: "done" },
			]);
			await runNestedAgent(spec({ allowedTools: both }), ctx, {
				...deps(up.openai, tools[0]),
				hostBuiltinTools: tools,
			});
			return up.requests;
		};
		// The second run starts from zero.
		for (const requests of [await run(), await run()]) {
			expect(offered(requests[2])).toEqual(["web_fetch", "web_fetch_structured"]);
			expect(offered(requests[3])).toEqual([]);
			const texts = toolTexts(requests[4]);
			expect(texts.filter((t) => t.includes("Title:"))).toHaveLength(MAX_FETCHES_PER_TURN);
			expect(texts.slice(-2)).toEqual([
				expect.stringContaining("20 pages is the most one sub-agent may read"),
				expect.stringContaining("20 pages is the most one sub-agent may read"),
			]);
		}
		expect(fetchPage).toHaveBeenCalledTimes(26);
		expect(snapshot).toHaveBeenCalledTimes(14);
	});

	it("adds up both tools' reads across pauses, also while one is not on offer", async () => {
		const tools = bothTools();
		let paused: PausedNestedRun | undefined;
		const run = async (script: Reply[], hostBuiltinTools: BuiltinTool[]) => {
			const up = upstream(script);
			const resume = paused && { paused, allow: true };
			await runNestedAgent(
				spec({
					allowedTools: both,
					relay: {
						pause: async (kept) => {
							paused = JSON.parse(JSON.stringify(kept)) as PausedNestedRun;
							return true;
						},
					},
					...(resume ? { task: "", resume } : {}),
				}),
				ctx,
				{ ...deps(up.openai, tools[0]), ...connector, hostBuiltinTools }
			);
			return up.requests;
		};
		const ask = { calls: [{ name: "srv_do" }] };
		await run([reads(0, 10), structured(10, 8), ask], tools);
		// The browser is down: the 8 it read still count, so two more reach the limit.
		const atPause = paused;
		const full = await run([reads(18, 2), { content: "done" }], [tools[0]]);
		expect(offered(full[0])).toEqual(["web_fetch", "srv_do"]);
		expect(offered(full[1])).toEqual(["srv_do"]);
		// They are also kept for the next pause.
		paused = atPause;
		const without = await run([reads(18, 1), ask], [tools[0]]);
		expect(offered(without[0])).toEqual(["web_fetch", "srv_do"]);
		expect(paused?.toolState).toMatchObject({
			web_fetch: { uses: 11 },
			web_fetch_structured: { uses: 8 },
		});
		const last = await run([structured(19, 1), { content: "done" }], tools);
		expect(offered(last[0])).toEqual(["web_fetch", "web_fetch_structured", "srv_do"]);
		expect(offered(last[1])).toEqual(["srv_do"]);
	});

	it("keeps the count and the failures across a pause, and reads a paused row without them", async () => {
		fetchPage.mockImplementation(async (address: string) => {
			if (address === url(0)) throw new FetchStatusError(404);
			return page(address);
		});
		let paused: PausedNestedRun | undefined;
		const relay: NestedAgentSpec["relay"] = {
			pause: async (kept) => {
				paused = JSON.parse(JSON.stringify(kept)) as PausedNestedRun;
				return true;
			},
		};
		const tool = fetchTool();
		const first = upstream([reads(0, 20), { calls: [{ name: "srv_do" }] }]);
		await runNestedAgent(spec({ relay }), ctx, { ...deps(first.openai, tool), ...connector });
		expect(paused?.toolState?.web_fetch).toMatchObject({ uses: 20 });
		fetchPage.mockClear();

		const next = upstream([reads(0, 1), { content: "done" }]);
		if (!paused) throw new Error("did not pause");
		await runNestedAgent(spec({ relay, task: "", resume: { paused, allow: true } }), ctx, {
			...deps(next.openai, tool),
			...connector,
		});
		expect(offered(next.requests[0])).toEqual(["srv_do"]);
		expect(toolTexts(next.requests[1]).at(-1)).toContain(NOT_FETCHED_AGAIN_NOTE);
		expect(fetchPage).not.toHaveBeenCalled();

		delete paused.toolState;
		const old = upstream([reads(30, 1), { content: "done" }]);
		await runNestedAgent(spec({ relay, task: "", resume: { paused, allow: true } }), ctx, {
			...deps(old.openai, tool),
			...connector,
		});
		expect(offered(old.requests[0])).toContain("web_fetch");
		expect(toolTexts(old.requests[1]).at(-1)).toContain("Title:");
	});
});

describe("web_fetch and a page that failed", () => {
	const fail = (error: unknown) =>
		fetchPage.mockImplementation(async () => {
			throw error;
		});

	it.each([
		["not found", new FetchStatusError(404)],
		["refused", new FetchStatusError(403)],
		["a blocked address", new TypeError("fetch failed", { cause: new PermanentFetchError("no") })],
	])("is not fetched again: %s", async (_name, error) => {
		fail(error);
		const tool = fetchTool();
		const first = (await tool.execute({ url: url(1) }, ctx)) as { error: string };
		const second = (await tool.execute({ url: url(1) }, ctx)) as { error: string };
		expect(second.error).toBe(`${first.error}\n${NOT_FETCHED_AGAIN_NOTE}`);
		expect(fetchPage).toHaveBeenCalledTimes(1);
		// The repeat costs no page read.
		expect(tool.runState?.()).toMatchObject({ uses: 1 });
	});

	it("is not fetched again when it had no readable text, but may be read with render", async () => {
		fetchPage.mockImplementation(async (address: string) => ({ ...page(address), content: "" }));
		const tool = createWebFetchBuiltin({ allowedUrls: allowed(), renderAvailable: true });
		await tool.execute({ url: url(1) }, ctx);
		await tool.execute({ url: url(1) }, ctx);
		expect(fetchPage).toHaveBeenCalledTimes(1);
		await tool.execute({ url: url(1), render: true }, ctx);
		expect(fetchPage).toHaveBeenCalledTimes(2);
	});

	it.each([
		["a timeout", new DOMException("timed out", "TimeoutError")],
		["a busy server", new FetchStatusError(503)],
		["too many requests", new FetchStatusError(429)],
	])("gets one more try: %s", async (_name, error) => {
		fail(error);
		const tool = fetchTool();
		for (let i = 0; i < 4; i += 1) await tool.execute({ url: url(1) }, ctx);
		expect(fetchPage).toHaveBeenCalledTimes(2);
		expect(tool.runState?.()).toMatchObject({ uses: 2 });
	});

	it("shares one fetch between identical calls made at once", async () => {
		fail(new FetchStatusError(404));
		const tool = fetchTool();
		await Promise.all([1, 2, 3].map(() => tool.execute({ url: url(1) }, ctx)));
		expect(fetchPage).toHaveBeenCalledTimes(1);
		expect(tool.runState?.()).toMatchObject({ uses: 1 });
		fetchPage.mockImplementation(async (address: string) => page(address));
		await Promise.all([1, 2, 3].map(() => tool.execute({ url: url(2) }, ctx)));
		expect(tool.runState?.()).toMatchObject({ uses: 2 });
	});

	it("still counts a failure for a page read before a pause", async () => {
		fail(new FetchStatusError(503));
		const turnTool = fetchTool();
		const tool =
			turnTool.forSubAgent?.({ uses: 1, read: [url(1)], failures: [] }, { used: 0 }) ?? turnTool;
		for (let i = 0; i < 4; i += 1) await tool.execute({ url: url(1) }, ctx);
		expect(fetchPage).toHaveBeenCalledTimes(2);
		// Read before the pause: asking again is no new page.
		expect(tool.runState?.()).toMatchObject({ uses: 1 });
	});

	it("does not remember a refusal for want of approval", async () => {
		const approvedTools = new Set<string>();
		const tool = createWebFetchBuiltin({ allowedUrls: new Set(), approvedTools });
		await tool.execute({ url: url(1) }, ctx);
		approvedTools.add("web_fetch");
		expect(await tool.execute({ url: url(1) }, ctx)).toHaveProperty("resultText");
	});

	it("tells lasting failures from passing ones by type", () => {
		for (const status of [400, 401, 404, 410, 451]) {
			expect(isPermanentFetchFailure(new FetchStatusError(status))).toBe(true);
		}
		for (const status of [408, 425, 429, 500, 502, 503]) {
			expect(isPermanentFetchFailure(new FetchStatusError(status))).toBe(false);
		}
		expect(isPermanentFetchFailure(new Error("Invalid or unsafe URL"))).toBe(false);
	});
});

describe("a sub-agent's page reads on Auto", () => {
	const listed = "https://cdn.example.test/a.jpg";
	const other = "https://elsewhere.example.test/page";
	type Review = (call: { tool: string; args: Record<string, unknown> }) => Promise<{
		allow: boolean;
		reason: string;
	}>;
	const run = async (
		calls: Array<{ name: string; args: object }>,
		review?: Review,
		approvedTools = new Set<string>()
	) => {
		const { openai, requests } = upstream([{ calls }, { content: "done" }]);
		const params = {
			toolApprovalPolicy: "always-allow" as const,
			autoReview: true,
			approvedTools,
		};
		const web = createWebFetchBuiltin({
			...params,
			allowedUrls: allowed(),
			listedPictures: new Set([listed]),
		});
		await runNestedAgent(
			spec({ allowedTools: new Set(["web_fetch", "web_fetch_structured"]) }),
			ctx,
			{
				...deps(openai, web),
				hostBuiltinTools: [web, createWebFetchStructuredBuiltin(params)],
				toolApproval: {
					policy: "manual",
					approvedTools,
					relay: true,
					...(review ? { reviewer: { review: review as never } } : {}),
				},
			}
		);
		return requests[1].messages.filter((m) => m.role === "tool").map((m) => String(m.content));
	};

	beforeEach(() => {
		vi.clearAllMocks();
		fetchPage.mockImplementation(async (address: string) => page(address));
	});

	it("go to the reviewer when the chat's own would, and run when it allows", async () => {
		const review = vi.fn<Review>(async () => ({ allow: true, reason: "ok" }));
		const results = await run(
			[
				{ name: "web_fetch", args: { url: url(1) } },
				{ name: "web_fetch", args: { url: other } },
				{ name: "web_fetch_structured", args: { url: url(2) } },
			],
			review
		);
		expect(review.mock.calls.map(([call]) => [call.tool, call.args.url])).toEqual([
			["web_fetch", other],
			["web_fetch_structured", url(2)],
		]);
		expect(results).toHaveLength(3);
		expect(results.join()).not.toContain("approval");
	});

	it.each<[string, Review | undefined]>([
		["sends it on", async () => ({ allow: false, reason: "not sure" })],
		["fails", async () => Promise.reject(new Error("down"))],
		["is missing", undefined],
	])("are refused, not read and not asked about, when the reviewer %s", async (_what, review) => {
		const results = await run(
			[
				{ name: "web_fetch", args: { url: other } },
				{ name: "web_fetch_structured", args: { url: other } },
				{ name: "web_fetch", args: { url: url(1) } },
			],
			review
		);
		expect(fetchPage.mock.calls.map(([address]) => address)).toEqual([url(1)]);
		expect(snapshot).not.toHaveBeenCalled();
		expect(results.filter((text) => text.includes("needs the person's approval"))).toHaveLength(2);
	});

	it("run without it once the user allowed the tool for the chat", async () => {
		const review = vi.fn<Review>(async () => ({ allow: false, reason: "no" }));
		await run([{ name: "web_fetch", args: { url: other } }], review, new Set(["web_fetch"]));
		expect(review).not.toHaveBeenCalled();
		expect(fetchPage).toHaveBeenCalledTimes(1);
	});

	it("do not trouble the reviewer with arguments nobody can read", async () => {
		const review = vi.fn<Review>(async () => ({ allow: false, reason: "no" }));
		const { openai, requests } = upstream([
			{ calls: [{ name: "web_fetch", args: { url: other } }] },
			{ content: "done" },
		]);
		const create = openai.chat.completions.create as unknown as (req: Req) => Promise<{
			choices: Array<{ message: { tool_calls: Array<{ function: { arguments: string } }> } }>;
		}>;
		openai.chat.completions.create = (async (req: Req) => {
			const reply = await create(req);
			for (const call of reply.choices[0].message.tool_calls) call.function.arguments = "{broken";
			return reply;
		}) as never;
		const web = createWebFetchBuiltin({
			allowedUrls: allowed(),
			toolApprovalPolicy: "always-allow",
			autoReview: true,
		});
		await runNestedAgent(spec(), ctx, {
			...deps(openai, web),
			toolApproval: {
				policy: "manual",
				approvedTools: new Set(),
				reviewer: { review: review as never },
			},
		});
		expect(review).not.toHaveBeenCalled();
		expect(fetchPage).not.toHaveBeenCalled();
		const answer = requests[1].messages.find((m) => m.role === "tool");
		expect(String(answer?.content)).not.toContain("approval");
	});
});
