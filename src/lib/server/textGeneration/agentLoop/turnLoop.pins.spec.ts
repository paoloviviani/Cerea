/**
 * Characterisation pins for the main chat turn loop (ADR 0164, "Pin first, then port").
 *
 * Each scenario scripts the edges (the model, the tools, the clock) and writes a transcript of
 * everything the loop did, in order, to `__pins__/<name>.txt`. The pins record what the loop does,
 * not what it should do: a port must leave every file byte for byte as it is.
 *
 * Only ids made at random are renamed (`<uuid 1>`). The clock is fixed, so durations are zero
 * unless a scenario moves it. The think tag is written `«think»` / `«/think»`.
 *
 * In a transcript, `"="` means "the same as in the previous entry of this kind", and a request's
 * messages are given as how many of the previous request's messages it keeps, then the rest.
 *
 * In a request, a key holding `undefined` is recorded as absent: the two are the same on the wire.
 * `at` is the time on the faked clock since the turn's first request.
 *
 * The default builtins are fixed to `FIXED_BUILTINS`, so a new default builtin does not change
 * every pin. Only the scenarios that pass `realBuiltins` see the real list.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { APIUserAbortError } from "openai";
import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { collections, ready } from "#lib/server/database.ts";
import { rememberTools, resetCatalogCache } from "#lib/server/mcp/catalogCache.ts";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import type { BuiltinTool } from "../builtinTools/types";
import type { ExecuteToolCallsParams, ToolExecutionEvent } from "../mcp/toolInvocation";
import { pictureMessages } from "../mcp/pictureMessages";
import { PLAYWRIGHT_SERVER } from "#lib/server/browser/playwrightHints.ts";

type Exec = (params: ExecuteToolCallsParams) => AsyncGenerator<ToolExecutionEvent, void, undefined>;

const mocks = vi.hoisted(() => ({
	log: [] as Array<{ kind: string; data: unknown }>,
	create: vi.fn(),
	clientFetch: undefined as undefined | ((url: string, init: RequestInit) => Promise<Response>),
	provider: null as string | null,
	exec: undefined as unknown,
	realExec: undefined as unknown,
	getAbortTime: vi.fn(() => undefined as Date | undefined),
	servers: [] as Array<{ name: string; url: string }>,
	listTools: undefined as unknown,
	callMcpTool: vi.fn(),
	config: {} as Record<string, string | undefined>,
	reviewer: undefined as undefined | { allow: boolean },
	extraBuiltins: [] as unknown[],
	realBuiltins: false,
	codeMode: false,
	image: undefined as undefined | { askFirst: boolean },
	// Kept by identity, for what a transcript cannot show.
	scopes: [] as unknown[],
	execParams: [] as unknown[],
	fetchUrls: undefined as unknown,
	listedPictures: undefined as unknown,
	listed: [] as string[],
	requestSignal: undefined as AbortSignal | undefined,
	// Set, the turn's token refresh is this and what it was asked for is kept.
	refresh: undefined as undefined | { asked: unknown[][] },
}));

const record = (kind: string, data: unknown) => {
	// Copied now: the loop changes lists and objects in place afterwards.
	mocks.log.push({
		kind,
		data: JSON.parse(
			JSON.stringify(data ?? null, (_k, v) => {
				// JSON leaves an undefined key out, which is what a request does on the wire.
				if (v === undefined) return kind === "request" ? undefined : "«undefined»";
				return v instanceof Set ? [...v] : v;
			})
		),
	});
};

vi.mock("../utils/freshAuth", async (importOriginal) => {
	const real = await importOriginal<typeof import("../utils/freshAuth")>();
	return {
		...real,
		createRefreshAuth: (...args: Parameters<typeof real.createRefreshAuth>) => {
			if (!mocks.refresh) return real.createRefreshAuth(...args);
			mocks.refresh.asked.push([String(args[0]), args[1]]);
			return async (headers: Record<string, string>) => ({
				...headers,
				Authorization: "Bearer fresh-token",
			});
		},
	};
});

vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	OpenAI: class {
		chat = { completions: { create: mocks.create } };
		constructor(opts: {
			baseURL?: string;
			timeout?: number;
			defaultHeaders?: unknown;
			fetch?: (url: string, init: RequestInit) => Promise<Response>;
		}) {
			mocks.clientFetch = opts.fetch;
			record("client", {
				baseURL: opts.baseURL,
				timeout: opts.timeout,
				defaultHeaders: opts.defaultHeaders,
			});
		}
	},
}));

vi.mock("#lib/server/gatewayFetch.ts", () => ({
	gatewayFetch: async () =>
		new Response("{}", {
			headers: mocks.provider ? { "x-inference-provider": mocks.provider } : {},
		}),
}));

vi.mock("#lib/server/config.ts", () => ({
	config: new Proxy(
		{ getSaved: () => undefined },
		{
			get: (target, key: string) =>
				key in target ? (target as Record<string, unknown>)[key] : mocks.config[key],
		}
	),
}));

vi.mock("../mcp/toolInvocation", async (importOriginal) => {
	const real = await importOriginal<typeof import("../mcp/toolInvocation")>();
	mocks.realExec = real.executeToolCalls;
	return {
		...real,
		executeToolCalls: (params: ExecuteToolCallsParams) => {
			mocks.execParams.push(params);
			record("executeToolCalls", describeExec(params));
			return (mocks.exec as Exec)(params);
		},
	};
});

vi.mock("#lib/server/review/chatTools.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/server/review/chatTools.ts")>();
	return {
		...real,
		getChatToolAutoConfig: async () =>
			mocks.reviewer
				? { mode: "auto", decisionModelId: "m", threshold: 0.9, instructions: "" }
				: real.getChatToolAutoConfig(),
		gateFor: (policy: "always-allow" | "manual", cfg: never) =>
			mocks.reviewer
				? { gatePolicy: "manual" as const, autoReview: true, useReviewer: true }
				: real.gateFor(policy, cfg),
		chatToolReviewer: (input: never) =>
			mocks.reviewer
				? {
						review: async (ask: unknown) => {
							record("reviewer asked", ask);
							return { ...mocks.reviewer, reason: "scripted" };
						},
					}
				: real.chatToolReviewer(input),
	};
});

vi.mock("#lib/server/review/runHistory.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/server/review/runHistory.ts")>();
	return {
		...real,
		recordRound: (...args: Parameters<typeof real.recordRound>) => {
			record("recordRound", { already: args[0].length, calls: args[1], toolMessages: args[2] });
			real.recordRound(...args);
		},
	};
});

vi.mock("#lib/server/browser/playwrightLease.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/server/browser/playwrightLease.ts")>();
	return {
		...real,
		createBrowserLeaseScope: () => {
			const scope = real.createBrowserLeaseScope();
			const wrapped = {
				...scope,
				releaseAll: async () => {
					record("browser leases released", null);
					await scope.releaseAll();
				},
			};
			mocks.scopes.push(wrapped);
			return wrapped;
		},
	};
});

vi.mock("../builtinTools/subAgentApprovals", async (importOriginal) => ({
	...(await importOriginal<typeof import("../builtinTools/subAgentApprovals")>()),
	async *resumeAnsweredSubAgents(input: {
		conversationId: ObjectId;
		messageId: string;
		generationId?: string;
		tools: BuiltinTool[];
		abortSignal?: AbortSignal;
	}) {
		record("resumeAnsweredSubAgents", {
			conversationId: String(input.conversationId),
			messageId: input.messageId,
			generationId: input.generationId,
			tools: input.tools.map((t) => t.name),
			abortSignal: Boolean(input.abortSignal),
		});
		yield { type: MessageUpdateType.Stream, token: "helper output" };
	},
}));

/** The default builtins the pins see. `load_tools` and the skill loaders are added elsewhere. */
const FIXED_BUILTINS = [
	"artifact",
	"update_plan",
	"ask_user_question",
	"execute_code",
	"generate_image",
	"schedule",
];

vi.mock("#lib/server/webFetchCache.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/webFetchCache.ts")>()),
	listedPicturesOf: async () => ({ listed: mocks.listed, notPictures: [] }),
}));

vi.mock("../builtinTools", async (importOriginal) => {
	const real = await importOriginal<typeof import("../builtinTools")>();
	return {
		...real,
		getEnabledBuiltinTools: (params: Parameters<typeof real.getEnabledBuiltinTools>[0]) => {
			mocks.fetchUrls = params.allowedFetchUrls;
			mocks.listedPictures = params.listedPictures;
			return [
				...real
					.getEnabledBuiltinTools(params)
					.filter((t) => mocks.realBuiltins || FIXED_BUILTINS.includes(t.name)),
				...(mocks.extraBuiltins as BuiltinTool[]),
			];
		},
	};
});

vi.mock("#lib/server/codeExecution/codeMode.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/codeExecution/codeMode.ts")>()),
	codeModeAvailable: () => mocks.codeMode,
}));
vi.mock("#lib/server/imageGeneration.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/imageGeneration.ts")>()),
	resolveImageModel: async () => ({ model: mocks.image ? "image/model" : null }),
	imageAskFirst: async () => mocks.image?.askFirst === true,
}));

