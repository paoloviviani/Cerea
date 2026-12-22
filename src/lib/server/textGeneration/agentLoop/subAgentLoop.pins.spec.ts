/**
 * Characterisation pins for the sub-agent loop, `runNestedAgent` (ADR 0164, "Pin first, then
 * port"). Each scenario records one ordered transcript of everything observable and compares it
 * with a committed file in `subAgentLoop.pins/`. A difference means the loop behaves differently:
 * the files record what it does today, including what looks odd, not what it should do.
 *
 * The real tool executor runs; only the MCP client, the database, the logger, the config and the
 * run's own browser lease scope are stand-ins. Time is faked, so every timestamp is exact.
 *
 * What is recorded, and what is not:
 * - A request key whose value is `undefined` is recorded as absent: on the wire it is the same
 *   request. So a request without tools has no `tools` entry, and `null` would be recorded as such.
 * - The guard line about outside content (`UNTRUSTED_SYSTEM_LINE`) is written out in "plain answer"
 *   only and is a placeholder elsewhere, so an edit of its wording changes one transcript.
 * - Tools are recorded by name, and as full definitions in one scenario.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAI } from "openai";
import { ObjectId } from "mongodb";
import { readdirSync } from "node:fs";

/** The transcript of the scenario under way, and the knobs the stand-ins read. */
const h = vi.hoisted(() => ({
	entries: [] as Array<[string, unknown]>,
	log(kind: string, data?: unknown) {
		// Copied at once: the loop goes on changing what it passed.
		this.entries.push([kind, data === undefined ? null : JSON.parse(JSON.stringify(data))]);
	},
	signals: new WeakMap<AbortSignal, string>(),
	signal(s: AbortSignal | undefined): string {
		if (!s) return "none";
		return `${this.signals.get(s) ?? "unknown"}${s.aborted ? " (aborted)" : ""}`;
	},
	mcp: undefined as
		undefined | ((tool: string, args: unknown, signal?: AbortSignal) => Promise<unknown>),
	leaseBusy: undefined as string | undefined,
	/** Record each request's tools as full definitions rather than by name. */
	fullTools: false,
}));

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		nestedAgentCalls: {
			insertMany: (rows: Array<Record<string, unknown>>) => {
				h.log(
					"log-rows",
					// The id and the time are the only parts of a row that differ run to run.
					rows.map((row) => ({ ...row, _id: undefined, createdAt: undefined }))
				);
				return Promise.resolve({});
			},
		},
	},
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	getMcpToolTimeoutMs: () => 5_000,
	callMcpTool: async (
		server: { name: string },
		tool: string,
		args: unknown,
		options: { signal?: AbortSignal; timeoutMs?: number }
	) => {
		h.log("mcp-call", {
			server: server.name,
			tool,
			args,
			signal: h.signal(options.signal),
			timeoutMs: options.timeoutMs,
		});
		return h.mcp
			? h.mcp(tool, args, options.signal)
			: { text: `${tool} ok`, isError: false, content: [] };
	},
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: async () => ({}) }));
vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy({}, { get: (_t, key) => (key === "getSaved" ? () => undefined : undefined) }),
}));
vi.mock("#lib/server/browser/playwrightLease.ts", async (original) => ({
	...(await original<typeof import("#lib/server/browser/playwrightLease.ts")>()),
	createBrowserLeaseScope: () => {
		h.log("lease", "own scope created");
		return {
			ensure: async (url: string) => {
				h.log("lease", `own scope ensure ${url}`);
				return h.leaseBusy;
			},
			releaseAll: async () => h.log("lease", "own scope released"),
		};
	},
}));

const { runNestedAgent, makeTruncator } = await import("../builtinTools/nestedAgent");
import type { NestedAgentDeps, NestedAgentSpec } from "../builtinTools/nestedAgent";
import type { BuiltinTool, BuiltinToolContext, BuiltinToolResult } from "../builtinTools/types";
import type { McpToolMapping, OpenAiTool } from "#lib/server/mcp/tools.ts";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import type { ToolCallGuard } from "../mcp/toolGuard";
import { UNTRUSTED_SYSTEM_LINE } from "../untrusted";

const T0 = Date.parse("2026-01-02T03:04:05.000Z");

// ---------------------------------------------------------------------------------------------
// The scripted model

/** `kind`: a custom (non-function) tool call, or a function call whose backend omits `type`. */
type CallSpec = { name: string; args?: object | string; kind?: "custom" | "untyped" };
interface Reply {
	content?: string | null;
	calls?: CallSpec[];
	/** `null`: the provider reports no usage. Default 10. */
	tokens?: number | null;
	finish?: string;
	/** A response with no choice at all. */
	noChoice?: boolean;
	/** A provider field that must not be echoed back. */
	reasoning?: string;
}
type RequestOptions = { signal?: AbortSignal; headers?: unknown; timeout?: number };
type Step = Reply | Error | ((opts: RequestOptions) => Reply | Promise<Reply>);

/** An upstream answering from a script; the last step repeats. Ids are `c<request>_<index>`. */
function upstream(...script: Step[]): OpenAI {
	let n = 0;
	const create = async (request: Record<string, unknown>, opts: RequestOptions) => {
		const { messages, tools, ...params } = request;
		h.log("model-request", {
			at: Date.now() - T0,
			params,
			// `undefined` is dropped by the log, as it is on the wire.
			tools: h.fullTools || !tools ? tools : (tools as OpenAiTool[]).map((t) => t.function.name),
			headers: opts.headers,
			timeout: opts.timeout,
			signal: h.signal(opts.signal),
			messages,
		});
		const step = script[Math.min(n, script.length - 1)];
		n += 1;
		if (step instanceof Error) throw step;
		const reply = typeof step === "function" ? await step(opts) : step;
		return {
			choices: reply.noChoice
				? []
				: [
						{
							finish_reason: reply.finish ?? (reply.calls?.length ? "tool_calls" : "stop"),
							message: {
								content: reply.content ?? null,
								...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
								...(reply.calls
									? {
											tool_calls: reply.calls.map((call, i) => {
												const id = `c${n}_${i}`;
												const args =
													typeof call.args === "string"
														? call.args
														: JSON.stringify(call.args ?? {});
												if (call.kind === "custom") {
													return { id, type: "custom", custom: { name: call.name, input: args } };
												}
												return {
													id,
													...(call.kind === "untyped" ? {} : { type: "function" }),
													function: { name: call.name, arguments: args },
												};
											}),
										}
									: {}),
							},
						},
					],
			...(reply.tokens === null
				? {}
				: {
						usage: {
							total_tokens: reply.tokens ?? 10,
							prompt_tokens: (reply.tokens ?? 10) - 1,
							completion_tokens: 1,
						},
					}),
		};
	};
	return { chat: { completions: { create } } } as unknown as OpenAI;
}

