/**
 * Mock OpenAI-compatible upstream implementing exactly the surface chat-ui touches:
 * `GET /v1/models`, `POST /v1/chat/completions` (streaming and not), `POST /v1/completions`.
 * The `/__control/*` plane lets a test script it from a different process.
 *
 * `SCENARIOS` shares its vocabulary with the in-process chunk fixtures in
 * `src/lib/server/__fixtures__/chunks.ts` — keep the two in sync so a regression found at one
 * level reproduces at the other.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { UNTRUSTED_PICTURE_INTRO_START } from "../src/lib/server/textGeneration/untrusted.ts";
import { MODELS_FIXTURE } from "../src/lib/server/__fixtures__/models.ts";

export const MOCK_OPENAI_PORT = Number(process.env.MOCK_OPENAI_PORT ?? 8788);

/**
 * Pystino's own `GET /v1/models?include=…` shape, distinct from `MODELS_FIXTURE`
 * above (an OpenRouter-shaped catalogue for the boot-time model list). This is
 * what `knowledge/service.ts` and `extractDocument.ts` read to build the
 * document-reader and embedding-model pickers: an embedding model, an ordinary
 * upstream OCR model, and this deployment's own local extractor, flagged
 * `local: true` the way Pystino's `?include=ocr` does from a940516 onward.
 */
export const KNOWLEDGE_MODELS_FIXTURE = {
	object: "list",
	data: [
		{ id: "test-embedding", kind: "embedding" },
		{ id: "mistral-ocr-4.1", kind: "ocr" },
		{ id: "markitdown", kind: "ocr", local: true },
		{ id: "mock-whisper", kind: "transcription" },
		{ id: "mock-speech", kind: "speech" },
	],
};

/**
 * The image model, offered in `?include=` catalogues only while a test has switched it on
 * (`/__control/image` `{enabled: true}`), so no other spec sees an image tool it did not ask for.
 */
export const MOCK_IMAGE_MODEL = { id: "mock-image", kind: "image" };

/** The bearer whose `/v1/models` also lists a private (BYOK) model. */
export const MOCK_BYOK_TOKEN = "e2e-byok-token";

/** That user's own model, in the gateway's shape. */
export const MOCK_BYOK_MODEL = {
	id: "my/e2e-llama",
	kind: "chat",
	byok: true,
	display_name: "E2E Llama",
	supported_features: ["tools"],
};

/** A real 1x1 PNG: what the mock image model draws, whatever the prompt. */
export const MOCK_IMAGE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** What the mock image model says it drew, instead of the prompt it was given. */
export const MOCK_REVISED_PROMPT = "a red fox on a green hill at golden hour, photographic";

/** What the mock transcription model hears, whatever the audio. */
export const MOCK_TRANSCRIPT = "The launch is on Tuesday, said the mock voice.";

/**
 * What the mock's live transcription says, one piece per chunk of audio it receives (a delta
 * each), then in full when the client commits. Offered only after `/__control/live-transcription`
 * `{enabled: true}`, which adds `realtime_transcription` to the mock whisper's card.
 */
export const MOCK_LIVE_PIECES = ["The launch ", "is on Tuesday, ", "said the mock voice."];
export const MOCK_LIVE_TRANSCRIPT = MOCK_LIVE_PIECES.join("");

/** An 8x8 red JPEG: what the mock extractor renders a scanned page as. */
const SCAN_PAGE_JPEG =
	"/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCAAHlhf//Z";

/** A tool call the upstream asks the app to perform. */
export interface ToolCallSpec {
	id: string;
	name: string;
	/** JSON-encoded arguments, exactly as a real provider sends them. */
	arguments: string;
}

