import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseToolArguments } from "#lib/server/textGeneration/mcp/toolArgs.ts";
import type { ExecuteToolCallsParams } from "#lib/server/textGeneration/mcp/toolInvocation.ts";
import type {
	BuiltinTool,
	BuiltinToolContext,
	NestedApprovalDecision,
	NestedApprovalTarget,
	NestedTools,
} from "#lib/server/textGeneration/builtinTools/types.ts";
import type { McpToolTextResponse } from "#lib/server/mcp/httpClient.ts";
import { decodeResult, decodeTool, encodeOutcome, encodeTool } from "./codec.ts";
import { codeRunGrant, type RunGrant } from "./grant.ts";
import { createRunToolServer, type RunToolServer } from "./server.ts";
import type { RunToolOutcome, RunToolSource } from "./outcome.ts";

const mcpMock = vi.hoisted(() => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool: mcpMock.callMcpTool,
	getMcpToolTimeoutMs: () => 1_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: vi.fn(async () => ({})) }));
vi.mock("#lib/server/mcp/apps/snapshot.ts", () => ({
	appSnapshotFor: vi.fn(async () => undefined),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { executeToolCalls } = await import("#lib/server/textGeneration/mcp/toolInvocation.ts");

const SERVERS = [{ name: "hf", url: "https://example.test/mcp" }];
const MAPPING = {
	do_thing: { fnName: "do_thing", server: "hf", tool: "do_thing" },
	read_thing: {
		fnName: "read_thing",
		server: "hf",
		tool: "read_thing",
		annotations: { readOnlyHint: true },
	},
};
const DEFINITIONS = [
	{
		type: "function" as const,
		function: {
			name: "do_thing",
			description: "does",
			parameters: { type: "object", properties: { x: { type: "number" } } },
		},
	},
	{ type: "function" as const, function: { name: "read_thing", description: "reads" } },
	{ type: "function" as const, function: { name: "execute_code" } },
	{ type: "function" as const, function: { name: "agent_start" } },
	{ type: "function" as const, function: { name: "host" } },
];
const toPrimitive = (v: unknown) =>
	typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined;
const mcp = (o: Partial<McpToolTextResponse>): McpToolTextResponse => ({
	text: "",
	isError: false,
	...o,
});

/** The turn's own nested tools, as `execute_code` is handed them: the real `executeToolCalls`. */
async function withNestedTools<T>(
	script: (nested: NestedTools, ctx: BuiltinToolContext) => Promise<T>,
	extra: Partial<ExecuteToolCallsParams> = {}
): Promise<T> {
	let captured: T | undefined;
	const host: BuiltinTool = {
		name: "host",
		definition: DEFINITIONS[4],
		async execute(_args, ctx) {
			captured = await script(ctx.nestedTools as NestedTools, ctx);
			return { resultText: "done" };
		},
	};
	const others = ["execute_code", "agent_start"].map<BuiltinTool>((name) => ({
		name,
		definition: { type: "function", function: { name } },
		execute: async () => ({ resultText: "ran" }),
	}));
	for await (const event of executeToolCalls({
		calls: [{ id: "c0", name: "host", arguments: "{}" }],
		mapping: MAPPING,
		servers: SERVERS,
		parseArgs: parseToolArguments,
		toPrimitive,
		processToolOutput: (text) => ({ annotated: text, sources: [] }),
		builtinTools: [host, ...others],
		toolDefinitions: DEFINITIONS,
		...extra,
	})) {
		void event;
	}
	return captured as T;
}

const ask = (decision: NestedApprovalDecision = { allow: true }) =>
	vi.fn(async (_t: NestedApprovalTarget) => decision);

/** A code run's tool server over the turn's real path, and the same path called directly. */
function codeServer(nested: NestedTools, asker = ask(), grant: Partial<RunGrant> = {}) {
	const source: RunToolSource = {
		list: async () => nested.list(),
		call: (name, args, signal) =>
			nested.call(name, args, { parentUuid: "parent", signal, ask: asker }),
	};
	return createRunToolServer({
		grant: { ...codeRunGrant({ userId: "u1", conversationId: "c1" }), ...grant },
		source,
	});
}

let n = 0;
const rpc = (server: RunToolServer, method: string, params?: unknown) =>
	server.handle({ jsonrpc: "2.0", id: ++n, method, ...(params ? { params } : {}) });
const callRpc = async (server: RunToolServer, name: string, args: Record<string, unknown> = {}) => {
	const reply = (await rpc(server, "tools/call", { name, arguments: args })) as unknown as {
		result: Parameters<typeof decodeResult>[0];
	};
	return decodeResult(reply.result);
};

beforeEach(() => {
	mcpMock.callMcpTool.mockReset();
	mcpMock.callMcpTool.mockResolvedValue(mcp({ text: "ok", structured: { n: 1 } }));
});

describe("the run tool server answers as the existing path does (ADR 0166 step 1)", () => {
	it("lists what the turn offers a code run, nothing more and nothing different", async () => {
		await withNestedTools(async (nested) => {
			const direct = nested.list();
			const reply = (await rpc(codeServer(nested), "tools/list")) as unknown as {
				result: { tools: Parameters<typeof decodeTool>[0][] };
			};
			expect(reply.result.tools.map(decodeTool)).toEqual(direct);
			expect(direct.map((t) => t.name)).toEqual(["do_thing", "read_thing", "host"]);
		});
	});

	it("returns the same outcome for a call, through the same dispatch", async () => {
		await withNestedTools(async (nested) => {
			const direct = await nested.call("do_thing", { x: 1 }, { parentUuid: "p", ask: ask() });
			const viaServer = await callRpc(codeServer(nested), "do_thing", { x: 1 });
			expect(viaServer).toEqual(direct);
			expect(direct).toEqual({ ok: true, text: "ok", structured: { n: 1 } });
			expect(mcpMock.callMcpTool).toHaveBeenCalledTimes(2);
		});
	});

	it("refuses what the turn does not offer to code, exactly as before, and dispatches nothing", async () => {
		await withNestedTools(async (nested) => {
			for (const name of ["execute_code", "agent_start", "no_such_tool"]) {
				const direct = await nested.call(name, {}, { parentUuid: "p", ask: ask() });
				const viaServer = await callRpc(codeServer(nested), name);
				expect(viaServer).toEqual(direct);
				expect(viaServer).toMatchObject({ ok: false, kind: "refused" });
			}
			expect(mcpMock.callMcpTool).not.toHaveBeenCalled();
		});
	});

	it("takes the turn's approval path: a writing tool asks, a read-only one does not, a decline raises", async () => {
		const toolApproval = {
			policy: "manual" as const,
			approvedTools: new Set<string>(),
			webFetchAllowedUrls: new Set<string>(),
		};
		await withNestedTools(
			async (nested) => {
				const asker = ask();
				const server = codeServer(nested, asker);
				await callRpc(server, "read_thing");
				expect(asker).not.toHaveBeenCalled();
				expect(await callRpc(server, "do_thing", { x: 2 })).toMatchObject({ ok: true });
				expect(asker).toHaveBeenCalledTimes(1);
				expect(asker.mock.calls[0][0]).toMatchObject({ tool: "hf:do_thing", args: { x: 2 } });

				mcpMock.callMcpTool.mockClear();
				const declined = codeServer(nested, ask({ allow: false, reason: "no thanks" }));
				expect(await callRpc(declined, "do_thing")).toEqual({
					ok: false,
					kind: "declined",
					error: "no thanks",
				});
				expect(mcpMock.callMcpTool).not.toHaveBeenCalled();
			},
			{ toolApproval }
		);
	});

	it("reports a tool's own error as a failure with its message", async () => {
		mcpMock.callMcpTool.mockResolvedValue(mcp({ text: "it broke", isError: true }));
		await withNestedTools(async (nested) => {
			const direct = await nested.call("read_thing", {}, { parentUuid: "p", ask: ask() });
			expect(await callRpc(codeServer(nested), "read_thing")).toEqual(direct);
			expect(direct.ok).toBe(false);
		});
	});
});

describe("the grant", () => {
	const source = (call = vi.fn(async () => ({ ok: true as const, text: "x" }))): RunToolSource => ({
		list: async () => [
			{ name: "a" },
			{ name: "b", description: "bee", parameters: { type: "object" } },
		],
		call,
	});
	const grant = (over: Partial<RunGrant> = {}): RunGrant => ({
		runKind: "nestedCode",
		excluded: new Set(),
		limits: {},
		...over,
	});

	it("lists only what the grant covers, and refuses the rest before the source sees it", async () => {
		const call = vi.fn(async () => ({ ok: true as const, text: "x" }));
		const server = createRunToolServer({
			grant: grant({ offered: new Set(["a", "b"]), excluded: new Set(["b"]) }),
			source: source(call),
		});
		const listed = (await rpc(server, "tools/list")) as unknown as {
			result: { tools: { name: string }[] };
		};
		expect(listed.result.tools.map((t) => t.name)).toEqual(["a"]);
		expect(await callRpc(server, "b")).toMatchObject({ ok: false, kind: "refused" });
		expect(await callRpc(server, "c")).toMatchObject({ ok: false, kind: "refused" });
		expect(call).not.toHaveBeenCalled();
		expect(await callRpc(server, "a")).toEqual({ ok: true, text: "x" });
		expect(call).toHaveBeenCalledTimes(1);
	});

	it("counts a call the grant refuses toward the run's calls", async () => {
		const server = createRunToolServer({
			grant: grant({ excluded: new Set(["b"]), limits: { maxCalls: 2 } }),
			source: source(),
		});
		expect(await callRpc(server, "b")).toMatchObject({ kind: "refused" });
		expect(await callRpc(server, "b")).toMatchObject({ kind: "refused" });
		expect(await callRpc(server, "a")).toMatchObject({ ok: false, kind: "limit" });
	});

	it("a code run's grant carries ADR 0141's exclusions and the nested run kind", () => {
		const g = codeRunGrant({ userId: "u1" });
		expect(g.runKind).toBe("nestedCode");
		expect([...g.excluded].sort()).toEqual([
			"agent_delete",
			"agent_send",
			"agent_start",
			"agent_stop",
			"browse",
			"execute_code",
			"helpers",
			"this_schedule",
		]);
	});

	it("holds the run's limits: the 101st call, an over-large result, and a thrown source", async () => {
		const big = createRunToolServer({
			grant: grant({ limits: { maxResultBytes: 5 } }),
			source: source(vi.fn(async () => ({ ok: true as const, text: "123456" }))),
		});
		expect(await callRpc(big, "a")).toMatchObject({ ok: false, kind: "limit" });
		const many = createRunToolServer({
			grant: grant({ limits: { maxCalls: 2 } }),
			source: source(),
		});
		await callRpc(many, "a");
		await callRpc(many, "a");
		expect(await callRpc(many, "a")).toMatchObject({ ok: false, kind: "limit" });
		const throwing = createRunToolServer({
			grant: grant(),
			source: source(
				vi.fn(async () => {
					throw new Error("boom");
				})
			),
		});
		expect(await callRpc(throwing, "a")).toEqual({ ok: false, kind: "failed", error: "boom" });
	});
});

describe("the wire", () => {
	const server = () =>
		createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: { list: async () => [], call: async () => ({ ok: true, text: "" }) },
		});

	it("answers a request that is not JSON-RPC, or names a method a run is not served, with an error", async () => {
		const s = server();
		expect(await s.handle("nope")).toMatchObject({ error: { code: -32700 } });
		expect(await s.handle(null)).toMatchObject({ error: { code: -32700 } });
		expect(await s.handle({ op: "list", id: 1 })).toMatchObject({ error: { code: -32600 } });
		expect(await rpc(s, "resources/list")).toMatchObject({ error: { code: -32601 } });
		expect(await rpc(s, "sampling/createMessage")).toMatchObject({ error: { code: -32601 } });
	});

	it("keeps each answer with its own request when calls overlap", async () => {
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: {
				list: async () => [],
				call: async (name) => {
					await new Promise((r) => setTimeout(r, name === "slow" ? 40 : 1));
					return { ok: true, text: name };
				},
			},
		});
		const [a, b] = await Promise.all([callRpc(s, "slow"), callRpc(s, "fast")]);
		expect([a, b]).toEqual([
			{ ok: true, text: "slow" },
			{ ok: true, text: "fast" },
		]);
	});

	it("answers a call whose id is already waiting with an error and leaves the first alone", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => (release = r));
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: {
				list: async () => [],
				call: async (name) => (await gate, { ok: true, text: name }),
			},
		});
		const request = (name: string) => ({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name, arguments: {} },
		});
		const first = s.handle(request("first"));
		await new Promise((r) => setTimeout(r, 20));
		expect(await s.handle(request("second"))).toMatchObject({
			id: 7,
			error: { code: -32600 },
		});
		release();
		expect(await first).toMatchObject({
			id: 7,
			result: { content: [{ type: "text", text: "first" }] },
		});
		// Once answered, the id is free again.
		expect(await s.handle(request("third"))).toMatchObject({
			result: { content: [{ text: "third" }] },
		});
	});

	it("refuses a call without a name of 1 to 200 characters, or with arguments that are not an object", async () => {
		const call = vi.fn(async () => ({ ok: true as const, text: "" }));
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: { list: async () => [], call },
		});
		for (const params of [
			undefined,
			{},
			{ name: "" },
			{ name: 5 },
			{ name: "x".repeat(201) },
			{ name: "a", arguments: [1] },
			{ name: "a", arguments: "s" },
		]) {
			expect(await rpc(s, "tools/call", params)).toMatchObject({ error: { code: -32602 } });
		}
		expect(call).not.toHaveBeenCalled();
		expect(await callRpc(s, "x".repeat(200))).toMatchObject({ ok: true });
	});

	it("drops a notification without an answer, and runs no tool call that has no id", async () => {
		const call = vi.fn(async () => ({ ok: true as const, text: "" }));
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: { list: async () => [], call },
		});
		expect(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
		expect(
			await s.handle({ jsonrpc: "2.0", method: "tools/call", params: { name: "a" } })
		).toMatchObject({ error: { code: -32600 } });
		expect(call).not.toHaveBeenCalled();
	});

	it("a closed server aborts waiting calls and refuses new ones", async () => {
		let aborted = false;
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: {
				list: async () => [],
				call: (_n, _a, signal) =>
					new Promise((resolve) =>
						signal.addEventListener("abort", () => {
							aborted = true;
							resolve({ ok: false, kind: "declined", error: "the run ended" });
						})
					),
			},
		});
		const pending = callRpc(s, "a");
		await new Promise((r) => setTimeout(r, 20));
		await s.close();
		expect(aborted).toBe(true);
		expect(await pending).toMatchObject({ ok: false });
		expect(await rpc(s, "tools/list")).toMatchObject({ error: { message: "the run has ended" } });
	});
});