/** A request that never answers and fails when its signal aborts. */
const hang =
	(then?: () => void) =>
	(opts: RequestOptions): Promise<Reply> =>
		new Promise((_, reject) => {
			const fail = () => {
				h.log("model-request-aborted", { at: Date.now() - T0, signal: h.signal(opts.signal) });
				reject(new Error("Request was aborted."));
			};
			opts.signal?.addEventListener("abort", fail, { once: true });
			then?.();
			if (opts.signal?.aborted) fail();
		});

const httpError = (status: number, message: string, error?: Record<string, unknown>) =>
	Object.assign(new Error(message), { status, ...(error ? { error } : {}) });

// ---------------------------------------------------------------------------------------------
// Tools

type Impl = (args: Record<string, unknown>) => BuiltinToolResult | Promise<BuiltinToolResult>;

function builtin(name: string, impl: Impl = () => ({ resultText: `${name} result` })): BuiltinTool {
	return {
		name,
		definition: {
			type: "function",
			function: { name, description: name, parameters: { type: "object" } },
		},
		execute: async (args, ctx) => {
			h.log("builtin-call", {
				name,
				args,
				toolCallId: ctx.toolCallId,
				signal: h.signal(ctx.abortSignal),
				sink: Boolean(ctx.elicitationSink),
			});
			return impl(args);
		},
	};
}

const tool = (name: string): OpenAiTool => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object" } },
});

/** `srv_get` is marked read-only by its connector; `srv_write` and `srv_send` need approval. */
const mapping = (): Record<string, McpToolMapping> => ({
	srv_get: {
		fnName: "srv_get",
		server: "srv",
		tool: "get",
		annotations: { readOnlyHint: true },
	} as McpToolMapping,
	srv_write: { fnName: "srv_write", server: "srv", tool: "write" },
	srv_send: { fnName: "srv_send", server: "srv", tool: "send" },
	srv_strict: {
		fnName: "srv_strict",
		server: "srv",
		tool: "strict",
		inputSchema: {
			type: "object",
			properties: { q: { type: "string" } },
			required: ["q"],
			additionalProperties: false,
		},
	},
});

const ALL = ["web_search", "srv_get", "srv_write", "srv_send", "srv_strict"];

type Approval = NonNullable<NestedAgentDeps["toolApproval"]>;
const allow: Approval = { policy: "always-allow", approvedTools: new Set() };
const manual = (extra: Partial<Approval> = {}): Approval => ({
	policy: "manual",
	approvedTools: new Set(),
	...extra,
});

const user = { abort: new AbortController() };

function deps(openai: OpenAI, extra: Partial<NestedAgentDeps> = {}): NestedAgentDeps {
	return {
		openai,
		completionBase: {
			model: "test/model",
			stream: true,
			temperature: 0.2,
			reasoning_effort: "low",
			// The parent's own, which must never reach the sub-agent.
			tools: [tool("parent_only")],
			tool_choice: "required",
		},
		requestHeaders: { Authorization: "Bearer person", "ChatUI-Conversation-ID": "conv" },
		reportUsage: (report) => h.log("usage", report),
		servers: [{ name: "srv", url: "https://srv.test/mcp" }],
		mapping: mapping(),
		mcpTools: ["srv_get", "srv_write", "srv_send", "srv_strict"].map(tool),
		hostBuiltinTools: [builtin("web_search")],
		toolApproval: allow,
		...extra,
	};
}

/** `null` leaves a part out; anything else replaces the default. */
function spec(extra: Partial<NestedAgentSpec> = {}): NestedAgentSpec {
	return {
		label: "delegate",
		displayName: "Sub-agent",
		systemPrompt: "system",
		task: "the brief",
		allowedTools: new Set(ALL),
		maxIterations: 6,
		truncateOutput: (text) => text,
		observer: {
			calling: (calls) => h.log("observer-calling", calls),
			step: (step) => h.log("observer-step", step),
			activity: (text) => h.log("observer-activity", text),
		},
		onThread: (thread) => h.log("thread", thread),
		stop: {
			contextWarn: "STOP:context-warn",
			contextMax: "STOP:context-max",
			iterationLimit: "STOP:iterations",
			repetition: "STOP:repetition",
			budget: "STOP:budget",
			timeLimit: "STOP:time",
		},
		failure: {
			noTools: "FAIL:no-tools",
			contextMax: "FAIL:context",
			iterationLimit: "FAIL:iterations",
			noSummary: "FAIL:no-summary",
			rateLimited: "FAIL:rate-limited",
			budget: "FAIL:budget",
			timeLimit: "FAIL:time",
		},
		progress: { start: "started", done: "finished" },
		...extra,
	};
}

function ctx(extra: Partial<BuiltinToolContext> = {}): BuiltinToolContext {
	return {
		uuid: "card-1",
		toolCallId: "parent-call",
		conversationId: new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa"),
		messageId: "message-1",
		generationId: "generation-1",
		elicitationSink: {
			conversationId: new ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa"),
			emit: (update) => h.log("progress", update),
		},
		abortSignal: user.abort.signal,
		...extra,
	};
}

/** Run the loop to its end, firing whatever timers it waits on, and record what came back. */
async function run(
	s: NestedAgentSpec,
	d: NestedAgentDeps,
	c: BuiltinToolContext = ctx()
): Promise<BuiltinToolResult | undefined> {
	const promise = runNestedAgent(s, c, d);
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true)
	);
	while (!settled) await vi.advanceTimersToNextTimerAsync();
	try {
		const result = await promise;
		h.log("result", result);
		return result;
	} catch (err) {
		h.log("threw", String(err));
		return undefined;
	}
}

/** One transcript entry per block; a request's messages one to a line. */
function transcript(): string {
	return (
		h.entries
			.map(([kind, data], i) => {
				const head = `#${i + 1} ${kind}`;
				if (kind === "model-request" || kind === "thread") {
					const { messages, ...rest } =
						kind === "thread" ? { messages: data as unknown[] } : (data as { messages: unknown[] });
					const lines = messages.map((m) => `  ${JSON.stringify(m)}`).join("\n");
					const fields = kind === "thread" ? "" : ` ${JSON.stringify(rest)}`;
					return `${head}${fields}\n${lines}`;
				}
				return `${head} ${JSON.stringify(data)}`;
			})
			.join("\n") + "\n"
	);
}

const slug = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

/** The one scenario whose transcript writes the guard line out. */
const GUARD_LINE_PIN = "plain answer";
/** As it appears inside a JSON string. */
const GUARD_LINE_JSON = JSON.stringify(UNTRUSTED_SYSTEM_LINE).slice(1, -1);

/** The files the scenarios write, gathered as they are declared. */
const pinned: string[] = [];

/** A test whose transcript is compared with its file when it ends. */
function pin(name: string, body: () => Promise<void>) {
	const file = `${slug(name)}.txt`;
	pinned.push(file);
	it(name, async () => {
		await body();
		const text =
			name === GUARD_LINE_PIN
				? transcript()
				: transcript().replaceAll(GUARD_LINE_JSON, "<UNTRUSTED_SYSTEM_LINE>");
		await expect(text).toMatchFileSnapshot(`./subAgentLoop.pins/${file}`);
	});
}