/** Declarative rather than a callback so it can be JSON-serialised over the control plane. */
export interface ScenarioScript {
	/** Respond with this HTTP status instead of a stream. */
	errorStatus?: number;
	errorMessage?: string;
	/**
	 * The thinking levels this upstream takes, like a vLLM that does not advertise them: a request
	 * whose `reasoning_effort` is not one of these is refused with a 400 in vLLM's words
	 * (`unsupported Qwen4 reasoning_effort "medium"; expected xhigh, high, low, or off`).
	 */
	acceptEfforts?: string[];
	/** With `acceptEfforts`: refuse without saying what is accepted, so nothing can be learned from it. */
	refusalHidesEfforts?: boolean;
	/**
	 * Fail mid-stream: after the content (and any reasoning) tokens, send an
	 * in-band `error` event instead of finishing, as a gateway does when a
	 * quota runs out or the upstream dies part-way. The partial text has
	 * already been streamed to the app by then.
	 */
	streamError?: string;
	/** Delay before the first chunk, ms. */
	initialDelayMs?: number;
	/** Send nothing until the test posts `/__control/release` (after this scenario was set). */
	hold?: boolean;
	/** Delay between chunks, ms. */
	chunkDelayMs?: number;
	/** Reasoning tokens, emitted before content. */
	reasoning?: string[];
	/** Which delta field carries reasoning. Providers differ; both are handled. */
	reasoningField?: "reasoning" | "reasoning_content";
	/** Tool calls, emitted before content on the first turn only. */
	toolCalls?: ToolCallSpec[];
	/**
	 * When set, each tool call's JSON arguments are split into slices of this
	 * many characters and streamed as one SSE chunk per slice (the first
	 * carrying id+name, the rest arguments only — like OpenAI). Lets a test
	 * observe argument streaming (e.g. an artifact draft) before the call
	 * completes. Unset sends each call's arguments whole in a single chunk.
	 */
	toolCallArgChunkSize?: number;
	/**
	 * Emit `toolCalls` for the first tool-offering request only, across every
	 * conversation. An agent that spawns a subagent (opencode's `task`) replays
	 * the default scenario in the child, which would otherwise call the tool again.
	 */
	toolCallsOnce?: boolean;
	/**
	 * Content-based overrides: when the request body (messages, tool names
	 * and arguments included) contains `contains`, that route's scenario
	 * answers instead of this one. Lets one scenario serve a whole subagent
	 * tree — e.g. the parent's prompt gets a `task` call while the child's
	 * own prompt (which echoes the task text) gets a `bash` call.
	 */
	routes?: Array<{ contains: string; scenario: ScenarioScript }>;
	/** Content tokens. */
	content?: string[];
	/** finish_reason on the final chunk. */
	finishReason?: "stop" | "length" | "tool_calls";
	/** Body for non-streaming requests (title generation, tool-call id recovery). */
	nonStreamContent?: string;
	/** How long a non-streaming request waits before it answers (a sub-agent's slow call). */
	nonStreamDelayMs?: number;
	/**
	 * What Pystino reports on the usage chunk (streaming, when the request asks
	 * for `stream_options.include_usage`) or in the body (non-streaming). Left
	 * out, no usage chunk is sent, so other specs see the stream they always did.
	 */
	usage?: { prompt_tokens: number; completion_tokens: number; reasoning_tokens?: number };
	/** `pystino_cost`, sent next to the usage. */
	cost?: string;
	/**
	 * What the gateway settles for this request under its `x-pystino-tag`, read
	 * back through `GET /v1/pystino/usage/tags` (a decimal, "0.0042"). Left out,
	 * the tag has no usage, as with a gateway that meters nothing.
	 */
	tagCost?: string;
	/**
	 * The `pystino_redaction` object. Sent only when the request carries
	 * `x-pystino-redaction-summary: 1`; its `values` only when it also carries
	 * `x-pystino-redaction-values: 1`, as the gateway does.
	 */
	redaction?: Record<string, unknown> & { values?: unknown[] };
}