vi.mock("#lib/server/mcp/registry.ts", () => ({ getMcpServers: () => mocks.servers }));
vi.mock("#lib/server/mcp/tools.ts", () => ({
	sanitizeName: (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
	getOpenAiToolsForMcp: async (servers: { name: string }[]) =>
		(mocks.listTools as (s: { name: string }[]) => unknown)(servers),
}));
vi.mock("#lib/server/mcp/httpClient.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/mcp/httpClient.ts")>()),
	callMcpTool: mocks.callMcpTool,
}));
vi.mock("#lib/server/mcp/clientPool.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/mcp/clientPool.ts")>()),
	getClient: async () => ({}),
}));
vi.mock("#lib/server/mcp/apps/snapshot.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/mcp/apps/snapshot.ts")>()),
	appSnapshotFor: async () => undefined,
}));
vi.mock("#lib/server/files/extractGate.ts", () => ({ docExtractGate: async () => undefined }));
vi.mock("#lib/server/urlSafety.ts", () => ({ isValidUrl: () => true }));
vi.mock("#lib/server/visibleModels.ts", () => ({ visibleModels: async () => [] }));
vi.mock("#lib/server/webSearch/config.ts", () => ({
	resolveWebSearchFor: async () => ({ granted: [], model: null }),
}));
vi.mock("#lib/server/documents/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/documents/client.ts")>()),
	getCapabilities: async () => null,
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#lib/server/abortedGenerations.ts", () => ({
	AbortedGenerations: { getInstance: () => ({ getAbortTime: mocks.getAbortTime }) },
}));

const { runMcpFlow } = await import("../mcp/runMcpFlow");

// --- the transcript -------------------------------------------------------------------------

const names = (tools: unknown) =>
	Array.isArray(tools)
		? (tools as Array<{ name?: string; function?: { name: string } }>).map(
				(t) => t.function?.name ?? t.name
			)
		: undefined;

function describeExec(p: ExecuteToolCallsParams) {
	const approval = p.toolApproval;
	return {
		calls: p.calls,
		roundReasoning: p.roundReasoning,
		roundContent: p.roundContent,
		unknownToolNotes: p.unknownToolNotes,
		toolApproval: approval && {
			policy: approval.policy,
			approvedTools: [...approval.approvedTools],
			unattended: approval.unattended,
			askBeforeImages: approval.askBeforeImages,
			reviewer: Boolean(approval.reviewer),
			webFetchAllowedUrls: [...approval.webFetchAllowedUrls],
		},
		owner: p.owner && {
			userId: p.owner.userId && String(p.owner.userId),
			sessionId: p.owner.sessionId,
		},
		elicitation: p.elicitation && {
			conversationId: String(p.elicitation.conversationId),
			generationId: p.elicitation.generationId,
			messageId: p.elicitation.messageId,
		},
		gatewayToken: p.gatewayToken,
		guard: Boolean(p.guard),
		toolBlocker: Boolean(p.toolBlocker),
		browserLeases: Boolean(p.browserLeases),
		abortSignal: Boolean(p.abortSignal),
		imageProcessor: Boolean(p.imageProcessor),
		imageBudgetBytes: p.imageBudget?.bytes,
		servers: p.servers.map((s) => s.name),
		mapping: Object.keys(p.mapping),
		builtinTools: names(p.builtinTools),
		toolDefinitions: names(p.toolDefinitions),
	};
}

/** The notes about builtins a turn does not offer: a list that grows with every new builtin. */
const isNotOfferedNote = (note: unknown) =>
	typeof note === "string" && note.includes("is not available in this chat right now");

/**
 * `fullPrompt` keeps the system prompt's text and every "not offered" note. Elsewhere both are left
 * out, so a change to a prompt or a new builtin touches a few pins and not all of them.
 */
function render(fullPrompt: boolean): string {
	const previous: Record<string, Record<string, string>> = {};
	let sent: string[] = [];
	const lines = mocks.log.map(({ kind, data }, index) => {
		let shown = data;
		if (kind === "request" || kind === "executeToolCalls") {
			const before = previous[kind] ?? {};
			const now: Record<string, string> = {};
			const out: Record<string, unknown> = {};
			for (const [key, given] of Object.entries(data as Record<string, unknown>)) {
				const value =
					key === "unknownToolNotes" && !fullPrompt && given && typeof given === "object"
						? Object.fromEntries(
								Object.entries(given).filter(([, note]) => !isNotOfferedNote(note))
							)
						: given;
				if (key === "messages") {
					const messages = (value as ChatCompletionMessageParam[]).map((m) =>
						!fullPrompt && m.role === "system" && typeof m.content === "string"
							? {
									...m,
									content: "«system prompt»",
								}
							: m
					);
					const texts = messages.map((m) => JSON.stringify(m));
					let kept = 0;
					while (kept < sent.length && sent[kept] === texts[kept]) kept += 1;
					sent = texts;
					out.messages = { keptFromPrevious: kept, then: messages.slice(kept) };
					continue;
				}
				now[key] = JSON.stringify(value);
				out[key] = before[key] === now[key] && now[key].length > 12 ? "=" : value;
			}
			previous[kind] = now;
			shown = out;
		}
		const compact = JSON.stringify(shown);
		const body = compact.length <= 100 ? compact : JSON.stringify(shown, null, "  ");
		return `[${index + 1}] ${kind} ${body}`;
	});
	const uuids = new Map<string, string>();
	return (
		lines
			.join("\n")
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
				if (!uuids.has(id)) uuids.set(id, `<uuid ${uuids.size + 1}>`);
				return uuids.get(id) ?? id;
			})
			.replaceAll(THINK_OPEN, "«think»")
			.replaceAll(THINK_CLOSE, "«/think»") + "\n"
	);
}

// --- the scripted model ---------------------------------------------------------------------

type Delta = Record<string, unknown>;
type ScriptedCall = { id?: string; name?: string; arguments: string };
type Round = {
	content?: string;
	reasoning?: string;
	toolCalls?: ScriptedCall[];
	/** In order; a function runs when the loop asks for the next chunk. */
	deltas?: Array<Delta | (() => Delta | void | Promise<Delta | void>)>;
	finish?: string | null;
	report?: Record<string, unknown>;
	/** Thrown by the request itself. */
	error?: Error;
	/** Thrown by the stream after its deltas. */
	streamError?: Error;
	/** The stream sends its deltas, then nothing more. */
	hang?: boolean;
	/** The body of a `stream: false` request. */
	response?: unknown;
	onRequest?: () => void;
	/** Runs when the stream has sent everything, before it closes. */
	onEnd?: () => void;
};

const call = (name: string, args = "{}", id?: string): ScriptedCall => ({
	id: id ?? `call_${name}`,
	name,
	arguments: args,
});
const tool = (id: string, args = "{}", name = "do_thing"): Round => ({
	toolCalls: [{ id, name, arguments: args }],
});
const callDelta = (args: string, extra: Delta = {}, id?: string, index = 0): Delta => ({
	tool_calls: [{ index, ...(id ? { id } : {}), function: { arguments: args, ...extra } }],
});
const usage = (prompt: number, completion: number) => ({
	usage: { prompt_tokens: prompt, completion_tokens: completion },
});
const httpError = (status: number, message = `${status} scripted`, extra: object = {}) =>
	Object.assign(new Error(message), { status, ...extra });

const T0 = new Date("2026-12-21T12:00:00.000Z").getTime();
/** The clock at the first model request: every `at` is measured from it. */
let firstRequestAt = 0;
const at = () => Date.now() - firstRequestAt;
let turnSignal: AbortSignal | undefined;
/** Record a request's whole tool definitions, not only their names. */
let fullTools = false;

function streamFor(n: number, round: Round) {
	const deltas: NonNullable<Round["deltas"]> = round.deltas ?? [
		...(round.reasoning ? [{ reasoning: round.reasoning }] : []),
		...(round.content ? [{ content: round.content }] : []),
		...(round.toolCalls ?? []).map((c, index) => ({
			tool_calls: [{ index, id: c.id, function: { name: c.name, arguments: c.arguments } }],
		})),
	];
	const finish =
		round.finish !== undefined ? round.finish : round.toolCalls?.length ? "tool_calls" : "stop";
	return (async function* () {
		let done = false;
		try {
			for (const step of deltas) {
				const delta = typeof step === "function" ? await step() : step;
				if (delta) yield { choices: [{ delta }] };
			}
			if (round.streamError) throw round.streamError;
			if (round.hang) await new Promise(() => {});
			if (finish !== null) yield { choices: [{ delta: {}, finish_reason: finish }] };
			if (round.report) yield { choices: [], ...round.report };
			round.onEnd?.();
			done = true;
		} finally {
			record(`stream ${n} closed`, {
				at: at(),
				how: done ? "read to the end" : "not read to the end",
			});
		}
	})();
}

function script(rounds: Round[]) {
	let next = 0;
	mocks.create.mockImplementation(
		async (
			request: Record<string, unknown>,
			options: { headers?: unknown; signal?: AbortSignal }
		) => {
			const n = ++next;
			const { tools, messages, ...body } = request;
			if (n === 1) firstRequestAt = Date.now();
			mocks.requestSignal = options?.signal;
			record("request", {
				n,
				at: at(),
				body,
				tools: tools === undefined ? "«absent»" : fullTools ? tools : names(tools),
				messages,
				headers: options?.headers,
				signal: !options?.signal
					? "none"
					: options.signal === turnSignal
						? "the turn's"
						: "the request's own",
				abortedAlready: Boolean(options?.signal?.aborted),
			});
			options?.signal?.addEventListener("abort", () =>
				record(`request ${n} signal aborted`, { at: at() })
			);
			const round = rounds[n - 1];
			if (!round) throw new Error(`request ${n} is not scripted`);
			round.onRequest?.();
			if (mocks.provider) {
				await mocks.clientFetch?.("https://router.test/v1/chat/completions", {
					method: "POST",
					body: JSON.stringify({ model: body.model }),
				});
			}
			if (round.error) throw round.error;
			if (request.stream === false) return round.response;
			return streamFor(n, round);
		}
	);
}