/** The entries of one kind, for the few facts a pin also states outright. */
const logged = <T>(kind: string) => h.entries.filter(([k]) => k === kind).map(([, d]) => d as T);

beforeEach(() => {
	h.entries.length = 0;
	h.mcp = undefined;
	h.leaseBusy = undefined;
	h.fullTools = false;
	user.abort = new AbortController();
	h.signals.set(user.abort.signal, "user");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	vi.setSystemTime(T0);
	// Fake timers do not reach AbortSignal.timeout, and a signal does not say whose it is.
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const c = new AbortController();
		h.log("deadline-armed", ms);
		h.signals.set(c.signal, "deadline");
		setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), ms);
		return c.signal;
	});
	const any = AbortSignal.any.bind(AbortSignal);
	vi.spyOn(AbortSignal, "any").mockImplementation((list) => {
		const all = [...list];
		const combined = any(all);
		h.signals.set(combined, all.map((s) => h.signals.get(s) ?? "unknown").join("+"));
		return combined;
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const search = (q: string): CallSpec => ({ name: "web_search", args: { q } });
const write = (v: string): CallSpec => ({ name: "srv_write", args: { v } });
const send = (v: string): CallSpec => ({ name: "srv_send", args: { v } });
const get = (v: string): CallSpec => ({ name: "srv_get", args: { v } });
const done: Reply = { content: "the answer" };

// ---------------------------------------------------------------------------------------------

describe("answers and tool rounds", () => {
	pin("plain answer", async () => {
		await run(spec(), deps(upstream(done)));
	});

	pin("one tool round with a preamble", async () => {
		await run(
			spec(),
			deps(upstream({ content: "looking", reasoning: "secret", calls: [search("a")] }, done))
		);
	});

	pin("several tool rounds with blank preambles", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{ content: "  \n", calls: [search("a")] },
					{ content: "", calls: [get("b")] },
					{ calls: [write("c")] },
					done
				)
			)
		);
	});

	pin("parallel calls finishing out of order", async () => {
		h.mcp = async (name) => {
			if (name === "get") await new Promise((resolve) => setTimeout(resolve, 100));
			return { text: `${name} ok`, isError: false, content: [] };
		};
		await run(spec(), deps(upstream({ calls: [get("1"), search("2"), write("3")] }, done)));
	});

	pin("a round mixing allowed, unlisted and failing calls", async () => {
		h.mcp = async (name) => {
			if (name === "write") return { text: "no space", isError: true, content: [] };
			if (name === "send") throw new Error("socket hang up");
			return { text: `${name} ok`, isError: false, content: [] };
		};
		await run(
			spec(),
			deps(
				upstream(
					{
						calls: [
							write("a"),
							{ name: "rm_rf" },
							search("b"),
							send("c"),
							{ name: "parent_only" },
							get("d"),
							{ name: "" },
						],
					},
					done
				)
			)
		);
	});

	pin("a round of unlisted calls only", async () => {
		await run(spec(), deps(upstream({ calls: [{ name: "nope" }] }, done)));
	});

	pin("a builtin that returns an error and one that throws", async () => {
		await run(
			spec({ allowedTools: new Set(["web_search", "boom"]) }),
			deps(upstream({ calls: [search("a"), { name: "boom" }] }, done), {
				hostBuiltinTools: [
					builtin("web_search", () => ({ error: "nothing found" })),
					builtin("boom", () => {
						throw new Error("exploded");
					}),
				],
			})
		);
	});

	pin("a builtin shadows a connector tool of the same name", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [get("a")] }, done), {
				hostBuiltinTools: [builtin("srv_get"), builtin("not_allowed")],
				toolApproval: manual(),
			})
		);
	});

	pin("no observer no sink no thread hook", async () => {
		await run(
			spec({ observer: undefined, onThread: undefined }),
			deps(upstream({ calls: [search("a"), { name: "nope" }] }, done), {
				reportUsage: undefined,
			}),
			{ uuid: "card-1", toolCallId: "parent-call" }
		);
	});

	pin("no allowed tool at all", async () => {
		await run(spec({ allowedTools: new Set(["nothing"]) }), deps(upstream(done)));
	});
});

describe("what a request and a reply carry", () => {
	pin("custom tool calls are dropped from a reply", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{
						content: "mixed",
						calls: [
							{ name: "web_search", args: "raw", kind: "custom" },
							{ name: "srv_get", args: { v: "a" }, kind: "untyped" },
							search("b"),
						],
					},
					// Nothing but a custom call: the reply is taken as the answer.
					{ content: "the answer", calls: [{ name: "web_search", kind: "custom" }] }
				)
			)
		);
	});

	pin("a request carries the full tool definitions", async () => {
		h.fullTools = true;
		const described = (name: string): OpenAiTool => ({
			type: "function",
			function: {
				name,
				description: `What ${name} does.`,
				parameters: {
					type: "object",
					properties: { q: { type: "string", description: `The q of ${name}.` } },
					required: ["q"],
					additionalProperties: false,
				},
			},
		});
		await run(
			spec(),
			deps(upstream(done), {
				hostBuiltinTools: [{ ...builtin("web_search"), definition: described("web_search") }],
				mcpTools: [described("srv_get"), described("srv_write")],
			})
		);
	});
});

describe("arguments and guards", () => {
	pin("unparseable arguments are answered and replaced in history", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{
						calls: [
							{ name: "srv_write", args: "{" },
							{ name: "web_search", args: "[1]" },
							{ name: "nope", args: '{"a":' },
							{ name: "srv_get", args: "" },
						],
					},
					done
				)
			)
		);
	});

	const recordingGuard = (refuse: string[] = []): ToolCallGuard => ({
		allowParking: false,
		async before(call) {
			h.log("guard-before", { fn: call.fnName, args: call.args, serverUrl: call.serverUrl });
			return refuse.includes(call.fnName)
				? { allow: false, message: `guard refused ${call.fnName}` }
				: { allow: true, ticket: call.fnName };
		},
		async after(ticket, outcome) {
			h.log("guard-after", { ticket, outcome });
			return undefined;
		},
	});

	pin("schema preflight then approval then the spec guard", async () => {
		h.mcp = async (name) => ({ text: `${name} ok`, isError: name === "get", content: [] });
		await run(
			spec({ guard: recordingGuard(["srv_send"]) }),
			deps(
				upstream(
					{
						calls: [
							// Fails its schema: neither approval nor the guard is reached.
							{ name: "srv_strict", args: { wrong: 1 } },
							// Passes the schema, not approved: the guard is not reached.
							{ name: "srv_strict", args: { q: "ok" } },
							write("unapproved"),
							// Approved, then refused by the spec's guard.
							send("x"),
							get("read-only"),
							search("builtins are not guarded"),
						],
					},
					done
				),
				{ toolApproval: manual({ approvedTools: new Set(["srv:send"]) }) }
			)
		);
	});

	pin("approval refuses before the spec guard is asked", async () => {
		await run(
			spec({ guard: recordingGuard(["srv_write"]) }),
			deps(upstream({ calls: [write("x")] }, done), { toolApproval: manual() })
		);
	});

	pin("a server outside requireToolServer is not offered", async () => {
		await run(
			spec({
				allowedTools: new Set(["srv_get", "other_do", "ghost", "web_search"]),
				requireToolServer: (server) => server.url === "https://other.test/mcp",
			}),
			deps(upstream({ calls: [get("a"), { name: "other_do" }] }, done), {
				servers: [
					{ name: "srv", url: "https://srv.test/mcp" },
					{ name: "other", url: "https://other.test/mcp" },
				],
				mapping: { ...mapping(), other_do: { fnName: "other_do", server: "other", tool: "do" } },
				mcpTools: [tool("srv_get"), tool("other_do"), tool("ghost")],
			})
		);
	});
});