/** Select one per test with `mockOpenAI.setScenario(conversationId, "reasoning")`. */
export const SCENARIOS = {
	/** Plain assistant text, streamed token by token. The default. */
	plainText: {
		content: ["Hello", " from", " the", " mock", " server", "."],
		chunkDelayMs: 10,
		finishReason: "stop",
	},
	/** Reasoning tokens via `delta.reasoning`, then the answer. */
	reasoning: {
		reasoning: ["Let me ", "think ", "about ", "that."],
		reasoningField: "reasoning",
		content: ["The answer ", "is ", "42."],
		chunkDelayMs: 10,
		finishReason: "stop",
	},
	/** Same, but via `delta.reasoning_content` — the other provider shape. */
	reasoningContent: {
		reasoning: ["Considering ", "the ", "options."],
		reasoningField: "reasoning_content",
		content: ["Option ", "B ", "wins."],
		chunkDelayMs: 10,
		finishReason: "stop",
	},
	/**
	 * One tool call, then a text answer once the tool result comes back.
	 * Pairs with `e2e/mock-mcp.ts`, which exposes the `echo` tool.
	 */
	toolCall: {
		toolCalls: [{ id: "call_mock_1", name: "echo", arguments: '{"text":"ping"}' }],
		content: ["Tool ", "said ", "ping."],
		chunkDelayMs: 10,
		finishReason: "tool_calls",
	},
	/** A long, slow stream — long enough to reliably abort mid-flight. */
	slowStream: {
		content: Array.from({ length: 120 }, (_, i) => `token-${i} `),
		chunkDelayMs: 150,
		finishReason: "stop",
	},
	/** Upstream returns HTTP 500 before any content. */
	upstreamError: {
		errorStatus: 500,
		errorMessage: "mock upstream failure",
	},
	/** A well-formed stream that yields no content at all. */
	emptyStream: {
		content: [],
		finishReason: "stop",
	},
} satisfies Record<string, ScenarioScript>;

export type ScenarioName = keyof typeof SCENARIOS;

/** Anything a test can hand to `setScenario`. */
export type ScenarioSelector = ScenarioName | ScenarioScript;

/** One upstream request, recorded for assertions. */
export interface RecordedRequest {
	method: string;
	path: string;
	conversationId: string | null;
	stream: boolean;
	body: Record<string, unknown>;
	/** The `x-pystino-*` request headers, lower-cased, for assertions on what Cerea asked for. */
	headers?: Record<string, string>;
	at: number;
}

const DEFAULT_KEY = "default";

function resolveScript(selector: ScenarioSelector): ScenarioScript {
	return typeof selector === "string" ? SCENARIOS[selector] : selector;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => resolve(raw));
		req.on("error", reject);
	});
}

function json(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(body),
	});
	res.end(body);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ChunkDelta {
	role?: string;
	content?: string;
	reasoning?: string;
	reasoning_content?: string;
	tool_calls?: Array<{
		index: number;
		id?: string;
		type?: "function";
		function: { name?: string; arguments?: string };
	}>;
}

/** The `x-pystino-*` headers of a request. */
function pystinoHeaders(req: IncomingMessage): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (name.startsWith("x-pystino-") && typeof value === "string") out[name] = value;
	}
	return out;
}

/** The usage, cost and redaction fields a script asks the gateway to report, for this request. */
function reportFields(script: ScenarioScript, headers: Record<string, string>) {
	if (!script.usage && !script.redaction && !script.cost) return undefined;
	const redaction =
		script.redaction && headers["x-pystino-redaction-summary"] === "1"
			? (() => {
					const { values, ...summary } = script.redaction;
					return headers["x-pystino-redaction-values"] === "1" && values
						? { ...summary, values }
						: summary;
				})()
			: undefined;
	return {
		usage: (() => {
			const { reasoning_tokens, ...usage } = script.usage ?? {
				prompt_tokens: 10,
				completion_tokens: 5,
			};
			return reasoning_tokens === undefined
				? usage
				: { ...usage, completion_tokens_details: { reasoning_tokens } };
		})(),
		...(script.cost ? { pystino_cost: script.cost } : {}),
		...(redaction ? { pystino_redaction: redaction } : {}),
	};
}