// --- the scripted tools ---------------------------------------------------------------------

type ToolScript = {
	output?: string | ((id: string) => string);
	/** Messages put after the round's tool messages. */
	after?: (id: string) => ChatCompletionMessageParam[];
	awaitingInput?: boolean;
	/** Runs after the call updates, before the round completes. */
	during?: (params: ExecuteToolCallsParams) => void | Promise<void>;
	/** Two more updates are sent after `during`: the loop must not ask for the second once stopped. */
	progressAfter?: boolean;
	/** Runs when the loop asks for more after the round completed. */
	afterComplete?: () => void;
};

function fakeExec(s: ToolScript = {}): Exec {
	return async function* (params) {
		for (const c of params.calls) {
			yield {
				type: "update",
				update: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Call,
					uuid: c.id,
					call: { name: c.name, parameters: {} },
				},
			};
		}
		await s.during?.(params);
		for (const token of s.progressAfter ? ["later update 1", "later update 2"] : []) {
			yield { type: "update", update: { type: MessageUpdateType.Stream, token } };
		}
		const output = (id: string) =>
			typeof s.output === "function" ? s.output(id) : (s.output ?? `output of ${id}`);
		yield {
			type: "complete",
			summary: {
				toolMessages: [
					...params.calls.map((c) => ({
						role: "tool" as const,
						tool_call_id: c.id,
						content: output(c.id),
					})),
					...params.calls.flatMap((c) => s.after?.(c.id) ?? []),
				],
				toolRuns: params.calls.map((c) => ({ name: c.name, parameters: {}, output: output(c.id) })),
				...(s.awaitingInput ? { awaitingInput: true } : {}),
			},
		};
		s.afterComplete?.();
	};
}

/** The real `executeToolCalls`, over the faked MCP client. */
const realTools = () => {
	mocks.exec = mocks.realExec;
};

// --- a turn ---------------------------------------------------------------------------------

const CONV = "c0c0c0c0c0c0c0c0c0c0c0c0";
const USER = "d1d1d1d1d1d1d1d1d1d1d1d1";
const MESSAGE = "m-1";

const MODEL = {
	id: "test/model",
	name: "test/model",
	displayName: "Test model",
	supportsTools: true,
	supportsArtifacts: false,
	parameters: {},
};

type Args = Record<string, unknown> & {
	abortSignal?: AbortSignal;
	locals?: Record<string, unknown>;
	conv?: Record<string, unknown>;
	model?: Record<string, unknown>;
};

type Opts = {
	timers?: boolean;
	fullPrompt?: boolean;
	fullTools?: boolean;
	realBuiltins?: boolean;
};

async function turn(over: Args = {}, opts: Opts = {}) {
	fullTools = opts.fullTools ?? false;
	mocks.realBuiltins = opts.realBuiltins ?? false;
	const args = {
		messages: [{ from: "user", content: "Do the job.", createdAt: new Date(T0) }],
		generationId: "g-1",
		messageId: MESSAGE,
		...over,
		model: { ...MODEL, ...over.model },
		conv: { _id: new ObjectId(CONV), ...over.conv },
		locals: { timezone: "UTC", ...over.locals },
	};
	turnSignal = args.abortSignal;
	turnSignal?.addEventListener("abort", () => record("turn signal aborted", { at: at() }));
	if (opts.timers) {
		vi.useFakeTimers({
			toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
		});
		vi.setSystemTime(T0);
	}
	let result: unknown;
	let error: unknown;
	let settled = false;
	const running = (async () => {
		const generator = runMcpFlow(args as unknown as Parameters<typeof runMcpFlow>[0]);
		try {
			let step = await generator.next();
			while (!step.done) {
				record("update", step.value);
				step = await generator.next();
			}
			result = step.value;
			record("returned", result);
		} catch (err) {
			error = err;
			const e = err as Error & { status?: number };
			record("threw", { name: e.name, message: e.message, status: e.status });
		} finally {
			settled = true;
		}
	})();
	if (opts.timers) {
		// The clock moves only to the next timer, and only once the loop has stopped by itself,
		// so the times in a transcript are the loop's own.
		while (mocks.create.mock.calls.length === 0 && !settled) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		while (!settled) {
			for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
			if (!settled) await vi.advanceTimersToNextTimerAsync();
		}
	}
	await running;
	return { result, error, transcript: () => render(opts.fullPrompt ?? false) };
}

/** The scenarios that wrote a transcript in this run. */
const pinned = new Set<string>();

async function snapshot(name: string, transcript: string) {
	pinned.add(`${name}.txt`);
	await expect(transcript).toMatchFileSnapshot(`./__pins__/${name}.txt`);
}

async function pin(name: string, over: Args = {}, opts: Opts = {}) {
	const out = await turn(over, opts);
	await snapshot(name, out.transcript());
	return out;
}

const updates = <T extends MessageUpdate["type"]>(type: T) =>
	mocks.log
		.filter((e) => e.kind === "update")
		.map((e) => e.data as Extract<MessageUpdate, { type: T }>)
		.filter((u) => u.type === type);

const entries = (kind: string) => mocks.log.filter((e) => e.kind === kind).map((e) => e.data);

// --- fixtures -------------------------------------------------------------------------------

const HF = { name: "hf", url: "https://example.test/mcp" };
const OSM = { name: "osm", url: "https://osm.test/mcp" };
const SCHEMA = {
	type: "object",
	properties: { q: { type: "string" } },
	additionalProperties: false,
};

/** hf lists `do_thing` and `other_thing`; every other server lists `<name>_find`. */
function listTools(servers: { name: string }[]) {
	const tools: Array<{
		type: "function";
		function: { name: string; description: string; parameters: object };
	}> = [];
	const mapping: Record<string, unknown> = {};
	for (const s of servers) {
		for (const name of s.name === "hf" ? ["do_thing", "other_thing"] : [`${s.name}_find`]) {
			const description = `${name} on ${s.name}.`;
			tools.push({ type: "function", function: { name, description, parameters: SCHEMA } });
			mapping[name] = { fnName: name, server: s.name, tool: name, inputSchema: SCHEMA };
		}
	}
	return { tools, mapping, unavailable: [] };
}

async function alwaysLoaded(...keys: string[]) {
	for (const key of keys) {
		await collections.connectorModes.insertOne({
			_id: new ObjectId(),
			key,
			mode: "on",
			alwaysLoaded: true,
			createdAt: new Date(T0),
			updatedAt: new Date(T0),
		});
	}
}

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
	mocks.log = [];
	mocks.create.mockReset();
	mocks.callMcpTool.mockReset();
	mocks.callMcpTool.mockImplementation(
		async (server: { url: string }, name: string, args: unknown) => {
			record("MCP call", { server: server.url, tool: name, args });
			return { text: `${name} ran`, isError: false };
		}
	);
	mocks.getAbortTime.mockReset();
	mocks.getAbortTime.mockReturnValue(undefined);
	mocks.config = {
		OPENAI_BASE_URL: "https://router.test/v1",
		OPENAI_API_KEY: "sk-test",
		MCP_FORWARD_HF_USER_TOKEN: "false",
		USE_USER_TOKEN: "false",
		CHAT_CODE_TOOL_ENABLED: "true",
		CHAT_DELEGATION: "false",
	};
	mocks.servers = [HF];
	mocks.listTools = listTools;
	mocks.reviewer = undefined;
	mocks.extraBuiltins = [];
	mocks.codeMode = false;
	mocks.image = undefined;
	mocks.scopes = [];
	mocks.execParams = [];
	mocks.fetchUrls = undefined;
	mocks.listedPictures = undefined;
	mocks.listed = [];
	firstRequestAt = T0;
	mocks.provider = null;
	mocks.exec = fakeExec();
	await Promise.all([
		collections.connectorModes.deleteMany({}),
		collections.conversations.deleteMany({}),
		collections.mcpElicitations.deleteMany({}),
	]);
	await alwaysLoaded("base:hf");
});

afterEach(() => {
	vi.useRealTimers();
	resetCatalogCache();
});

// --- scenarios ------------------------------------------------------------------------------