describe("cut and empty answers", () => {
	const cut = (content: string | null): Reply => ({ content, finish: "length" });

	pin("cut once then answered", async () => {
		await run(spec(), deps(upstream(cut("  half  "), done)));
	});

	pin("cut twice then answered", async () => {
		await run(spec(), deps(upstream(cut(null), cut("   "), done)));
	});

	pin("cut three times surfaces the content", async () => {
		await run(spec(), deps(upstream(cut("one"), cut("two"), cut("three"))));
	});

	pin("cut three times with nothing is a failure", async () => {
		await run(spec(), deps(upstream(cut(null))));
	});

	pin("a cut response that carries calls runs them", async () => {
		await run(spec(), deps(upstream({ calls: [search("a")], finish: "length" }, done)));
	});

	pin("cut retries are used up by the iteration cap", async () => {
		await run(spec({ maxIterations: 2 }), deps(upstream(cut("a"), cut("b"), done)));
	});

	pin("an empty answer", async () => {
		await run(spec(), deps(upstream({ content: "" })));
	});

	pin("a null answer", async () => {
		await run(spec(), deps(upstream({ content: null })));
	});

	pin("a response with no choice", async () => {
		await run(spec(), deps(upstream({ noChoice: true })));
	});

	pin("a whitespace answer is returned as is", async () => {
		await run(spec(), deps(upstream({ content: "  " })));
	});
});

describe("repetition", () => {
	const q = (args: string): Reply => ({ calls: [{ name: "srv_get", args }] });

	pin("three identical calls with reordered keys nudge once", async () => {
		await run(
			spec(),
			deps(
				upstream(
					q('{"a":1,"b":{"c":[1,{"e":2,"d":3}]}}'),
					q('{"b":{"c":[1,{"d":3,"e":2}]},"a":1}'),
					q('{ "a": 1, "b": {"c": [1, {"e": 2, "d": 3}]} }'),
					q('{"a":1,"b":{"c":[1,{"e":2,"d":3}]}}'),
					done
				)
			)
		);
	});

	pin("two identical calls and a different one do not nudge", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{ calls: [search("a"), search("a"), get("a")] },
					{ calls: [{ name: "web_search", args: { q: "b" } }] },
					done
				)
			)
		);
	});

	pin("refused and unparseable calls are counted", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{ calls: [{ name: "nope", args: "{" }] },
					{ calls: [{ name: "nope", args: "{" }] },
					{ calls: [{ name: "nope", args: "{" }] },
					done
				)
			)
		);
	});
});

type Summary = [label: string, step: Step];
const summaries: Summary[] = [
	["answered", { content: "summary" }],
	["empty", { content: "" }],
	["failing", httpError(500, "500 summary broke")],
];

describe("limits", () => {
	describe.each(summaries)("forced summary %s", (label, summary) => {
		pin(`iteration limit summary ${label}`, async () => {
			await run(
				spec({ maxIterations: 2 }),
				deps(upstream({ calls: [search("a")] }, { calls: [search("b")] }, summary))
			);
		});

		pin(`time limit between rounds summary ${label}`, async () => {
			await run(
				spec({ deadlineMs: 1_000 }),
				deps(upstream({ calls: [search("a")] }, summary), {
					hostBuiltinTools: [
						builtin("web_search", () => {
							vi.advanceTimersByTime(1_000);
							return { resultText: "slow" };
						}),
					],
				})
			);
		});

		pin(`token budget summary ${label}`, async () => {
			await run(
				spec({ maxTotalTokens: 100 }),
				deps(
					upstream(
						{ calls: [search("a")], tokens: 40 },
						{ calls: [search("b")], tokens: 59 },
						{ calls: [search("c")], tokens: 1 },
						summary
					)
				)
			);
		});

		pin(`context limit summary ${label}`, async () => {
			await run(
				spec(),
				deps(
					upstream(
						{ calls: [search("a")], tokens: 849 },
						{ calls: [search("b")], tokens: 850 },
						{ calls: [search("c")], tokens: 949 },
						{ calls: [search("d")], tokens: 950 },
						summary
					),
					{ contextLengthTokens: 1_000 }
				)
			);
		});
	});

	const bare = {
		stop: {
			contextWarn: "STOP:context-warn",
			contextMax: "STOP:context-max",
			iterationLimit: "STOP:iterations",
			repetition: "STOP:repetition",
		},
		failure: {
			noTools: "FAIL:no-tools",
			contextMax: "FAIL:context",
			iterationLimit: "FAIL:iterations",
			noSummary: "FAIL:no-summary",
			rateLimited: "FAIL:rate-limited",
		},
	};

	pin("budget texts fall back to the iteration ones", async () => {
		await run(
			spec({ ...bare, maxTotalTokens: 10 }),
			deps(upstream({ calls: [search("a")] }, { content: "" }))
		);
	});

	pin("time texts fall back to the iteration ones between rounds", async () => {
		await run(
			spec({ ...bare, deadlineMs: 50 }),
			deps(upstream({ calls: [search("a")] }, { content: "" }), {
				hostBuiltinTools: [
					builtin("web_search", () => {
						vi.advanceTimersByTime(60);
						return { resultText: "slow" };
					}),
				],
			})
		);
	});

	pin("time texts fall back to the iteration ones mid request", async () => {
		await run(spec({ ...bare, deadlineMs: 50 }), deps(upstream(hang(), { content: "" })));
	});

	pin("time limit mid request", async () => {
		await run(spec({ deadlineMs: 1_000 }), deps(upstream(hang(), { content: "partial" })));
	});

	pin("time limit mid request without a user signal", async () => {
		await run(
			spec({ deadlineMs: 1_000 }),
			deps(upstream(hang(), { content: "partial" })),
			ctx({ abortSignal: undefined })
		);
	});

	pin("time limit mid tool reads as aborted by user", async () => {
		h.mcp = (_name, _args, signal) =>
			new Promise((_, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("Request was aborted.")));
			});
		await run(
			spec({ deadlineMs: 1_000 }),
			deps(upstream({ calls: [get("a")] }, { content: "partial" }))
		);
	});

	pin("time limit during a backoff", async () => {
		await run(
			spec({ deadlineMs: 5_000 }),
			deps(upstream(httpError(429, "429 slow down"), { content: "partial" }))
		);
	});

	pin("time comes before budget and context", async () => {
		await run(
			spec({ deadlineMs: 50, maxTotalTokens: 10 }),
			deps(upstream({ calls: [search("a")], tokens: 960 }, done), {
				contextLengthTokens: 1_000,
				hostBuiltinTools: [
					builtin("web_search", () => {
						vi.advanceTimersByTime(60);
						return { resultText: "slow" };
					}),
				],
			})
		);
	});

	pin("budget comes before context", async () => {
		await run(
			spec({ maxTotalTokens: 10 }),
			deps(upstream({ calls: [search("a")], tokens: 960 }, done), { contextLengthTokens: 1_000 })
		);
	});

	pin("the max_tokens reserve lowers both context thresholds", async () => {
		const d = deps(
			upstream(
				{ calls: [search("a")], tokens: 679 },
				{ calls: [search("b")], tokens: 680 },
				{ calls: [search("c")], tokens: 759 },
				{ calls: [search("d")], tokens: 760 },
				done
			),
			{ contextLengthTokens: 1_000 }
		);
		d.completionBase.max_tokens = 200;
		await run(spec(), d);
	});

	pin("a reserve near the window leaves a quarter of it", async () => {
		const d = deps(
			upstream(
				{ calls: [search("a")], tokens: 211 },
				{ calls: [search("b")], tokens: 212 },
				{ calls: [search("c")], tokens: 236 },
				{ calls: [search("d")], tokens: 237 },
				done
			),
			{ contextLengthTokens: 1_000 }
		);
		d.completionBase.max_tokens = 900;
		await run(spec(), d);
	});

	pin("without a context length the window is 200000", async () => {
		await run(
			spec(),
			deps(
				upstream(
					{ calls: [search("a")], tokens: 169_999 },
					{ calls: [search("b")], tokens: 170_000 },
					{ calls: [search("c")], tokens: 189_999 },
					{ calls: [search("d")], tokens: 190_000 },
					done
				)
			)
		);
	});

	pin("no usage reported uses an estimate for context", async () => {
		await run(
			spec({ task: "x".repeat(1_200) }),
			deps(
				upstream(
					{ calls: [search("a")], tokens: null },
					{ calls: [search("b")], tokens: null },
					done
				),
				{ contextLengthTokens: 500 }
			)
		);
	});

	pin("no usage reported uses an estimate for the budget", async () => {
		await run(
			spec({ maxTotalTokens: 200 }),
			deps(
				upstream(
					{ calls: [search("a")], tokens: null },
					{ calls: [search("b")], tokens: null },
					done
				)
			)
		);
	});

	pin("a warning goes out before the last iteration", async () => {
		await run(
			spec({ maxIterations: 2 }),
			deps(upstream({ calls: [search("a")], tokens: 900 }, { calls: [search("b")] }, done), {
				contextLengthTokens: 1_000,
			})
		);
	});

	pin("no iterations goes straight to the summary", async () => {
		await run(spec({ maxIterations: 0 }), deps(upstream(done)));
	});

	pin("a forced summary is retried after a throttle", async () => {
		await run(
			spec({ maxIterations: 0, deadlineMs: 60_000 }),
			deps(upstream(httpError(429, "429 slow down"), done))
		);
	});

	pin("a forced summary that returns calls ignores them", async () => {
		await run(
			spec({ maxIterations: 0 }),
			deps(upstream({ content: "text", calls: [search("a")] }))
		);
	});
});

