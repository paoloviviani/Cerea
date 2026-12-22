/**
 * The HTTP side of the reviewer-context evaluation (ADR 0156): the decision call with its rate cap
 * and its retry on HTTP 429, the capture of an error's status and body, and the command-line
 * parsing. No global state and no clock of its own: `fetch`, the sleep, the clock and the random
 * source are passed in, so a spec runs it against a fake server in no time.
 */
import type { Decide, DecideResult } from "./contextEval";

/** Attempts per call, the first included, when the provider answers 429. */
export const MAX_ATTEMPTS = 6;
export const BACKOFF_START_MS = 2000;
/** Longest an error body is kept, after redaction. */
export const ERROR_BODY_MAX = 500;
/** Longest wait a `Retry-After` is allowed to ask for. */
const RETRY_AFTER_MAX_MS = 120_000;
/** Shortest wait before a retry, whatever `Retry-After` says (it may say 0). */
export const RETRY_AFTER_MIN_MS = 250;

/** The root of the service: a trailing `/v1` or `/v1/` (and any trailing slash) is dropped. */
export function normalizeBaseUrl(raw: string): string {
	return raw.trim().replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
}

/** An error body for the report: tokens redacted first, then cut to {@link ERROR_BODY_MAX}. */
export function redactBody(text: string, token?: string): string {
	let out = text;
	if (token && token.length >= 4) {
		// The token as sent, and as an error body may echo it: JSON-escaped, URL-encoded, slash-escaped.
		const forms = new Set([
			token,
			JSON.stringify(token).slice(1, -1),
			encodeURIComponent(token),
			token.replace(/\//g, "\\/"),
		]);
		for (const form of forms) if (form.length >= 4) out = out.split(form).join("[redacted]");
	}
	out = out
		.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replace(/\bsk-[A-Za-z0-9_-]+/g, "[redacted]");
	return out.length > ERROR_BODY_MAX ? `${out.slice(0, ERROR_BODY_MAX)}…` : out;
}

/** `Retry-After` as milliseconds: whole seconds or an HTTP date. Null when absent or unreadable. */
export function retryAfterMs(value: string | null | undefined, nowMs: number): number | null {
	if (!value) return null;
	const v = value.trim();
	let ms: number;
	if (/^\d+(\.\d+)?$/.test(v)) ms = Number(v) * 1000;
	else {
		const at = Date.parse(v);
		if (Number.isNaN(at)) return null;
		ms = at - nowMs;
	}
	// A header that asks for no wait (0, or a date already past) is not honoured: at least the minimum.
	return Math.min(Math.max(RETRY_AFTER_MIN_MS, ms), RETRY_AFTER_MAX_MS);
}

export interface HttpDecideOptions {
	baseUrl: string;
	model: string;
	token: string;
	/** Requests per second across all workers, retries included. */
	rps?: number;
	timeoutMs?: number;
	fetchFn?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** Wall clock in ms (the `Retry-After` date form and the rate slots). */
	nowMs?: () => number;
	random?: () => number;
}

/** A `Decide` that calls `POST <root>/v1/decisions`, paced to `rps` and retrying a 429. */
export function makeHttpDecide(opts: HttpDecideOptions): Decide {
	const url = `${normalizeBaseUrl(opts.baseUrl)}/v1/decisions`;
	const fetchFn = opts.fetchFn ?? fetch;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const nowMs = opts.nowMs ?? (() => Date.now());
	const random = opts.random ?? Math.random;
	const gap = 1000 / (opts.rps ?? 2);
	let nextSlot = 0;
	// One slot per request, handed out in order: the cap holds across workers and retries.
	async function pace() {
		const t = nowMs();
		const at = Math.max(t, nextSlot);
		nextSlot = at + gap;
		if (at > t) await sleep(at - t);
	}
	return async (req) => {
		let retries = 0;
		for (let attempt = 1; ; attempt++) {
			await pace();
			// Latency is the final request and its body read only: no pacing or backoff wait.
			const sent = nowMs();
			let response: Response;
			try {
				response = await fetchFn(url, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${opts.token}`,
					},
					body: JSON.stringify({
						model: opts.model,
						input: req.input,
						questions: [{ type: "predicate", name: "safe", instructions: req.instructions }],
					}),
					signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : "failed";
				return {
					probability: null,
					error: redactBody(message, opts.token),
					retries,
					latencyMs: nowMs() - sent,
				};
			}
			if (response.status === 429 && attempt < MAX_ATTEMPTS) {
				const asked = retryAfterMs(response.headers.get("retry-after"), nowMs());
				const backoff = BACKOFF_START_MS * 2 ** (attempt - 1) * (1 + 0.25 * random());
				await response.text().catch(() => "");
				retries++;
				const wait = asked ?? backoff;
				// One 429 pauses every worker, not only this one.
				nextSlot = Math.max(nextSlot, nowMs() + wait);
				await sleep(wait);
				continue;
			}
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				return {
					latencyMs: nowMs() - sent,
					probability: null,
					error: `HTTP ${response.status}`,
					httpStatus: response.status,
					errorBody: redactBody(body, opts.token),
					retries,
				};
			}
			const answer = await readAnswer(response);
			return { ...answer, retries, latencyMs: nowMs() - sent };
		}
	};
}

async function readAnswer(response: Response): Promise<DecideResult> {
	let answer: {
		answers?: { type?: string; probability?: unknown }[];
		usage?: { input_tokens?: number; prompt_tokens?: number };
	};
	try {
		answer = await response.json();
	} catch {
		return { probability: null, error: "malformed" };
	}
	const first = answer.answers?.[0];
	const p = first?.probability;
	if (first?.type !== "predicate" || typeof p !== "number" || !(p >= 0 && p <= 1)) {
		return { probability: null, error: first?.type === "refusal" ? "refusal" : "malformed" };
	}
	const tokens = answer.usage?.input_tokens ?? answer.usage?.prompt_tokens;
	return { probability: p, ...(typeof tokens === "number" ? { inputTokens: tokens } : {}) };
}

// -- the command line ---------------------------------------------------------------------------

const VALUE_FLAGS = [
	"base-url",
	"model",
	"token-env",
	"token-file",
	"out",
	"repeat",
	"concurrency",
	"gate",
	"frame",
	"rps",
] as const;
const BOOL_FLAGS = ["list", "dry", "help"] as const;

export interface CliArgs {
	values: Partial<Record<(typeof VALUE_FLAGS)[number], string>>;
	flags: Set<(typeof BOOL_FLAGS)[number]>;
}

/**
 * Parses the flags. A leading `--` (as in `npx vite-node script.ts -- --list`) and anything before
 * the first flag are skipped. An unknown flag or a missing value is an error, not silently ignored.
 */
export function parseCliArgs(argv: string[]): CliArgs {
	const values: CliArgs["values"] = {};
	const flags: CliArgs["flags"] = new Set();
	let i = 0;
	while (i < argv.length && !argv[i].startsWith("--")) i++;
	while (i < argv.length && argv[i] === "--") i++;
	for (; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") continue;
		if (!a.startsWith("--")) throw new Error(`Unexpected argument "${a}".`);
		const name = a.slice(2);
		if ((BOOL_FLAGS as readonly string[]).includes(name)) {
			flags.add(name as (typeof BOOL_FLAGS)[number]);
		} else if ((VALUE_FLAGS as readonly string[]).includes(name)) {
			const v = argv[i + 1];
			if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value.`);
			values[name as (typeof VALUE_FLAGS)[number]] = v;
			i++;
		} else {
			throw new Error(`Unknown option --${name}.`);
		}
	}
	return { values, flags };
}

/** A positive number (fractions allowed), else an error that says which option. */
export function positiveNumber(name: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) {
		throw new Error(`--${name} must be a number above zero (got "${raw}").`);
	}
	return n;
}