describe("turn loop pins: rounds", () => {
	it("plain answer", async () => {
		script([{ content: "The answer.", report: usage(100, 5) }]);
		const { result } = await pin(
			"plain-answer",
			{},
			{ fullPrompt: true, fullTools: true, realBuiltins: true }
		);
		expect(result).toBe("completed");
	});

	it("request shaping: parameters, prompts, plan, identity, billing, provider header", async () => {
		mocks.config.USE_USER_TOKEN = "true";
		mocks.provider = "prov-a";
		script([tool("c1"), { content: "ok" }]);
		await pin(
			"request-shaping",
			{
				model: {
					parameters: {
						temperature: 0.2,
						top_p: 0.9,
						repetition_penalty: 1.1,
						presence_penalty: 0.1,
						stop: "END",
						max_new_tokens: 1000,
					},
				},
				reasoningEffort: "high",
				adminInstructions: "ADMIN RULES",
				preprompt: "ADMIN RULES\n\nBe brief.",
				turnContext: "RETRIEVED PASSAGE",
				conv: {
					plan: {
						goal: "Finish the job",
						steps: [{ step: "first step", status: "pending" }],
						version: 1,
						updatedAt: new Date(T0),
					},
				},
				locals: {
					token: "user-token",
					sessionId: "s-1",
					billingOrganization: "org-1",
					showRedactionValues: true,
				},
			},
			{ fullPrompt: true, realBuiltins: true }
		);
	});

	it("a host that rejects the system role gets it as a user message", async () => {
		mocks.config.OPENAI_BASE_URL = "https://x.hf.space/v1";
		script([{ content: "ok" }]);
		await pin("system-role-as-user");
		expect(JSON.stringify(entries("request"))).toContain('"role":"user"');
		expect(JSON.stringify(entries("request"))).not.toContain('"role":"system"');
	});

	it("a history that ends on an assistant message", async () => {
		script([{ content: "carrying on" }]);
		await pin("history-ends-on-assistant", {
			messages: [
				{ from: "user", content: "hello" },
				{ from: "assistant", content: "half of an ans" },
			],
		});
	});

	it("tools off for the model", async () => {
		script([]);
		const { result } = await pin("tools-off", { forceTools: false });
		expect(result).toBe("not_applicable");
	});

	it("one tool round", async () => {
		script([tool("c1", '{"q":"a"}'), { content: "done" }]);
		await pin("one-tool-round", { locals: { user: { _id: new ObjectId(USER) } } });
	});

	it("several rounds, with preambles", async () => {
		script([
			{ content: "First I look.", ...tool("c1"), report: usage(100, 10) },
			{ content: "Now I check.", ...tool("c2"), report: usage(150, 10) },
			tool("c3"),
			{ content: "done", report: usage(200, 20) },
		]);
		await pin("several-rounds");
	});

	it("parallel calls in one round", async () => {
		script([
			{ toolCalls: [call("do_thing", '{"q":"1"}', "c1"), call("other_thing", "{}", "c2")] },
			{ content: "done" },
		]);
		await pin("parallel-calls");
	});

	const thinking: Round[] = [
		{ reasoning: "  I should look.  ", content: "Looking.", ...tool("c1") },
		{
			deltas: [
				{ reasoning: " \n" },
				{ reasoning_content: "Then check." },
				callDelta("{}", { name: "do_thing" }, "c2"),
				{ reasoning_text: " more" },
				{ content: "Checking." },
			],
			finish: "tool_calls",
		},
		// Opens a block only after the tool call muted the stream.
		{
			deltas: [
				{ content: "Early." },
				callDelta("{}", { name: "do_thing" }, "c3"),
				{ reasoning: "Hidden." },
			],
			finish: "tool_calls",
		},
		// Opens a block that the tool call leaves open.
		{
			deltas: [{ reasoning: "Open." }, callDelta("{}", { name: "do_thing" }, "c4")],
			finish: "tool_calls",
		},
		{ reasoning: "Sum up.", content: [{ text: "Done " }, { text: "now." }] as unknown as string },
	];

	it("reasoning, content and tool calls, reasoning echoed back", async () => {
		script(thinking);
		await pin("reasoning-echo");
		expect(JSON.stringify(entries("request"))).toContain("reasoning_content");
	});

	it("reasoning not echoed back to a model that rejects it", async () => {
		script(thinking);
		await pin("reasoning-no-echo", { model: { preservesReasoning: false } });
		expect(JSON.stringify(entries("request"))).not.toContain('"reasoning_content"');
	});

	it("an unparseable argument string does not stay in the request", async () => {
		script([tool("c1", "{"), { content: "done" }]);
		await pin("unparseable-arguments");
	});

	it("a missing call id is recovered by a non-stream request", async () => {
		script([
			{ toolCalls: [{ name: "do_thing", arguments: '{"q":"a"}' }] },
			{
				response: {
					choices: [
						{
							message: {
								tool_calls: [
									{
										id: "r1",
										type: "function",
										function: { name: "do_thing", arguments: '{"q":"b"}' },
									},
									{ id: "r2", type: "custom", custom: {} },
									{ id: "r3", function: {} },
								],
							},
						},
					],
					...usage(70, 7),
				},
			},
			{ content: "done" },
		]);
		await pin("missing-call-id");
	});

	it("a call with an id and no name is left out", async () => {
		script([
			{ toolCalls: [call("do_thing", "{}", "c1"), { id: "c2", arguments: "{}" }] },
			{ content: "done" },
		]);
		await pin("call-without-name");
	});

	it("the id recovery request: signal, the user's token, retry, ends on a user turn", async () => {
		mocks.config.USE_USER_TOKEN = "true";
		const controller = new AbortController();
		script([
			{ toolCalls: [{ name: "do_thing", arguments: "{}" }] },
			{ error: httpError(429) },
			{ response: recovered("do_thing") },
			{ content: "done" },
		]);
		await pin(
			"missing-call-id-request",
			{
				abortController: controller,
				abortSignal: controller.signal,
				locals: { token: "user-token" },
				messages: [
					{ from: "user", content: "hello" },
					{ from: "assistant", content: "half of an ans" },
				],
			},
			{ timers: true }
		);
		const recovery = entries("request")[2] as { signal: string; headers: object };
		expect(recovery.signal).toBe("the turn's");
		expect(recovery.headers).toHaveProperty("Authorization", "Bearer user-token");
	});

	it("a tool parks the turn", async () => {
		mocks.exec = fakeExec({ awaitingInput: true });
		script([tool("c1")]);
		const { result } = await pin("parked-by-tool");
		expect(result).toBe("awaiting_input");
	});
});

/** A non-stream answer holding the call the stream sent without an id. */
const recovered = (name: string) => ({
	choices: [
		{
			message: {
				tool_calls: [{ id: "r1", type: "function", function: { name, arguments: "{}" } }],
			},
		},
	],
});

describe("turn loop pins: what the tools are given", () => {
	const params = () => mocks.execParams[0] as ExecuteToolCallsParams;

	it("the pictures an earlier turn's pages listed, which web_fetch then gets without asking", async () => {
		script([tool("c1"), { content: "done" }]);
		mocks.listed = ["https://cdn.example.net/a.jpg"];
		await turn({ messages: [{ from: "user", content: "now make it a Word file" }] });
		expect([...(params().toolApproval?.webFetchListedPictures ?? [])]).toEqual(mocks.listed);
		expect(params().toolApproval?.webFetchListedPictures).toBe(mocks.listedPictures);
	});

	it("file references, the turn's browser leases and the live set of fetchable URLs", async () => {
		script([tool("c1"), { content: "done" }]);
		await turn({
			messages: [
				{
					from: "user",
					content: "Look at https://a.example.net/x",
					files: [{ type: "base64", name: "a.png", mime: "image/png", value: "aGVsbG8=" }],
				},
			],
		});
		expect(params().resolveFileRef?.("image_1")?.name).toBe("a.png");
		expect(mocks.scopes).toHaveLength(1);
		expect(params().browserLeases).toBe(mocks.scopes[0]);
		expect(params().toolApproval?.webFetchAllowedUrls).toBe(mocks.fetchUrls);
		expect([...(mocks.fetchUrls as Set<string>)]).toEqual(["https://a.example.net/x"]);
		expect(params().toolDefinitions).toBeUndefined();
		expect(params().toolApproval?.askBeforeImages).toBeUndefined();
	});

	it("code mode: the tools the model was sent", async () => {
		mocks.codeMode = true;
		script([tool("c1"), { content: "done" }]);
		await turn();
		expect(names(params().toolDefinitions)).toEqual(
			(entries("request")[0] as { tools: string[] }).tools
		);
	});

	it("image generation with ask first: ask before images", async () => {
		mocks.image = { askFirst: true };
		script([tool("c1"), { content: "done" }]);
		await turn({ locals: { token: "user-token" } });
		expect(params().toolApproval?.askBeforeImages).toBe(true);
	});
});

describe("turn loop pins: repairs", () => {
	const cut: Round = { ...tool("c1", '{"q":"ab'), finish: "length" };

	it("truncated tool call, one retry then success", async () => {
		script([cut, tool("c2", '{"q":"ab"}'), { content: "done" }]);
		await pin("truncated-call-retry");
	});

	it("truncated tool call after text, retries exhausted with text", async () => {
		const spoken: Round = { reasoning: "Plan.", content: "Writing it.", ...cut };
		script([spoken, spoken, spoken]);
		await pin("truncated-call-exhausted-text");
	});

	it("truncated tool call, retries exhausted with nothing to show", async () => {
		script([cut, cut, cut]);
		await pin("truncated-call-exhausted-empty");
	});

	it("truncated tool call exhausted after tool rounds does not ask for a no-tools answer", async () => {
		script([tool("c0"), cut, cut, cut]);
		await pin("truncated-call-exhausted-after-tools");
	});

	it("truncated repeatedly, with a leaked execute_code block that is not recovered", async () => {
		const both: Round = {
			content: "<execute_code>\nprint(1)\n</execute_code>",
			...cut,
		};
		script([both, both, both, { content: "plain" }]);
		await pin("truncated-call-with-leaked-code");
	});

	it("a complete call runs although the round hit the output limit", async () => {
		script([{ ...tool("c1", '{"q":"a"}'), finish: "length" }, { content: "done" }]);
		await pin("length-with-complete-call");
	});

	it("cut answer, one retry then success", async () => {
		script([{ content: "The first ha", finish: "length" }, { content: "Short answer." }]);
		await pin("cut-answer-retry");
	});

	it("cut twice, finalised as interrupted", async () => {
		script([
			{ reasoning: "Long thought", finish: "length" },
			{ content: "Still cut", finish: "length" },
		]);
		await pin("cut-answer-twice");
		expect(updates(MessageUpdateType.FinalAnswer)[0].interrupted).toBe(true);
	});

	it("think-only answer, then an answer", async () => {
		script([{ reasoning: "Only thinking." }, { content: "Visible." }]);
		await pin("think-only-retry");
	});

	it("think-only twice", async () => {
		script([{ reasoning: "Only thinking." }, { reasoning: "Again." }]);
		await pin("think-only-twice");
	});

	it("an answer that is nothing at all", async () => {
		script([{}]);
		await pin("empty-answer");
	});

	const leak = (text: string): Round => ({ content: text });

	it("leaked markup with a tool name", async () => {
		script([{ reasoning: "r", content: 'Here: <do_thing q="x"/>' }, { content: "Done properly." }]);
		await pin("leak-named");
	});

	it("leaked markup without a name", async () => {
		script([leak("args</arg_key><arg_value>{}</arg_value></tool_call>"), leak("Fine.")]);
		await pin("leak-unnamed");
	});

	it("leaks twice", async () => {
		script([leak("<do_thing>x</do_thing>"), leak("<do_thing >again")]);
		await pin("leak-twice");
	});

	it("markup that is not a leak", async () => {
		script([leak("A </function> tag, a <do_thing_output> and a <unknown_tool> are only text.")]);
		await pin("leak-not");
	});

	const code = '<execute_code lang="python">\nprint(1)\n</execute_code>';

	it("leaked execute_code recovered, once per run", async () => {
		script([{ reasoning: "r", content: `Running.\n${code}` }, leak(code), leak("All done.")]);
		await pin("leaked-execute-code");
		expect(entries("executeToolCalls")).toHaveLength(1);
	});

	it("leaked execute_code with the tool not offered", async () => {
		mocks.config.CHAT_CODE_TOOL_ENABLED = "false";
		script([leak(code)]);
		await pin("leaked-execute-code-not-offered");
	});

	it("each repair counts on its own in one turn", async () => {
		script([
			cut,
			{ content: "half", finish: "length" },
			leak("<do_thing>x</do_thing>"),
			{ content: "done" },
		]);
		await pin("repairs-combined");
	});
});