// ---------------------------------------------------------------------------------------------
// Approvals

/** A relay that records what it is given and answers as told; returns what it kept. */
function relay(answer: boolean | (() => Promise<boolean>) = true) {
	const kept: PausedNestedRun[] = [];
	return {
		kept,
		relay: {
			pause: async (paused: PausedNestedRun, ask: unknown) => {
				h.log("relay-pause", { ask, paused });
				kept.push(JSON.parse(JSON.stringify(paused)) as PausedNestedRun);
				return typeof answer === "function" ? answer() : answer;
			},
		},
	};
}

const asking = (extra: Partial<Approval> = {}) => manual({ relay: true, ...extra });

describe("approvals", () => {
	pin("refused with no approval state", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [write("a"), get("b"), search("c")] }, done), {
				toolApproval: undefined,
			})
		);
	});

	pin("approved for the conversation", async () => {
		await run(
			spec({ relay: relay().relay }),
			deps(upstream({ calls: [write("a"), send("b")] }, done), {
				toolApproval: asking({ approvedTools: new Set(["srv:write", "srv:send"]) }),
			})
		);
	});

	pin("an unattended run refuses in its own words", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [write("a")] }, done), {
				toolApproval: manual({ unattended: true }),
			})
		);
	});

	pin("a relay the turn does not offer is ignored", async () => {
		await run(
			spec({ relay: relay().relay }),
			deps(upstream({ calls: [write("a")] }, done), { toolApproval: manual() })
		);
	});

	const pauseAndResume = async (yes: boolean) => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(
			upstream(
				{
					content: "writing",
					calls: [get("r"), write("a"), { name: "nope" }, search("s")],
				},
				done
			),
			{ toolApproval: asking() }
		);
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: yes } }, d);
	};

	pin("paused then resumed with yes", async () => {
		await pauseAndResume(true);
	});

	pin("paused then resumed with no", async () => {
		await pauseAndResume(false);
	});

	pin("several gated calls are asked about one at a time", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(upstream({ calls: [write("1"), send("2"), write("3")] }, done), {
			toolApproval: asking(),
		});
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
		await run({ ...s, resume: { paused: r.kept[1], allow: false } }, d);
		await run({ ...s, resume: { paused: r.kept[2], allow: true } }, d);
	});

	pin("a tool granted while queued runs unasked", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const openai = upstream({ calls: [write("1"), send("2"), write("3")] }, done);
		await run(s, deps(openai, { toolApproval: asking() }));
		await run(
			{ ...s, resume: { paused: r.kept[0], allow: true } },
			deps(openai, { toolApproval: asking({ approvedTools: new Set(["srv:write"]) }) })
		);
		await run(
			{ ...s, resume: { paused: r.kept[1], allow: true } },
			deps(openai, { toolApproval: asking({ approvedTools: new Set(["srv:write"]) }) })
		);
	});

	pin("a call granted before resume still follows the persons no", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const openai = upstream({ calls: [write("1")] }, done);
		await run(s, deps(openai, { toolApproval: asking() }));
		await run(
			{ ...s, resume: { paused: r.kept[0], allow: false } },
			deps(openai, { toolApproval: allow })
		);
	});

	pin("a yes still goes through the schema and the spec guard", async () => {
		const r = relay();
		const s = spec({
			relay: r.relay,
			guard: {
				allowParking: false,
				async before(call) {
					h.log("guard-before", call.fnName);
					return call.fnName === "srv_write"
						? { allow: false, message: "guard says no" }
						: { allow: true };
				},
				async after() {
					return undefined;
				},
			},
		});
		const d = deps(
			upstream({ calls: [{ name: "srv_strict", args: { bad: 1 } }, write("w")] }, done),
			{ toolApproval: asking() }
		);
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
		await run({ ...s, resume: { paused: r.kept[1], allow: true } }, d);
	});

	pin("pause returns false", async () => {
		await run(
			spec({ relay: relay(false).relay }),
			deps(upstream({ calls: [write("a"), send("b")] }, done), { toolApproval: asking() })
		);
	});

	pin("pause throws", async () => {
		await run(
			spec({
				relay: relay(async () => {
					throw new Error("database down");
				}).relay,
			}),
			deps(upstream({ calls: [write("a"), send("b")] }, done), { toolApproval: asking() })
		);
	});

	pin("abort between queued gated calls", async () => {
		await run(
			spec({
				relay: relay(async () => {
					user.abort.abort();
					return false;
				}).relay,
			}),
			deps(upstream({ calls: [write("a"), send("b")] }, done), { toolApproval: asking() })
		);
	});

	pin("abort during an approved call leaves the next one unanswered", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(upstream({ calls: [write("a"), send("b")] }, done), {
			toolApproval: asking(),
		});
		await run(s, d);
		h.mcp = async () => {
			user.abort.abort();
			throw new Error("Request was aborted.");
		};
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("resume of a stopped turn does nothing", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(upstream({ calls: [write("a")] }, done), { toolApproval: asking() });
		await run(s, d);
		user.abort.abort();
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("resume keeps every counter", async () => {
		const r = relay();
		const s = spec({
			relay: r.relay,
			task: "the brief",
			maxTotalTokens: 3_400,
			deadlineMs: 10_000,
			maxIterations: 12,
			pullMessages: () => {
				h.log("pull-messages");
				return [];
			},
		});
		const slow = (reply: Reply, ms: number) => () => {
			vi.advanceTimersByTime(ms);
			return reply;
		};
		const d = deps(
			upstream(
				// Repetition: three identical calls, nudged after this round.
				slow({ calls: [search("same"), search("same"), search("same")], tokens: 100 }, 1_000),
				// One cut retry spent, and the context warning goes out after it.
				slow({ content: "half", finish: "length", tokens: 860 }, 1_000),
				slow({ calls: [write("w"), search("same")], tokens: 500 }, 1_000),
				// After the resume: one more cut retry, no second nudge or warning.
				slow({ content: "half again", finish: "length", tokens: 500 }, 500),
				slow({ calls: [search("same")], tokens: 500 }, 500),
				// Past the warning line again: it was already given.
				slow({ calls: [search("new")], tokens: 860 }, 500),
				slow({ calls: [search("newer")], tokens: 200 }, 500),
				{ content: "summary" }
			),
			{ toolApproval: asking(), contextLengthTokens: 1_000 }
		);
		await run(s, d);
		// The person takes an hour: none of it is the run's time.
		vi.advanceTimersByTime(3_600_000);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("resume with the context already full", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(upstream({ calls: [write("w")], tokens: 960 }, done), {
			toolApproval: asking(),
			contextLengthTokens: 1_000,
		});
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("resume with the cut retries already spent", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const half: Reply = { content: "half", finish: "length" };
		const d = deps(upstream(half, half, { calls: [write("w")] }, { ...half, content: "last" }), {
			toolApproval: asking(),
		});
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("a repeated round that paused is nudged after it resumes", async () => {
		const r = relay();
		const s = spec({ relay: r.relay });
		const d = deps(upstream({ calls: [write("a"), write("a"), write("a")] }, done), {
			toolApproval: asking({ approvedTools: new Set() }),
		});
		await run(s, d);
		await run({ ...s, resume: { paused: r.kept[0], allow: false } }, d);
		await run({ ...s, resume: { paused: r.kept[1], allow: false } }, d);
		await run({ ...s, resume: { paused: r.kept[2], allow: false } }, d);
	});

	pin("a run that pauses twice keeps all its active time", async () => {
		const r = relay();
		const s = spec({ relay: r.relay, deadlineMs: 10_000 });
		const slow = (reply: Reply, ms: number) => () => {
			vi.advanceTimersByTime(ms);
			return reply;
		};
		const d = deps(
			upstream(slow({ calls: [write("a")] }, 300), slow({ calls: [write("b")] }, 400), done),
			{ toolApproval: asking() }
		);
		await run(s, d);
		vi.advanceTimersByTime(60_000);
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
		expect(r.kept.map((p) => p.activeMs)).toEqual([300, 700]);
		vi.advanceTimersByTime(60_000);
		await run({ ...s, resume: { paused: r.kept[1], allow: true } }, d);
	});

	pin("a deadline that passes before a gated call still asks about it", async () => {
		const r = relay();
		const s = spec({ relay: r.relay, deadlineMs: 1_000 });
		const d = deps(upstream({ calls: [search("slow"), write("a")] }, done), {
			toolApproval: asking(),
			hostBuiltinTools: [
				builtin("web_search", () => {
					vi.advanceTimersByTime(1_000);
					return { resultText: "slow" };
				}),
			],
		});
		await run(s, d);
		expect(r.kept).toHaveLength(1);
	});

	pin("a resumed run whose time is already spent", async () => {
		const r = relay();
		const s = spec({ relay: r.relay, deadlineMs: 1_000 });
		const d = deps(
			upstream(
				() => {
					vi.advanceTimersByTime(999);
					return { calls: [write("a")] };
				},
				hang(),
				{ content: "summary" }
			),
			{ toolApproval: asking() }
		);
		await run(s, d);
		await run({ ...s, resume: { paused: { ...r.kept[0], activeMs: 5_000 }, allow: true } }, d);
	});
});

// ---------------------------------------------------------------------------------------------
// Auto: the reviewer

type Verdict = "allow" | "escalate" | "throw";

function reviewer(verdict: (tool: string) => Verdict) {
	return {
		review: async (ask: { tool: string }, signal?: AbortSignal) => {
			h.log("reviewer-ask", { ask, signal: h.signal(signal) });
			const v = verdict(ask.tool);
			if (v === "throw") throw new Error("reviewer down");
			return { allow: v === "allow", reason: v } as { allow: true; reason: string };
		},
	};
}

const reviewUserMessages = [
	{ text: "Please file the report at https://reports.example.org", origin: "typed" },
	{ text: "model text that must not count", origin: "model" },
];

const contexts = () =>
	logged<{ ask: { context?: ReviewContext } }>("reviewer-ask").map((e) => e.ask.context);

describe("the reviewer", () => {
	pin("reviewer allows and escalates in one round", async () => {
		const r = relay();
		const s = spec({ relay: r.relay, task: "Delegated: file the report" });
		const d = deps(
			upstream(
				{ calls: [search("earlier"), get("page")] },
				{
					content: "Now I send it to reports.example.org.",
					calls: [
						write("a"),
						{ name: "srv_send", args: { url: "https://reports.example.org/in" } },
						get("now"),
						search("now"),
						{ name: "nope" },
						write("c"),
					],
				},
				done
			),
			{
				reviewUserMessages,
				toolApproval: asking({
					reviewer: reviewer((t) => (t === "srv:write" ? "allow" : "escalate")),
				}),
			}
		);
		await run(s, d);
		// Three asks: the two writes and the send. Each carries its whole context (ADR 0156).
		expect(contexts()).toHaveLength(3);
		for (const context of contexts()) {
			expect(context?.userWords).toContain("Please file the report");
			expect(context?.userWords).not.toContain("must not count");
			expect(context?.agentDid).toContain("web_search");
			expect(context?.agentDid).toContain("[same round]");
			expect(context?.agentDid).toContain("Now I send it");
			expect(context?.modelPrompts).toContain("Delegated: file the report");
			expect(context?.targets).toBeTruthy();
		}
		await run({ ...s, resume: { paused: r.kept[0], allow: true } }, d);
	});

	pin("reviewer reads a resumed thread and no user messages", async () => {
		await run(
			spec({
				task: "and again",
				history: [
					{ role: "user", content: "old brief" },
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{ id: "old", type: "function", function: { name: "srv_get", arguments: "{}" } },
						],
					},
					{ role: "tool", tool_call_id: "old", content: "old result" },
				],
			}),
			deps(upstream({ calls: [write("a")] }, done), {
				toolApproval: manual({ reviewer: reviewer(() => "allow") }),
			})
		);
		expect(contexts()[0]?.userWords).toBeNull();
		expect(contexts()[0]?.agentDid).toContain("srv_get");
		expect(contexts()[0]?.modelPrompts).toContain("old brief");
	});

	pin("reviewer escalates without a relay", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [write("a")] }, done), {
				reviewUserMessages,
				toolApproval: manual({ reviewer: reviewer(() => "escalate") }),
			})
		);
	});

	pin("reviewer escalates and the relay cannot ask", async () => {
		await run(
			spec({ relay: relay(false).relay }),
			deps(upstream({ calls: [write("a")] }, done), {
				toolApproval: asking({ reviewer: reviewer(() => "escalate") }),
			})
		);
	});

	pin("reviewer throws", async () => {
		await run(
			spec({ relay: relay().relay }),
			deps(upstream({ calls: [write("a"), send("b")] }, done), {
				toolApproval: asking({
					reviewer: reviewer((t) => (t === "srv:write" ? "throw" : "allow")),
				}),
			})
		);
	});

	pin("reviewer is not asked about what needs no approval", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [get("a"), search("b"), write("c"), { name: "nope" }] }, done), {
				toolApproval: manual({
					approvedTools: new Set(["srv:write"]),
					reviewer: reviewer(() => "escalate"),
				}),
			})
		);
	});

	pin("reviewer in an unattended run", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [write("a"), send("b")] }, done), {
				toolApproval: manual({
					unattended: true,
					reviewer: reviewer((t) => (t === "srv:write" ? "allow" : "escalate")),
				}),
			})
		);
	});

	pin("the reviewer hears the persons stop and not the deadline", async () => {
		await run(
			spec({ deadlineMs: 60_000 }),
			deps(upstream({ calls: [write("a")] }, done), {
				toolApproval: manual({ reviewer: reviewer(() => "allow") }),
			})
		);
	});

	/** A reviewer that takes a while, and records when each review starts and ends. */
	const slowReviewer = (verdict: (tool: string) => Verdict, during?: () => void) => ({
		review: async (ask: { tool: string }) => {
			h.log("review-start", { tool: ask.tool, at: Date.now() - T0 });
			during?.();
			await new Promise((resolve) => setTimeout(resolve, 100));
			h.log("review-end", { tool: ask.tool, at: Date.now() - T0 });
			return { allow: verdict(ask.tool) === "allow", reason: "slow" } as {
				allow: true;
				reason: string;
			};
		},
	});

	pin("the reviews of a round run all at once", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [write("a"), send("b"), write("c")] }, done), {
				toolApproval: manual({ reviewer: slowReviewer(() => "allow") }),
			})
		);
	});

	// The loop does not return as soon as the reviewers answer: it goes on to run the round.
	pin("the person stops during a review", async () => {
		const r = relay();
		await run(
			spec({ relay: r.relay }),
			deps(upstream({ calls: [get("a"), search("b"), write("c"), send("d")] }, done), {
				toolApproval: asking({
					reviewer: slowReviewer(
						(t) => (t === "srv:write" ? "allow" : "escalate"),
						() => user.abort.abort()
					),
				}),
			})
		);
	});

	pin("an allowed call still meets the schema", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [{ name: "srv_strict", args: { bad: 1 } }] }, done), {
				toolApproval: manual({ reviewer: reviewer(() => "allow") }),
			})
		);
	});
});