describe("results as MCP results", () => {
	const cases: RunToolOutcome[] = [
		{ ok: true, text: "plain" },
		{ ok: true, text: "t", structured: { a: [1, 2] } },
		{ ok: true, text: "t", structured: [1, 2, 3] },
		{ ok: true, text: "t", structured: "just a string" },
		{ ok: true, text: "" },
		...(["unavailable", "refused", "declined", "limit", "failed"] as const).map(
			(kind): RunToolOutcome => ({ ok: false, kind, error: `e ${kind}` })
		),
	];
	it.each(cases)("round-trips %j", (outcome) => {
		expect(decodeResult(encodeOutcome(outcome))).toEqual(outcome);
	});

	it("puts an object in structuredContent and a failure in isError, as MCP says", () => {
		expect(encodeOutcome({ ok: true, text: "t", structured: { a: 1 } })).toEqual({
			content: [{ type: "text", text: "t" }],
			structuredContent: { a: 1 },
		});
		expect(encodeOutcome({ ok: false, kind: "limit", error: "e" })).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "e" }],
		});
	});

	it("round-trips a tool with and without a parameter schema", () => {
		for (const view of [
			{ name: "a" },
			{
				name: "b",
				description: "d",
				parameters: { type: "object", properties: { q: { type: "string" } } },
			},
			{ name: "c", parameters: {} },
			{ name: "d", parameters: { properties: { q: { type: "string" } } } },
			{ name: "e", parameters: null },
			{ name: "f", parameters: "free text" },
			{ name: "g", parameters: [1] },
		]) {
			expect(decodeTool(encodeTool(view))).toEqual(view);
		}
	});

	it("carries parameters that inputSchema cannot say in _meta, and only those", () => {
		const typed = { type: "object", properties: { q: { type: "string" } } };
		expect(encodeTool({ name: "a", parameters: typed })._meta).toBeUndefined();
		expect(encodeTool({ name: "a", parameters: {} })._meta).toEqual({ "cerea/parameters": {} });
		expect(encodeTool({ name: "a", parameters: { properties: {} } })._meta).toEqual({
			"cerea/parameters": { properties: {} },
		});
		expect(encodeTool({ name: "a" })._meta).toEqual({ "cerea/noParameters": true });
		expect(encodeTool({ name: "a", parameters: {} }).inputSchema).toEqual({ type: "object" });
	});

	it("hands a result over the inline limit out by reference when the caller has a store", async () => {
		const offload = vi.fn(async () => ({ uri: "cerea://t/1", size: 9, mimeType: "text/plain" }));
		const s = createRunToolServer({
			grant: { runKind: "nestedCode", excluded: new Set(), limits: {} },
			source: {
				list: async () => [],
				call: async () => ({ ok: true, text: "x".repeat(9), structured: { k: 1 } }),
			},
			results: { inlineBytes: 4, offload },
		});
		const reply = (await rpc(s, "tools/call", { name: "a", arguments: {} })) as unknown as {
			result: Record<string, unknown>;
		};
		expect(reply.result).toEqual({
			content: [
				{ type: "resource_link", uri: "cerea://t/1", name: "a", mimeType: "text/plain", size: 9 },
			],
		});
		expect(offload).toHaveBeenCalledWith("x".repeat(9), { tool: "a" });
	});
});