describe("turn loop pins: the answer without tools", () => {
	const empty: Round = { reasoning: "I never say it." };
	const first: Round = { content: "Looking.", ...tool("c1") };

	it("empty final round after tools", async () => {
		script([first, empty, { reasoning: "Now.", content: "The answer.", report: usage(10, 2) }]);
		const { result } = await pin("no-tools-answer");
		expect(result).toBe("completed");
	});

	it("the no-tools call is empty, the last round was only reasoning", async () => {
		script([tool("c1"), empty, {}]);
		await pin("no-tools-empty");
	});

	it("the no-tools call only thinks", async () => {
		script([tool("c1"), {}, { reasoning: "Still nothing." }]);
		await pin("no-tools-think-only");
	});

	it("the no-tools call carries the user's token", async () => {
		mocks.config.USE_USER_TOKEN = "true";
		script([first, empty, { content: "The answer." }]);
		await pin("no-tools-user-token", { locals: { token: "user-token" } });
		expect((entries("request")[2] as { headers: object }).headers).toHaveProperty(
			"Authorization",
			"Bearer user-token"
		);
	});

	it("Stop during the no-tools backoff", async () => {
		const controller = new AbortController();
		script([
			first,
			empty,
			{ error: httpError(429), onRequest: () => setTimeout(() => controller.abort(), 100) },
		]);
		const { result } = await pin(
			"no-tools-abort-during-backoff",
			{ abortController: controller, abortSignal: controller.signal },
			{ timers: true }
		);
		expect(result).toBe("aborted");
		expect(entries("request")).toHaveLength(3);
	});

	it("chunks that carry only a cost or only a redaction are counted", async () => {
		const redaction = {
			pystino_redaction: { applied: true, entities: [{ type: "PERSON", count: 1 }] },
		};
		script([
			{ ...tool("c1"), report: { pystino_cost: "0.001" } },
			{ report: redaction },
			{ content: "The answer.", report: { pystino_cost: "0.002" } },
		]);
		await pin("report-cost-and-redaction");
		expect(updates(MessageUpdateType.TurnStats).at(-1)?.stats.cost).toBe("0.003");
		expect(updates(MessageUpdateType.TurnStats).at(-1)?.stats.redaction).toBeDefined();
	});

	it("a redaction-only chunk on the no-tools answer is counted", async () => {
		const report = {
			pystino_redaction: { applied: true, entities: [{ type: "PERSON", count: 1 }] },
		};
		script([first, empty, { content: "The answer.", report }]);
		await turn();
		expect(updates(MessageUpdateType.TurnStats).at(-1)?.stats.redaction).toBeDefined();
	});

	it("the no-tools call fails", async () => {
		script([first, empty, { error: httpError(500) }]);
		await pin("no-tools-failed");
	});

	it("the no-tools call is throttled and retried", async () => {
		script([first, empty, { error: httpError(429) }, { content: "After waiting." }]);
		await pin("no-tools-429", {}, { timers: true });
	});

	it("the no-tools call dies mid-stream", async () => {
		script([first, empty, { reasoning: "Half ", streamError: new Error("socket hang up") }]);
		await pin("no-tools-cut-reasoning");
	});

	it("the no-tools call dies after part of the answer", async () => {
		script([first, empty, { content: "Half an ans", streamError: new Error("socket hang up") }]);
		await pin("no-tools-cut-content");
	});

	it("the no-tools call goes silent", async () => {
		script([first, empty, { content: "Half", hang: true }]);
		const { error } = await pin("no-tools-idle", {}, { timers: true });
		expect((error as Error).name).toBe("StreamIdleError");
	});
});

const MAX_TOKENS = 2_500_000;

describe("turn loop pins: limits", () => {
	const lastStats = () => updates(MessageUpdateType.TurnStats).at(-1)?.stats;
	const rounds = (n: number): Round[] => Array.from({ length: n }, (_, i) => tool(`c${i + 1}`));

	it("rounds", async () => {
		script([...rounds(80), { content: "Stopped at the limit." }]);
		const { result } = await pin("limit-rounds");
		expect(result).toBe("completed");
		expect(lastStats()?.stoppedAt).toBe("rounds");
	});

	const later = (ms: number) => () => vi.setSystemTime(T0 + ms);

	it("time", async () => {
		script([
			{ ...tool("c1"), onRequest: later(20 * 60_000 - 1) },
			{ ...tool("c2"), onRequest: later(20 * 60_000) },
			{ content: "Stopped on time." },
		]);
		await pin("limit-time");
		expect(lastStats()?.stoppedAt).toBe("time");
	});

	it("tokens", async () => {
		script([
			{ ...tool("c1"), report: usage(2_000_000, 499_999) },
			// Sent again, four tokens count as one: exactly the budget.
			{ ...tool("c2"), report: usage(4, 0) },
			{ content: "Stopped on tokens." },
		]);
		await pin("limit-tokens");
		expect(lastStats()?.stoppedAt).toBe("tokens");
	});

	const atTimeLimit = later(20 * 60_000);
	const overTokens = usage(MAX_TOKENS, 0);

	it("time and tokens at once: time", async () => {
		script([{ ...tool("c1"), onRequest: atTimeLimit, report: overTokens }, { content: "done" }]);
		await turn();
		expect(lastStats()?.stoppedAt).toBe("time");
	});

	it("rounds, time and tokens at once: rounds", async () => {
		const all = rounds(80);
		all[79] = { ...all[79], onRequest: atTimeLimit, report: overTokens };
		script([...all, { content: "done" }]);
		await turn();
		expect(lastStats()?.stoppedAt).toBe("rounds");
	});

	it("rounds without tools count towards the round limit", async () => {
		const cut: Round = { ...tool("c0", '{"q":"ab'), finish: "length" };
		script([cut, cut, ...rounds(78), { content: "done" }]);
		await turn();
		expect(entries("request")).toHaveLength(81);
		expect(entries("executeToolCalls")).toHaveLength(78);
		expect(lastStats()?.stoppedAt).toBe("rounds");
	});

	it("text written after a tool call is streamed when it becomes the fallback", async () => {
		script([
			{
				deltas: [callDelta("{}", { name: "do_thing" }, "c1"), { content: "Written late." }],
				finish: "tool_calls",
				report: overTokens,
			},
			{},
		]);
		await pin("limit-text-after-tool-delta");
		expect(updates(MessageUpdateType.Stream).map((u) => u.token)).toContain("Written late.");
	});

	it("limit reached and the no-tools call empty: exhausted", async () => {
		script([{ content: "Preamble.", ...tool("c1"), report: usage(2_500_000, 0) }, {}]);
		const { result } = await pin("limit-exhausted");
		expect(result).toBe("exhausted");
	});
});