// ---------------------------------------------------------------------------------------------

describe("stopping", () => {
	pin("abort before start", async () => {
		user.abort.abort();
		await run(spec(), deps(upstream(done)));
	});

	pin("abort mid request", async () => {
		await run(spec(), deps(upstream(hang(() => queueMicrotask(() => user.abort.abort())))));
	});

	pin("abort mid request with a deadline", async () => {
		await run(
			spec({ deadlineMs: 60_000 }),
			deps(upstream(hang(() => queueMicrotask(() => user.abort.abort()))))
		);
	});

	pin("abort mid tool", async () => {
		h.mcp = async (name) => {
			if (name === "write") user.abort.abort();
			throw new Error("Request was aborted.");
		};
		await run(spec(), deps(upstream({ calls: [write("a"), get("b")] }, done)));
	});

	pin("abort during a builtin keeps its result", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [search("a")] }, done), {
				hostBuiltinTools: [
					builtin("web_search", () => {
						user.abort.abort();
						return { resultText: "came back anyway" };
					}),
				],
			})
		);
	});

	pin("abort during the forced summary", async () => {
		await run(
			spec({ maxIterations: 0 }),
			deps(upstream(hang(() => queueMicrotask(() => user.abort.abort()))))
		);
	});

	pin("abort during a backoff", async () => {
		await run(
			spec(),
			deps(
				upstream(() => {
					setTimeout(() => user.abort.abort(), 2_000);
					throw httpError(429, "429 slow down");
				})
			)
		);
	});

	pin("abort after an answer still returns it", async () => {
		await run(
			spec(),
			deps(
				upstream(() => {
					user.abort.abort();
					return done;
				})
			)
		);
	});
});