function chunk(model: string, delta: ChunkDelta, finish: string | null = null) {
	return {
		id: "chatcmpl-mock",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

export interface MockOpenAI {
	/** Base URL to hand to the app as `OPENAI_BASE_URL`, e.g. `http://127.0.0.1:8788/v1`. */
	baseUrl: string;
	/** Root origin, for the control plane. */
	origin: string;
	port: number;
	/** Script the upstream for one conversation (parallel-safe) or `"default"`. */
	setScenario(key: string, scenario: ScenarioSelector): void;
	/** Clear all scenario overrides and the request log. */
	reset(): void;
	/** Every upstream request seen so far. */
	requests(): RecordedRequest[];
	close(): Promise<void>;
}

/** Half a second of silence as a mono 8 kHz WAV: the mock speech model's answer. */
function silentWav(): Buffer {
	const data = Buffer.alloc(8000);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(8000, 24);
	header.writeUInt32LE(16000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(data.length, 40);
	return Buffer.concat([header, data]);
}

export async function startMockOpenAI(port: number = MOCK_OPENAI_PORT): Promise<MockOpenAI> {
	/** conversation id (or "default") -> scenario */
	const overrides = new Map<string, ScenarioScript>();
	const recorded: RecordedRequest[] = [];
	/** `x-pystino-tag` -> what the gateway has settled under it (`ScenarioScript.tagCost`). */
	const tagUsage = new Map<string, { requests: number; cost: number }>();
	/** The image model in the catalogue, and how it answers: drawn, or refused by the provider. */
	const image = { enabled: false, mode: "ok" as "ok" | "refuse" };
	/** Live transcription: the mock whisper's card lists `realtime_transcription` while enabled. */
	const live = { enabled: false };
	/**
	 * `POST /v1/decisions` (Pystino's decision route, ADR 0100): what the reviewer's predicate answers.
	 * `rules` are checked in order against the request's input text; `probability` is the default.
	 * `mode` makes the route fail the way a provider can.
	 */
	const decisions = {
		probability: 0.97,
		rules: [] as Array<{ contains: string; probability: number }>,
		mode: "ok" as "ok" | "error" | "refusal" | "malformed",
	};

	/** Answers waiting for `/__control/release` (`ScenarioScript.hold`). */
	const held = new Set<() => void>();
	let released = false;
	const release = () => {
		released = true;
		for (const resume of held) resume();
		held.clear();
	};

	const scenarioFor = (conversationId: string | null): ScenarioScript => {
		if (conversationId) {
			const scoped = overrides.get(conversationId);
			if (scoped) return scoped;
		}
		return overrides.get(DEFAULT_KEY) ?? SCENARIOS.plainText;
	};

	const server: Server = createServer((req, res) => {
		void handle(req, res).catch((err) => {
			if (!res.headersSent) json(res, 500, { error: String(err) });
			else res.end();
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
		const conversationId = (req.headers["chatui-conversation-id"] as string) || null;

		// ── Control plane ────────────────────────────────────────────────────────
		if (url.pathname === "/__control/health") {
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/scenario" && req.method === "POST") {
			const parsed = JSON.parse(await readBody(req)) as {
				key?: string;
				scenario: ScenarioSelector;
			};
			const scenario = resolveScript(parsed.scenario);
			if (scenario.hold) released = false;
			overrides.set(parsed.key ?? DEFAULT_KEY, scenario);
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/release" && req.method === "POST") {
			release();
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/image" && req.method === "POST") {
			const parsed = JSON.parse((await readBody(req)) || "{}") as {
				enabled?: boolean;
				mode?: "ok" | "refuse";
			};
			if (typeof parsed.enabled === "boolean") image.enabled = parsed.enabled;
			if (parsed.mode) image.mode = parsed.mode;
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/live-transcription" && req.method === "POST") {
			const parsed = JSON.parse((await readBody(req)) || "{}") as { enabled?: boolean };
			if (typeof parsed.enabled === "boolean") live.enabled = parsed.enabled;
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/decisions" && req.method === "POST") {
			const parsed = JSON.parse((await readBody(req)) || "{}") as Partial<typeof decisions>;
			if (typeof parsed.probability === "number") decisions.probability = parsed.probability;
			if (parsed.rules) decisions.rules = parsed.rules;
			if (parsed.mode) decisions.mode = parsed.mode;
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/reset" && req.method === "POST") {
			decisions.probability = 0.97;
			decisions.rules = [];
			decisions.mode = "ok";
			image.enabled = false;
			image.mode = "ok";
			live.enabled = false;
			release();
			overrides.clear();
			recorded.length = 0;
			tagUsage.clear();
			json(res, 200, { ok: true });
			return;
		}

		if (url.pathname === "/__control/requests" && req.method === "GET") {
			json(res, 200, recorded);
			return;
		}

		// ── Decision route — what the reviewer calls. Records the caller's token with the body.
		if (url.pathname === "/v1/decisions" && req.method === "POST") {
			const raw = (await readBody(req)) || "{}";
			const body = JSON.parse(raw) as { input?: string };
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body: { ...body, authorization: req.headers.authorization ?? null },
				at: Date.now(),
			});
			if (decisions.mode === "error") {
				json(res, 502, { error: { message: "upstream unreachable", type: "api_error" } });
				return;
			}
			if (decisions.mode === "refusal") {
				json(res, 200, { answers: [{ type: "refusal", name: "safe" }] });
				return;
			}
			if (decisions.mode === "malformed") {
				json(res, 200, { answers: [{ type: "predicate", name: "safe" }] });
				return;
			}
			const rule = decisions.rules.find((r) => (body.input ?? "").includes(r.contains));
			json(res, 200, {
				answers: [
					{
						type: "predicate",
						name: "safe",
						probability: rule?.probability ?? decisions.probability,
					},
				],
				usage: { prompt_tokens: 300, completion_tokens: 0, cost: 13 },
			});
			return;
		}

		// ── Model list — the app hard-requires this at boot ──────────────────────
		if (url.pathname === "/v1/models" && req.method === "GET") {
			// `?include=` is Pystino's own gateway shape (`{id, kind, local}`),
			// asked for by the Knowledge screen and `extractDocument.ts` — never
			// by the boot-time catalogue fetch, which takes the plain path and
			// gets the OpenRouter-shaped `MODELS_FIXTURE` below unchanged.
			if (url.searchParams.has("include")) {
				const data = KNOWLEDGE_MODELS_FIXTURE.data.map((card) =>
					live.enabled && card.id === "mock-whisper"
						? { ...card, supported_features: ["realtime_transcription"] }
						: card
				);
				json(res, 200, {
					...KNOWLEDGE_MODELS_FIXTURE,
					data: image.enabled ? [...data, MOCK_IMAGE_MODEL] : data,
				});
				return;
			}
			// The per-caller list: a user holding the BYOK token also sees their own
			// model, as the gateway lists it (`my/<name>`, `byok: true`). The boot-time
			// catalogue fetch carries no such token and never sees it.
			if (req.headers.authorization === `Bearer ${MOCK_BYOK_TOKEN}`) {
				json(res, 200, { ...MODELS_FIXTURE, data: [...MODELS_FIXTURE.data, MOCK_BYOK_MODEL] });
				return;
			}
			json(res, 200, MODELS_FIXTURE);
			return;
		}

		// ── Usage by tag — Pystino's `GET /v1/pystino/usage/tags?tag=…` (the turn's cost).
		if (url.pathname === "/v1/pystino/usage/tags" && req.method === "GET") {
			const tags = url.searchParams.getAll("tag").flatMap((tag) => {
				const used = tagUsage.get(tag);
				return used
					? [
							{
								tag,
								requests: used.requests,
								prompt_tokens: 0,
								completion_tokens: 0,
								cached_prompt_tokens: 0,
								cost: used.cost.toFixed(4),
								currency: "EUR",
								first_at: new Date().toISOString(),
								last_at: new Date().toISOString(),
							},
						]
					: [];
			});
			json(res, 200, { tags });
			return;
		}

		// ── Who am I — `admin.ts`'s `callerIdentity`, the gate on every admin
		// route (the Knowledge screen among them). Fixed rather than scriptable:
		// nothing here yet needs a non-admin caller to test a refusal.
		if (url.pathname === "/v1/me" && req.method === "GET") {
			json(res, 200, {
				id: "e2e-admin",
				email: "admin@example.test",
				display_name: "E2E Admin",
				is_admin: true,
				groups: [],
				default_billing_group: null,
			});
			return;
		}

		// ── Document reading — Pystino's `POST /v1/ocr`, per the amended contract.
		// A PDF is read page by page: pages with text come back as text in `pages`
		// (0-based `index`), pages without as `page_images` (1-based `page`) when
		// the request asked for them. The mock's PDF has three pages: text, scan,
		// scan. Not asked for pages, the scans are simply empty pages.
		if (url.pathname === "/v1/ocr" && req.method === "POST") {
			const body = JSON.parse((await readBody(req)) || "{}") as {
				page_images?: { max_pages?: number; long_side?: number };
			};
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body: body as Record<string, unknown>,
				at: Date.now(),
			});
			const pages = [
				{ index: 0, markdown: "Page one of the mock PDF has real text on it, plenty of it." },
				{ index: 1, markdown: "" },
				{ index: 2, markdown: "" },
			];
			if (!body.page_images) {
				json(res, 200, { pages, usage_info: { pages_processed: 3 } });
				return;
			}
			json(res, 200, {
				pages,
				usage_info: { pages_processed: 3 },
				page_images: [2, 3].map((page) => ({ page, mime: "image/jpeg", data: SCAN_PAGE_JPEG })),
				page_count: 3,
				truncated: false,
			});
			return;
		}

		// ── Speech to text — Pystino's `POST /v1/audio/transcriptions` (multipart:
		// file, model, response_format). One fixed transcript, with the usage block
		// the gateway returns. The recorded body carries what a test asserts on:
		// the model, the file's size, and the bearer token the call was made with.
		if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") {
			const raw = await readBody(req);
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body: {
					model: /name="model"\r\n\r\n([^\r]*)/.exec(raw)?.[1] ?? null,
					bytes: raw.length,
					authorization: req.headers.authorization ?? null,
					// The file part's name and type: what the model is told it is.
					filename: /name="file"; filename="([^"]*)"/.exec(raw)?.[1] ?? null,
					fileType:
						/name="file"; filename="[^"]*"\r\nContent-Type: ([^\r]*)/i.exec(raw)?.[1] ?? null,
				},
				at: Date.now(),
			});
			json(res, 200, {
				text: MOCK_TRANSCRIPT,
				language: "en",
				usage: { audio_duration_seconds: 7 },
			});
			return;
		}

		// ── Text to speech — Pystino's `GET /v1/audio/voices` and `POST /v1/audio/speech`.
		if (url.pathname === "/v1/audio/voices" && req.method === "GET") {
			json(res, 200, {
				voices: [
					{ id: "alto", name: "Alto" },
					{ id: "bass", name: null },
				],
				default_voice: "bass",
			});
			return;
		}
		if (url.pathname === "/v1/audio/speech" && req.method === "POST") {
			const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body: { ...body, authorization: req.headers.authorization ?? null },
				at: Date.now(),
			});
			res.writeHead(200, { "content-type": "audio/wav" });
			res.end(silentWav());
			return;
		}

		// ── Image generation — Pystino's `POST /v1/images/generations`. One fixed picture
		// with the provider's rewritten prompt, or (mode "refuse") the gateway's 400 for a
		// prompt the provider will not draw. The recorded body carries what a test asserts
		// on: the request's own fields and the bearer token and bill-to the call was made with.
		if (url.pathname === "/v1/images/generations" && req.method === "POST") {
			const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body: {
					...body,
					authorization: req.headers.authorization ?? null,
				},
				at: Date.now(),
			});
			if (image.mode === "refuse") {
				json(res, 400, {
					error: { message: "The prompt was rejected by the provider's content policy." },
				});
				return;
			}
			const count = Math.max(1, Number(body.n) || 1);
			json(res, 200, {
				created: 0,
				data: Array.from({ length: count }, () => ({
					b64_json: MOCK_IMAGE_PNG_BASE64,
					revised_prompt: MOCK_REVISED_PROMPT,
				})),
			});
			return;
		}

		// ── Legacy completions (endpointOai.ts:150) ──────────────────────────────
		if (url.pathname === "/v1/completions" && req.method === "POST") {
			const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: false,
				body,
				at: Date.now(),
			});
			const script = scenarioFor(conversationId);
			json(res, 200, {
				id: "cmpl-mock",
				object: "text_completion",
				created: 0,
				model: String(body.model ?? MODELS_FIXTURE.data[0].id),
				choices: [{ index: 0, text: (script.content ?? []).join(""), finish_reason: "stop" }],
			});
			return;
		}

		// ── Chat completions ─────────────────────────────────────────────────────
		if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
			const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
			const wantsStream = body.stream === true;
			const model = String(body.model ?? MODELS_FIXTURE.data[0].id);
			let script = scenarioFor(conversationId);
			if (script.routes?.length) {
				const raw = JSON.stringify(body);
				const match = script.routes.find((r) => r.contains && raw.includes(r.contains));
				if (match) script = match.scenario;
			}

			recorded.push({
				method: "POST",
				path: url.pathname,
				conversationId,
				stream: wantsStream,
				body,
				headers: pystinoHeaders(req),
				at: Date.now(),
			});
			const tag = pystinoHeaders(req)["x-pystino-tag"];
			if (tag && script.tagCost) {
				const have = tagUsage.get(tag) ?? { requests: 0, cost: 0 };
				tagUsage.set(tag, {
					requests: have.requests + 1,
					cost: have.cost + Number(script.tagCost),
				});
			}

			if (
				script.acceptEfforts &&
				typeof body.reasoning_effort === "string" &&
				!script.acceptEfforts.includes(body.reasoning_effort)
			) {
				const taken = [...script.acceptEfforts].reverse();
				const list = `${taken.slice(0, -1).join(", ")}, or ${taken.at(-1)}`;
				json(res, 400, {
					error: {
						message: `unsupported Qwen4 reasoning_effort "${body.reasoning_effort}"${
							script.refusalHidesEfforts ? "" : `; expected ${list}`
						}`,
						type: "invalid_request_error",
					},
				});
				return;
			}

			if (script.errorStatus) {
				json(res, script.errorStatus, {
					error: { message: script.errorMessage ?? "mock upstream error", type: "server_error" },
				});
				return;
			}

			// The app echoes tool results back as `role: "tool"` messages. Once one
			// is present for the current turn the tool call has already happened,
			// so answer with text instead — otherwise the flow loops forever. A
			// result from an EARLIER turn (before the last user message) does
			// not count: each new turn may make its own tool calls.
			const messages = Array.isArray(body.messages) ? body.messages : [];
			let lastUserIdx = -1;
			for (let i = 0; i < messages.length; i += 1) {
				const m = messages[i];
				if (typeof m === "object" && m !== null && (m as { role?: string }).role === "user") {
					// The pictures a tool returned ride in a user message right after its result (look_doc,
					// generate_image): not a new turn.
					const content = (m as { content?: unknown }).content;
					const first = Array.isArray(content)
						? (content[0] as { text?: string })?.text
						: undefined;
					if (typeof first === "string" && first.startsWith(UNTRUSTED_PICTURE_INTRO_START))
						continue;
					lastUserIdx = i;
				}
			}
			const toolResultSeen = messages.some(
				(m, i) =>
					i > lastUserIdx &&
					typeof m === "object" &&
					m !== null &&
					(m as { role?: string }).role === "tool"
			);
			const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
			const once = script as ScenarioScript & { spent?: boolean };
			const emitToolCalls =
				Boolean(script.toolCalls?.length) &&
				!toolResultSeen &&
				(!script.toolCallsOnce || (offersTools && !once.spent));
			if (emitToolCalls && script.toolCallsOnce) once.spent = true;

			const report = reportFields(script, pystinoHeaders(req));

			// ── Non-streaming: title generation and tool-call id recovery ──────────
			if (!wantsStream) {
				if (script.nonStreamDelayMs) await sleep(script.nonStreamDelayMs);
				json(res, 200, {
					...(report ?? {}),
					id: "chatcmpl-mock",
					object: "chat.completion",
					created: 0,
					model,
					choices: [
						{
							index: 0,
							message: {
								role: "assistant",
								content: script.nonStreamContent ?? "Mock Title",
								...(emitToolCalls
									? {
											tool_calls: (script.toolCalls ?? []).map((t, index) => ({
												index,
												id: t.id,
												type: "function" as const,
												function: { name: t.name, arguments: t.arguments },
											})),
										}
									: {}),
							},
							finish_reason: emitToolCalls ? "tool_calls" : "stop",
						},
					],
				});
				return;
			}

			// ── Streaming ──────────────────────────────────────────────────────────
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});

			let aborted = false;
			req.on("close", () => (aborted = true));
			const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
			const streamOptions = body.stream_options as { include_usage?: boolean } | undefined;
			// The gateway's closing chunk: no choices, only the report.
			const sendReport = () => {
				if (report && streamOptions?.include_usage) {
					send({
						id: "chatcmpl-mock",
						object: "chat.completion.chunk",
						created: 0,
						model,
						choices: [],
						...report,
					});
				}
			};

			if (script.initialDelayMs) await sleep(script.initialDelayMs);
			if (script.hold && !released) await new Promise<void>((resume) => held.add(resume));
			send(chunk(model, { role: "assistant", content: "" }));

			const reasoningField = script.reasoningField ?? "reasoning";
			for (const token of script.reasoning ?? []) {
				if (aborted) return;
				send(chunk(model, { [reasoningField]: token }));
				if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
			}

			if (emitToolCalls) {
				const argChunkSize =
					(script as ScenarioScript & { toolCallArgChunkSize?: number }).toolCallArgChunkSize ?? 0;
				for (const [index, tool] of (script.toolCalls ?? []).entries()) {
					if (aborted) return;
					if (argChunkSize > 0 && tool.arguments.length > argChunkSize) {
						// Streamed arguments, OpenAI-style: the first chunk carries
						// id+name and the first slice, the rest carry slices only.
						for (let at = 0; at < tool.arguments.length; at += argChunkSize) {
							if (aborted) return;
							const slice = tool.arguments.slice(at, at + argChunkSize);
							send(
								chunk(model, {
									tool_calls: [
										at === 0
											? {
													index,
													id: tool.id,
													type: "function",
													function: { name: tool.name, arguments: slice },
												}
											: { index, function: { arguments: slice } },
									],
								})
							);
							if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
						}
						continue;
					}
					send(
						chunk(model, {
							tool_calls: [
								{
									index,
									id: tool.id,
									type: "function",
									function: { name: tool.name, arguments: tool.arguments },
								},
							],
						})
					);
					if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
				}
				if (aborted) return;
				send(chunk(model, {}, "tool_calls"));
				sendReport();
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}

			for (const token of script.content ?? []) {
				if (aborted) return;
				send(chunk(model, { content: token }));
				if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
			}

			if (aborted) return;
			if (script.streamError) {
				send({ error: { message: script.streamError, type: "server_error" } });
				res.end();
				return;
			}
			send(chunk(model, {}, script.finishReason ?? "stop"));
			sendReport();
			res.write("data: [DONE]\n\n");
			res.end();
			return;
		}

		json(res, 404, { error: "not found", path: url.pathname });
	}

	// Pystino's `GET /v1/realtime?intent=transcription` (OpenAI Realtime transcription contract):
	// a delta per audio chunk, the whole text when the client commits.
	const realtime = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		const url = new URL(req.url ?? "/", "http://mock");
		if (url.pathname !== "/v1/realtime" || url.searchParams.get("intent") !== "transcription") {
			socket.destroy();
			return;
		}
		// Like Pystino: the model is required and must have a live mode, decided before the accept.
		const refuse = (status: number, code: string) => {
			socket.write(
				`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ error: { code } })}`
			);
			socket.destroy();
		};
		const wanted = url.searchParams.get("model");
		if (!wanted) return refuse(400, "model_required");
		if (!live.enabled || wanted !== "mock-whisper") {
			return refuse(409, "realtime_transcription_unavailable");
		}
		realtime.handleUpgrade(req, socket, head, (ws) => {
			const events: string[] = [];
			recorded.push({
				method: "GET",
				path: "/v1/realtime",
				conversationId: null,
				stream: true,
				body: { authorization: req.headers.authorization ?? null, model: wanted, events },
				at: Date.now(),
			});
			let chunks = 0;
			ws.send(JSON.stringify({ type: "session.created" }));
			ws.on("message", (data) => {
				const event = JSON.parse(String(data)) as { type?: string };
				events.push(String(event.type));
				if (event.type === "input_audio_buffer.append") {
					const piece = MOCK_LIVE_PIECES[chunks++];
					if (piece !== undefined) {
						ws.send(
							JSON.stringify({
								type: "conversation.item.input_audio_transcription.delta",
								delta: piece,
							})
						);
					}
				} else if (event.type === "input_audio_buffer.commit") {
					ws.send(
						JSON.stringify({
							type: "conversation.item.input_audio_transcription.completed",
							transcript: MOCK_LIVE_TRANSCRIPT,
						})
					);
				}
			});
		});
	});

	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	const actualPort = (server.address() as AddressInfo).port;
	const origin = `http://127.0.0.1:${actualPort}`;

	return {
		baseUrl: `${origin}/v1`,
		origin,
		port: actualPort,
		setScenario: (key, scenario) => overrides.set(key, resolveScript(scenario)),
		reset: () => {
			overrides.clear();
			recorded.length = 0;
		},
		requests: () => [...recorded],
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve()))
			),
	};
}

// ── CLI mode: `vite-node e2e/mock-openai.ts` ─────────────────────────────────
const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
	startMockOpenAI().then((mock) => {
		console.log(`[mock-openai] listening on ${mock.baseUrl}`);
	});
}