describe("turn loop pins: gateway errors", () => {
	const boom = () => httpError(500);

	it("before any output: not applicable", async () => {
		script([{ error: boom() }]);
		const { result } = await pin("error-before-output");
		expect(result).toBe("not_applicable");
	});

	it("a stream that fails before any output", async () => {
		script([{ streamError: new Error("socket hang up") }]);
		await pin("error-stream-before-output");
	});

	it("after streamed output: thrown", async () => {
		script([{ content: "Partial", streamError: new Error("socket hang up") }]);
		const { error } = await pin("error-after-output");
		expect(error).toBeDefined();
	});

	it("after a tool update: thrown", async () => {
		script([tool("c1"), { error: boom() }]);
		await pin("error-after-tools");
	});

	it("429 with backoff, then success", async () => {
		script([{ error: httpError(429) }, { error: httpError(503) }, { content: "ok" }]);
		await pin("retry-429", {}, { timers: true });
	});

	it("retries exhausted", async () => {
		const down = { error: httpError(503) };
		script([down, down, down, down]);
		await pin("retry-exhausted", {}, { timers: true });
	});

	it("a stream that fails after only a tool draft was sent: falls back", async () => {
		script([
			{
				deltas: [callDelta("", { name: "do_thing" }, "c1")],
				streamError: new Error("socket hang up"),
			},
		]);
		const { result } = await pin("error-after-tool-draft");
		expect(result).toBe("not_applicable");
		expect(updates(MessageUpdateType.ToolDraft)).toHaveLength(1);
	});

	const abortErrors = {
		sdk: () => new APIUserAbortError(),
		dom: () => new DOMException("This operation was aborted", "AbortError"),
	};

	describe.each(["sdk", "dom"] as const)("a Stop that the %s stream throws on", (kind) => {
		it.each([
			["before output", []],
			["after output", [{ content: "one" }]],
		])("%s", async (when, before) => {
			const controller = new AbortController();
			script([
				{
					deltas: [
						...before,
						() => {
							record("Stop pressed", "signal");
							controller.abort();
							// Only a request that follows the turn's signal is cut.
							if (mocks.requestSignal?.aborted) throw abortErrors[kind]();
						},
					],
				},
			]);
			const { result } = await pin(`stop-thrown-${kind}-${when.replace(" ", "-")}`, {
				abortController: controller,
				abortSignal: controller.signal,
			});
			expect(result).toBe("aborted");
		});
	});

	it.each(["AbortError", "APIUserAbortError"])(
		"an error named %s with no Stop is taken as a Stop",
		async (name) => {
			const error = Object.assign(new Error("cut"), { name });
			script([{ content: "Partial", streamError: error }]);
			const { result } = await pin(`abort-named-${name}`);
			expect(result).toBe("aborted");
		}
	);

	const redaction = {
		error: {
			pystino_redaction: {
				applied: true,
				blocked: true,
				entities: [{ type: "PERSON", count: 1 }],
			},
		},
	};

	it("403 with redaction, before output", async () => {
		script([{ error: httpError(403, "403 refused", redaction) }]);
		await pin("refused-403");
	});

	it("403 with redaction, after tools", async () => {
		script([tool("c1"), { error: httpError(403, "403 refused", redaction) }]);
		await pin("refused-403-after-tools");
	});

	it("a silent stream", async () => {
		script([{ hang: true }]);
		const { error } = await pin("stream-idle", {}, { timers: true });
		expect((error as Error).name).toBe("StreamIdleError");
	});

	it("a request reported as aborted by the SDK", async () => {
		script([{ error: new Error("Request was aborted.") }]);
		const { result } = await pin("sdk-abort");
		expect(result).toBe("aborted");
	});
});

describe.each(["signal", "record"] as const)("turn loop pins: Stop by the abort %s", (mode) => {
	let controller: AbortController;
	const stop = () => {
		record("Stop pressed", mode);
		if (mode === "signal") controller.abort();
		else mocks.getAbortTime.mockReturnValue(new Date(T0 + 1000));
	};
	const args = (): Args => {
		controller = new AbortController();
		return {
			abortController: controller,
			abortSignal: controller.signal,
			promptedAt: new Date(T0 - 1000),
		};
	};
	const run = async (name: string) => {
		const { result } = await pin(`abort-${mode}-${name}`, args());
		expect(result).toBe("aborted");
	};

	it("before the first round", async () => {
		script([]);
		const over = args();
		stop();
		const { result } = await pin(`abort-${mode}-before-first-round`, over);
		expect(result).toBe("aborted");
	});

	it("mid-stream", async () => {
		script([
			{
				deltas: [
					{ content: "one" },
					() => {
						stop();
						return { content: "two" };
					},
					{ content: "three" },
				],
			},
		]);
		await run("mid-stream");
	});

	it("after the stream", async () => {
		script([{ ...tool("c1"), onEnd: stop }]);
		await run("after-stream");
	});

	it("mid-tool", async () => {
		mocks.exec = fakeExec({ during: stop, progressAfter: true });
		script([tool("c1")]);
		await run("mid-tool");
	});

	it("after the tools", async () => {
		mocks.exec = fakeExec({ afterComplete: stop });
		script([tool("c1")]);
		await run("after-tools");
	});

	it("during the no-tools answer", async () => {
		script([
			tool("c1"),
			{},
			{
				deltas: [
					{ content: "one" },
					() => {
						stop();
						return { content: "two" };
					},
					{ content: "three" },
				],
			},
		]);
		await run("during-no-tools");
	});

	it("after the no-tools answer", async () => {
		script([tool("c1"), {}, { content: "whole", onEnd: stop }]);
		await run("after-no-tools");
	});

	it("when the request fails", async () => {
		script([{ error: httpError(500), onRequest: stop }]);
		const { result } = await pin(`abort-${mode}-request-fails`, args());
		expect(result).toBe(mode === "signal" ? "aborted" : "not_applicable");
	});
});

describe("turn loop pins: an old Stop", () => {
	it("an abort record older than the prompt does not stop the turn", async () => {
		mocks.getAbortTime.mockReturnValue(new Date(T0 - 2000));
		script([tool("c1"), { content: "done" }]);
		const { result } = await pin("abort-record-older-than-prompt", {
			promptedAt: new Date(T0 - 1000),
		});
		expect(result).toBe("completed");
	});
});

describe("turn loop pins: Stop while waiting", () => {
	it("during a backoff", async () => {
		const controller = new AbortController();
		script([{ error: httpError(429), onRequest: () => setTimeout(() => controller.abort(), 100) }]);
		const { result } = await pin(
			"abort-during-backoff",
			{ abortController: controller, abortSignal: controller.signal },
			{ timers: true }
		);
		expect(result).toBe("aborted");
	});
});

describe("turn loop pins: pictures", () => {
	const PNG = "aGVsbG8=";
	const withPicture = (id: string) =>
		pictureMessages([
			{
				id,
				name: "look_doc",
				subject: `page of ${id}`,
				images: [{ mime: "image/png", base64: PNG, label: id }],
			},
		]);

	it("only the latest pictures stay in the request", async () => {
		mocks.exec = fakeExec({ after: withPicture });
		script([tool("c1"), tool("c2"), { content: "done" }]);
		await pin("pictures-latest-only");
	});

	it.each([400, 413, 422])("rejected with %i, retried without", async (status) => {
		mocks.exec = fakeExec({ after: withPicture });
		script([tool("c1"), { error: httpError(status) }, tool("c2"), { content: "done" }]);
		// The tool of the second round returns pictures again: pinned as sent.
		await pin(`pictures-rejected-${status}`);
	});

	it("rejected on the no-tools answer", async () => {
		mocks.exec = fakeExec({ after: withPicture });
		script([tool("c1"), {}, { error: httpError(400) }, { content: "From the text." }]);
		await pin("pictures-rejected-no-tools");
	});

	it("a 400 without pictures is not retried", async () => {
		script([tool("c1"), { error: httpError(400) }]);
		await pin("rejected-without-pictures");
	});
});

describe("turn loop pins: the user's browser", () => {
	// The managed Playwright server: its hint in the system prompt, and old page text trimmed from
	// what the model reads (ADR 0144).
	const browser = async () => {
		mocks.servers = [{ name: PLAYWRIGHT_SERVER, url: "https://browser.test/mcp" }];
		mocks.listTools = () => ({
			tools: [{ type: "function", function: { name: "browser_snapshot" } }],
			mapping: {
				browser_snapshot: {
					fnName: "browser_snapshot",
					server: PLAYWRIGHT_SERVER,
					tool: "browser_snapshot",
				},
			},
			unavailable: [],
		});
		await alwaysLoaded(`base:${PLAYWRIGHT_SERVER}`);
		mocks.exec = fakeExec({
			output: (id) => `### Snapshot\n\`\`\`yaml\n- heading "page ${id}"\n\`\`\`\n`,
		});
	};
	const read = (id: string) => tool(id, "{}", "browser_snapshot");

	it("page text is trimmed in every request, the no-tools one too", async () => {
		await browser();
		script([read("c1"), read("c2"), read("c3"), read("c4"), {}, { content: "done" }]);
		await pin("browser-page-text", {}, { fullPrompt: true });
		expect(JSON.stringify(entries("request"))).toContain("older page snapshot removed");
		expect(JSON.stringify(entries("request"))).toContain("BROWSER: the user has a browser");
	});

	it("page text is trimmed in the id recovery request", async () => {
		await browser();
		script([
			read("c1"),
			read("c2"),
			read("c3"),
			{ toolCalls: [{ name: "browser_snapshot", arguments: "{}" }] },
			{ response: recovered("browser_snapshot") },
			{ content: "done" },
		]);
		await pin("browser-page-text-id-recovery");
		expect(JSON.stringify(entries("request")[4])).toContain("older page snapshot removed");
	});
});