describe("gateway errors", () => {
	const quota = httpError(429, "429 Quota exceeded. user limit of 5 cost per month exceeded", {
		type: "insufficient_quota",
		code: "quota_exceeded",
		message: "Quota exceeded. user limit of 5 cost per month exceeded (current 5)",
	});

	pin("quota spent", async () => {
		await run(spec(), deps(upstream(quota)));
	});

	pin("throttled until the schedule runs out", async () => {
		await run(spec(), deps(upstream(httpError(429, "429 slow down"))));
	});

	pin("throttled once then answered", async () => {
		await run(spec(), deps(upstream(httpError(429, "429 slow down"), done)));
	});

	pin("unavailable twice then answered", async () => {
		await run(
			spec(),
			deps(upstream(httpError(503, "503 no available server"), httpError(502, "502 bad"), done))
		);
	});

	pin("unavailable until the schedule runs out", async () => {
		await run(spec(), deps(upstream(httpError(503, "503 no available server"))));
	});

	pin("a server error is not retried", async () => {
		await run(spec(), deps(upstream({ calls: [search("a")] }, httpError(500, "500 broke"))));
	});

	pin("an error that is not an Error", async () => {
		await run(
			spec(),
			deps(
				upstream(() => {
					throw "plain string";
				})
			)
		);
	});
});

describe("thread and steering", () => {
	const history: NonNullable<NestedAgentSpec["history"]> = [
		{ role: "user", content: "old brief" },
		{ role: "assistant", content: "old answer" },
	];

	pin("history then task", async () => {
		await run(spec({ history, task: "new message" }), deps(upstream(done)));
	});

	pin("history with an empty task ending on the assistant", async () => {
		await run(spec({ history, task: "" }), deps(upstream(done)));
	});

	pin("pulled messages join the thread each round", async () => {
		const queue = [["first"], ["second", "third"], []];
		await run(
			spec({
				pullMessages: async () => {
					h.log("pull-messages");
					return queue.shift() ?? [];
				},
			}),
			deps(upstream({ calls: [search("a")] }, { calls: [search("b")] }, done))
		);
	});

	pin("messages pulled before a forced summary", async () => {
		await run(
			spec({ maxTotalTokens: 10, pullMessages: () => ["more"] }),
			deps(upstream({ calls: [search("a")] }, done))
		);
	});

	pin("onThread throwing does not stop the run", async () => {
		await run(
			spec({
				onThread: (thread) => {
					h.log("thread", thread);
					throw new Error("disk full");
				},
				pullMessages: () => ["more"],
			}),
			deps(upstream({ calls: [search("a")] }, done))
		);
	});

	pin("pullMessages throwing ends the run", async () => {
		await run(
			spec({
				pullMessages: () => {
					throw new Error("queue gone");
				},
			}),
			deps(upstream(done))
		);
	});
});

describe("connectors loaded on the way", () => {
	/** A turn whose `load_tools` adds `late_do`, `parent_tool` (already offered) and a builtin name. */
	function loading(allowed: string[], extra: Partial<NestedAgentSpec> = {}) {
		const connectors = { version: 1 };
		const d = deps(
			upstream(
				{ calls: [{ name: "load_tools" }] },
				{ calls: [{ name: "late_do" }, { name: "srv_get" }] },
				done
			),
			{ connectors }
		);
		d.mcpTools = [tool("srv_write")];
		d.hostBuiltinTools = [
			builtin("web_search"),
			builtin("load_tools", () => {
				d.servers.push({ name: "late", url: "https://late.test/mcp" });
				d.mapping.late_do = { fnName: "late_do", server: "late", tool: "do" };
				d.mcpTools.push(tool("late_do"), tool("srv_write"), tool("web_search"), tool("late_do"));
				connectors.version += 1;
				return { resultText: "loaded" };
			}),
		];
		return run(spec({ allowedTools: new Set(allowed), ...extra }), d);
	}

	pin("load_tools grows the tool list", async () => {
		await loading(["load_tools", "srv_write"]);
	});

	pin("no load_tools no growth", async () => {
		await loading(["web_search"]);
	});

	pin("loaded tools still answer to requireToolServer", async () => {
		await loading(["load_tools"], { requireToolServer: (server) => server.name === "srv" });
	});

	pin("a late connector that requireToolServer accepts is offered", async () => {
		await loading(["load_tools"], {
			requireToolServer: (server) => server.url === "https://late.test/mcp",
		});
	});
});

describe("output", () => {
	pin("results are truncated for the model and not for observers", async () => {
		h.mcp = async (name) => ({
			text: name === "write" ? "E".repeat(300) : `${"a".repeat(150)}😀${"b".repeat(150)}`,
			isError: name === "write",
			content: [],
		});
		await run(
			spec({ truncateOutput: makeTruncator(100, 60, 30) }),
			deps(upstream({ calls: [get("a"), write("b"), { name: "nope".repeat(60) }] }, done))
		);
	});

	pin("a surrogate pair cut in half is removed", async () => {
		// The head ends and the tail starts in the middle of an emoji.
		await run(
			spec({ allowedTools: new Set(["plain"]), truncateOutput: makeTruncator(10, 4, 4) }),
			deps(upstream({ calls: [{ name: "plain" }] }, done), {
				hostBuiltinTools: [builtin("plain", () => ({ resultText: "abc😀defghij😀klm" }))],
			})
		);
	});

	pin("long arguments are cut in progress and logs and secrets redacted", async () => {
		await run(
			spec(),
			deps(upstream({ calls: [search(`password=hunter2 ${"z".repeat(700)}`)] }, done))
		);
	});
});

describe("the browser lease", () => {
	const browser = (extra: Partial<NestedAgentDeps> = {}) =>
		deps(upstream({ calls: [{ name: "browser_click" }] }, done), {
			servers: [{ name: "cerea-playwright", url: "https://pw.test/mcp" }],
			mapping: {
				browser_click: { fnName: "browser_click", server: "cerea-playwright", tool: "click" },
			},
			mcpTools: [tool("browser_click")],
			...extra,
		});
	const s = () => spec({ allowedTools: new Set(["browser_click"]) });

	pin("own scope is released when the run ends", async () => {
		h.leaseBusy = "the browser is busy";
		await run(s(), browser());
	});

	pin("own scope is released when the run throws", async () => {
		await run(
			spec({
				pullMessages: () => {
					throw new Error("queue gone");
				},
			}),
			deps(upstream(done))
		);
	});

	// The managed browser's own gate lets a page read through; the sub-agent guard, which is not
	// told the browser gates itself, then applies the conversation's policy to it.
	pin("a browser read under manual is refused by the sub-agent guard", async () => {
		await run(
			spec({ allowedTools: new Set(["browser_snapshot"]) }),
			deps(upstream({ calls: [{ name: "browser_snapshot" }] }, done), {
				servers: [{ name: "cerea-playwright", url: "https://pw.test/mcp" }],
				mapping: {
					browser_snapshot: {
						fnName: "browser_snapshot",
						server: "cerea-playwright",
						tool: "browser_snapshot",
					},
				},
				mcpTools: [tool("browser_snapshot")],
				toolApproval: manual(),
			})
		);
	});

	pin("a shared scope is used and not released", async () => {
		await run(
			s(),
			browser({
				browserLeases: {
					grants: new Set<string>(),
					ensure: async (url) => {
						h.log("lease", `shared scope ensure ${url}`);
						return "the shared browser is busy";
					},
					releaseAll: async () => h.log("lease", "shared scope released"),
				},
			})
		);
	});
});

// Last, so that every scenario has been declared, and has run, when the folder is read.
it("has one transcript file for each scenario and no other", () => {
	const files = readdirSync(new URL("./subAgentLoop.pins/", import.meta.url));
	expect(files.filter((f) => f.endsWith(".txt")).sort()).toEqual([...pinned].sort());
});