describe("turn loop pins: drafts", () => {
	const when = (ms: number, delta: Delta) => () => {
		vi.setSystemTime(T0 + ms);
		return delta;
	};

	it("artifact and tool drafts, throttled", async () => {
		const full = JSON.stringify({
			command: "create",
			identifier: "notes",
			type: "markdown",
			title: "Notes",
			content: "# Hello\n\nWorld and more",
		});
		const cutAt = full.indexOf("Hello");
		script([
			{
				deltas: [
					when(0, callDelta("", { name: "artifact" })),
					when(1, callDelta("{", {}, "a1")),
					when(2, callDelta(full.slice(1, cutAt))),
					when(100, callDelta("Hel")),
					when(251, callDelta("lo")),
					when(1999, callDelta(full.slice(cutAt + 5, cutAt + 12))),
					when(2000, callDelta("")),
					when(2000, callDelta("{}", { name: "do_thing" }, "c9", 1)),
					when(2010, callDelta(full.slice(cutAt + 12))),
				],
				finish: "tool_calls",
			},
			{ content: "done" },
		]);
		await pin("drafts", { model: { supportsArtifacts: true } });
		expect(updates(MessageUpdateType.ArtifactDraft).at(-1)?.contentComplete).toBe(true);
	});

	it("an artifact update without content", async () => {
		script([
			{
				...tool(
					"a1",
					JSON.stringify({ command: "update", identifier: "notes", old_str: "a", new_str: "b" }),
					"artifact"
				),
			},
			{ content: "done" },
		]);
		await pin("drafts-update", { model: { supportsArtifacts: true } });
	});
});

describe("turn loop pins: connectors", () => {
	beforeEach(() => {
		mocks.servers = [HF, OSM];
		rememberTools(OSM.url, [{ name: "osm_find", description: "Find places on the map." }]);
	});
	const saved = async () =>
		record(
			"conversation row",
			(await collections.conversations.findOne({ _id: new ObjectId(CONV) }))?.loadedConnectors
		);
	const insert = () =>
		collections.conversations.insertOne({
			_id: new ObjectId(CONV),
			messages: [],
			createdAt: new Date(T0),
			updatedAt: new Date(T0),
		} as never);
	const run = async (name: string, opts: Opts = {}) => {
		const out = await turn({ conv: { approvedTools: ["osm:osm_find"] } }, opts);
		await saved();
		await snapshot(name, out.transcript());
	};

	it("load_tools appends the next request's tools", async () => {
		await insert();
		realTools();
		script([
			tool("c1", '{"connectors":["osm"]}', "load_tools"),
			tool("c2", "{}", "osm_find"),
			{ content: "done" },
		]);
		await run("connector-load-tools", { fullTools: true });
	});

	it("calling a tool of an unloaded connector loads it", async () => {
		await insert();
		script([tool("c1", "{}", "osm_find"), { content: "done" }]);
		await run("connector-auto-load");
	});

	it("a name two connectors offer is not guessed at", async () => {
		const atlas = { name: "atlas", url: "https://atlas.test/mcp" };
		mocks.servers = [HF, OSM, atlas];
		rememberTools(atlas.url, [{ name: "osm_find", description: "Another map." }]);
		await insert();
		realTools();
		script([tool("c1", "{}", "osm_find"), { content: "done" }]);
		await run("connector-ambiguous");
	});
});

describe("turn loop pins: the real tool execution", () => {
	const failing = (text: (args: { q?: string }) => string) => {
		mocks.callMcpTool.mockImplementation(
			async (_server: unknown, name: string, args: { q?: string }) => {
				record("MCP call", { tool: name, args });
				return { text: text(args), isError: true };
			}
		);
	};
	const allowed = { conv: { approvedTools: ["hf:do_thing", "hf:other_thing"] } };
	const calls = (args: string[]): Round[] => [
		...args.map((q, i) => tool(`c${i + 1}`, `{"q":"${q}"}`)),
		{ content: "done" },
	];

	it("the same failing call: the tool is blocked after two identical errors", async () => {
		realTools();
		failing(() => "it broke");
		script(calls(["a", "a", "a", "b"]));
		await pin("repeat-blocked-tool", allowed);
	});

	it("the same failing call between other errors: the repeated-call guard", async () => {
		realTools();
		failing((args) => `no such ${args.q}`);
		// Alternating errors keep the per-tool block from firing.
		script(calls(["a", "b", "a", "b", "a", "a", "b", "a", "b", "a", "b", "a"]));
		await pin("repeat-guard", allowed);
	});

	it("arguments that do not fit the schema are not sent, however often", async () => {
		realTools();
		script([
			tool("c1", '{"nope":1}'),
			tool("c2", '{"nope":1}'),
			tool("c3", '{"nope":1}'),
			tool("c4", '{"q":"ok"}'),
			{ content: "done" },
		]);
		await pin("preflight", allowed);
		expect(entries("MCP call")).toHaveLength(1);
	});

	it("unknown tools, undecodable arguments, a tool not offered", async () => {
		realTools();
		script([
			{
				toolCalls: [
					call("nope", "{}", "c1"),
					call("do_thing", "[1]", "c2"),
					call("agent_sessions", "{}", "c3"),
				],
			},
			{ content: "done" },
		]);
		await pin("unknown-and-broken-calls", allowed);
	});

	// The approval cases. The card and the conversation's state are recorded after the turn.
	const approve = async (name: string, over: Args = {}) => {
		await collections.conversations.insertOne({
			_id: new ObjectId(CONV),
			messages: [{ id: MESSAGE, from: "assistant", content: "" }],
			createdAt: new Date(T0),
			updatedAt: new Date(T0),
		} as never);
		realTools();
		const out = await turn(over);
		const cards = await collections.mcpElicitations.find({}, { projection: { _id: 0 } }).toArray();
		record(
			"approval cards",
			cards.map((c) => ({ ...c, conversationId: String(c.conversationId) }))
		);
		await snapshot(name, out.transcript());
		return out;
	};
	const two: Round[] = [
		{
			content: "I will ask.",
			toolCalls: [call("do_thing", '{"q":"1"}', "c1"), call("other_thing", "{}", "c2")],
		},
		{ content: "done" },
	];

	it("allowed by the conversation's grant", async () => {
		script(two);
		await approve("approval-allowed", allowed);
	});

	it("parked", async () => {
		script(two);
		const { result } = await approve("approval-parked", {
			locals: { user: { _id: new ObjectId(USER) }, sessionId: "s-1" },
		});
		expect(result).toBe("awaiting_input");
		expect(entries("MCP call")).toHaveLength(0);
	});

	it("refused when nobody can be asked", async () => {
		script(two);
		await approve("approval-unattended", {
			locals: { scheduledRun: { permissionMode: "ask" } },
		});
		expect(entries("MCP call")).toHaveLength(0);
	});

	it("a woken chat parks instead of refusing", async () => {
		script(two);
		const { result } = await approve("approval-woken", {
			locals: {
				user: { _id: new ObjectId(USER) },
				scheduledRun: { permissionMode: "ask", parkApprovals: true },
			},
		});
		expect(result).toBe("awaiting_input");
	});

	const reviewed: Round[] = [
		{ content: "Reading the issue.", ...tool("c1", '{"q":"release"}') },
		{ content: "Now publishing to a.example.net.", ...tool("c2", '{"q":"a.example.net"}') },
		{ content: "done" },
	];
	const reviewedTurn: Args = {
		conv: { toolApprovalOverride: "always-allow", title: "Release" },
		messages: [{ from: "user", content: "PASTE\n\nPublish the release", origin: "typed" }],
		reviewMessages: [{ from: "user", content: "Publish the release", origin: "typed" }],
		locals: { user: { _id: new ObjectId(USER) } },
	};
	type Ask = { context?: { userWords?: string; agentDid?: string } };

	it("the reviewer allows", async () => {
		mocks.reviewer = { allow: true };
		mocks.callMcpTool.mockImplementation(async (_s: unknown, name: string) => {
			record("MCP call", { tool: name });
			return { text: "see a.example.net", isError: false };
		});
		script(reviewed);
		await approve("reviewer-allows", reviewedTurn);
		const asks = entries("reviewer asked") as Ask[];
		expect(asks).toHaveLength(2);
		for (const ask of asks) {
			expect(ask.context?.userWords).toContain("Publish the release");
			expect(ask.context?.agentDid).toBeTruthy();
		}
		expect(asks[1].context?.agentDid).toContain("do_thing");
		expect(JSON.stringify(asks[1].context)).toContain("Now publishing to a.example.net.");
		expect(entries("recordRound")).toHaveLength(2);
	});

	it("the reviewer escalates to a card", async () => {
		mocks.reviewer = { allow: false };
		script(reviewed);
		const { result } = await approve("reviewer-escalates", reviewedTurn);
		expect(result).toBe("awaiting_input");
		expect((entries("reviewer asked")[0] as Ask).context?.userWords).toBeTruthy();
	});

	it("the reviewer is told the chat assistant wrote a schedule's prompt", async () => {
		mocks.reviewer = { allow: true };
		script(reviewed);
		await approve("reviewer-chat-written-prompt", {
			...reviewedTurn,
			reviewMessages: undefined,
			locals: {
				user: { _id: new ObjectId(USER) },
				scheduledRun: { permissionMode: "allow", promptWriter: "chat" },
			},
		});
		expect(JSON.stringify(entries("reviewer asked")[0])).toContain("the chat assistant");
	});

	it("the reviewer escalates in a scheduled run: refused", async () => {
		mocks.reviewer = { allow: false };
		script(reviewed);
		await approve("reviewer-escalates-unattended", {
			...reviewedTurn,
			reviewMessages: undefined,
			locals: {
				user: { _id: new ObjectId(USER) },
				scheduledRun: { permissionMode: "allow", promptWriter: "agent" },
			},
		});
		expect(entries("MCP call")).toHaveLength(0);
	});
});

describe("turn loop pins: helpers", () => {
	type Deps = {
		reportUsage: (report: { inputTokens: number; outputTokens: number }) => void;
		[key: string]: unknown;
	};
	function helper(execute: (deps: Deps, signal?: AbortSignal) => Promise<string>) {
		let deps: Deps | undefined;
		mocks.extraBuiltins = [
			{
				name: "helper",
				definition: { type: "function", function: { name: "helper" } },
				bind: (bound: Deps) => {
					deps = bound;
					const b = bound as unknown as {
						completionBase: { tools?: unknown };
						requestHeaders: unknown;
						servers: unknown;
						mapping: object;
						connectors?: unknown;
						mcpTools: unknown;
						hostBuiltinTools: unknown;
						contextLengthTokens?: number;
						reviewUserMessages: unknown;
						toolApproval: { approvedTools: Set<string>; reviewer?: unknown };
						browserLeases?: unknown;
					};
					record("helper bound", {
						completionBase: { ...b.completionBase, tools: names(b.completionBase.tools) },
						requestHeaders: b.requestHeaders,
						servers: names(b.servers),
						mapping: Object.keys(b.mapping),
						connectors: Boolean(b.connectors),
						mcpTools: names(b.mcpTools),
						hostBuiltinTools: names(b.hostBuiltinTools),
						contextLengthTokens: b.contextLengthTokens,
						reviewUserMessages: b.reviewUserMessages,
						toolApproval: {
							...b.toolApproval,
							approvedTools: [...b.toolApproval.approvedTools],
							reviewer: Boolean(b.toolApproval.reviewer),
						},
						browserLeases: Boolean(b.browserLeases),
					});
				},
				execute: async (_args: unknown, ctx: { abortSignal?: AbortSignal }) => ({
					resultText: await execute(deps as Deps, ctx.abortSignal),
				}),
			},
		];
	}

	// The whole binding of a helper's approvals, for each kind of turn.
	it.each<[string, Args]>([
		["manual", { conv: { approvedTools: ["hf:do_thing"] } }],
		[
			"scheduled",
			{
				conv: { approvedTools: ["hf:do_thing"] },
				locals: { scheduledRun: { permissionMode: "ask" } },
			},
		],
		[
			"scheduled-parks",
			{ locals: { scheduledRun: { permissionMode: "ask", parkApprovals: true } } },
		],
		[
			"reviewer",
			{
				conv: { toolApprovalOverride: "always-allow" },
				locals: { user: { _id: new ObjectId(USER) } },
			},
		],
	])("helper bound: %s", async (kind, over) => {
		if (kind === "reviewer") mocks.reviewer = { allow: true };
		helper(async () => "unused");
		script([{ content: "ok" }]);
		await pin(`helper-bound-${kind}`, over);
		expect(entries("helper bound")).toHaveLength(1);
	});

	it("a helper shares the turn's browser leases", async () => {
		let bound: Deps | undefined;
		mocks.extraBuiltins = [
			{
				name: "helper",
				definition: { type: "function", function: { name: "helper" } },
				bind: (deps: Deps) => {
					bound = deps;
				},
				execute: async () => ({ resultText: "x" }),
			},
		];
		script([{ content: "ok" }]);
		await turn();
		expect(mocks.scopes).toHaveLength(1);
		expect(bound?.browserLeases).toBe(mocks.scopes[0]);
	});

	it("a helper's tokens do not count towards the token limit", async () => {
		helper(async (deps) => {
			deps.reportUsage({ inputTokens: MAX_TOKENS + 1, outputTokens: 0 });
			return "helped";
		});
		realTools();
		script([tool("c1", "{}", "helper"), { content: "done" }]);
		await pin("limit-tokens-main-only");
		expect(updates(MessageUpdateType.TurnStats).at(-1)?.stats.stoppedAt).toBeUndefined();
	});

	it("the Stop poll ends with the round", async () => {
		const timers: number[] = [];
		const count = () => void timers.push(vi.getTimerCount());
		helper(async () => "helped");
		realTools();
		script([
			{ ...tool("c1", "{}", "helper"), onRequest: count },
			{ content: "done", onRequest: count },
		]);
		await turn({}, { timers: true });
		expect(timers).toHaveLength(2);
		expect(timers[1]).toBe(timers[0]);
	});

	it("usage arriving during a tool run is reported at once", async () => {
		helper(async (deps) => {
			deps.reportUsage({ inputTokens: 1000, outputTokens: 100 });
			return "helped";
		});
		realTools();
		mocks.config.USE_USER_TOKEN = "true";
		script([tool("c1", "{}", "helper"), { content: "done", report: usage(10, 1) }]);
		await pin("helper-usage", {
			model: { contextLength: 32000 },
			locals: { token: "user-token", billingOrganization: "org-1" },
		});
	});

	it("usage that lands after the round's last event is reported after the round", async () => {
		let report = () => {};
		mocks.extraBuiltins = [
			{
				name: "helper",
				definition: { type: "function", function: { name: "helper" } },
				bind: (deps: Deps) => {
					report = () => deps.reportUsage({ inputTokens: 5, outputTokens: 1 });
				},
				execute: async () => ({ resultText: "x" }),
			},
		];
		mocks.exec = fakeExec({ afterComplete: () => report() });
		script([tool("c1"), { content: "done" }]);
		await pin("helper-usage-after-round");
	});

	it("Stop reaches a helper that is waiting", async () => {
		helper(
			async (_deps, signal) =>
				new Promise<string>((resolve) => {
					signal?.addEventListener("abort", () => resolve("stopped"), { once: true });
					mocks.getAbortTime.mockReturnValue(new Date(T0 + 1));
					record("Stop pressed", "record");
				})
		);
		realTools();
		script([tool("c1", "{}", "helper")]);
		const controller = new AbortController();
		const { result } = await pin(
			"helper-stop",
			{
				abortController: controller,
				abortSignal: controller.signal,
				promptedAt: new Date(T0 - 1),
			},
			{ timers: true }
		);
		expect(result).toBe("aborted");
	});

	it("resumeSubAgentsOnly: the helpers carry on and the model is not asked", async () => {
		script([]);
		const { result } = await pin("resume-sub-agents-only", { resumeSubAgentsOnly: true });
		expect(result).toBe("completed");
	});

	it("resumeSubAgentsOnly without a message", async () => {
		script([]);
		await pin("resume-sub-agents-no-message", {
			resumeSubAgentsOnly: true,
			messageId: undefined,
		});
	});
});

// Last in the file, so every scenario has run. A run filtered to some tests cannot pass it.
describe("turn loop pins: the transcripts", () => {
	it("every transcript file belongs to a scenario, and every scenario has its file", () => {
		const files = readdirSync(new URL("./__pins__/", import.meta.url));
		expect(files.filter((f) => f.endsWith(".txt")).sort()).toEqual([...pinned].sort());
	});
});

describe("a turn's token once a sub-agent has worked (utils/freshAuth.ts)", () => {
	/** A stand-in sub-agent, and a tool that notes the token it would use. */
	async function run(scheduled: boolean, sessionId?: string) {
		mocks.config.USE_USER_TOKEN = "true";
		mocks.refresh = { asked: [] };
		realTools();
		const seen: string[] = [];
		let bound: {
			subAgentTime?: { working(ms: number): () => void };
			refreshAuth?: unknown;
			appSession?: string;
		} = {};
		const definition = (name: string) => ({
			type: "function" as const,
			function: { name, description: name, parameters: { type: "object", properties: {} } },
		});
		const probe: BuiltinTool = {
			name: "probe",
			definition: definition("probe"),
			execute: async (_args, ctx) => {
				seen.push((await ctx.freshToken?.("user-token")) ?? "none");
				return { resultText: "ok" };
			},
		};
		const helper = {
			name: "helper",
			definition: definition("helper"),
			bind: (deps: typeof bound) => {
				bound = deps;
			},
			resumeRun: async () => ({ resultText: "" }),
			execute: async () => {
				bound.subAgentTime?.working(1_000)();
				return { resultText: "done" };
			},
		};
		mocks.extraBuiltins = [probe, helper];
		script([
			tool("a", "{}", "probe"),
			tool("b", "{}", "helper"),
			tool("c", "{}", "probe"),
			{ content: "All done." },
		]);
		await turn({
			locals: {
				token: "user-token",
				user: { _id: new ObjectId(USER) },
				...(sessionId ? { sessionId } : {}),
				...(scheduled ? { scheduledRun: { permissionMode: "allow", turnKind: "wake" } } : {}),
			},
		});
		const sent = entries("request").map(
			(r) => (r as { headers: Record<string, string> }).headers.Authorization
		);
		return { seen, sent, bound, asked: mocks.refresh.asked };
	}

	afterEach(() => {
		mocks.refresh = undefined;
	});

	it("is replaced for the requests and the tools that follow", async () => {
		const { seen, sent, bound, asked } = await run(false);
		expect(sent.slice(0, 2)).toEqual(["Bearer user-token", "Bearer user-token"]);
		expect(sent.slice(2)).toEqual(["Bearer fresh-token", "Bearer fresh-token"]);
		expect(seen).toEqual(["user-token", "fresh-token"]);
		expect(bound.refreshAuth).toBeTypeOf("function");
		expect(asked).toEqual([[USER, { forSchedule: false }]]);
	});

	it("is held to the app's sign-in in a reply an app asked for", async () => {
		const sessionId = `app:${new ObjectId().toString()}`;
		const { asked, bound } = await run(false, sessionId);
		expect(asked).toEqual([[USER, { forSchedule: false, appSession: sessionId }]]);
		// What a background task started from this turn records.
		expect(bound.appSession).toBe(sessionId);
	});

	it("comes from the schedule's grant in a turn nobody started by hand", async () => {
		const { asked } = await run(true);
		expect(asked).toEqual([[USER, { forSchedule: true }]]);
	});
});
