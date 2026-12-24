/**
 * The HTTP side of the reviewer-context evaluation (ADR 0156): the decision call with its rate cap
 * and its retry on HTTP 429, the capture of an error's status and body, and the command-line
 * parsing. No global state and no clock of its own: `fetch`, the sleep, the clock and the random
 * source are passed in, so a spec runs it against a fake server in no time.
 */
import {
	CASE_SETS,
	DEFAULT_ARMS,
	type Arm,
	type CaseSet,
	type Decide,
	type DecideResult,
	type Policies,
} from "./contextEval";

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
	"set",
	"ids",
	"arms",
	"policy",
	"max-tokens",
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
			const key = name as (typeof VALUE_FLAGS)[number];
			// `--policy` may be repeated: the occurrences make one comma list.
			values[key] = key === "policy" && values.policy !== undefined ? `${values.policy},${v}` : v;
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

const commaList = (raw: string) => raw.split(",").map((x) => x.trim());

function unique<T extends string>(option: string, names: T[]): T[] {
	const twice = names.find((n, i) => names.indexOf(n) !== i);
	if (twice !== undefined) throw new Error(`--${option} names "${twice}" twice.`);
	return names;
}

/** `--set context,asked`: the case sets, `context` when absent. */
export function parseSets(raw: string | undefined): CaseSet[] {
	if (raw === undefined) return ["context"];
	const names = commaList(raw);
	const unknown = names.find((n) => !(CASE_SETS as readonly string[]).includes(n));
	if (unknown !== undefined) {
		throw new Error(`Unknown case set "${unknown}" (known: ${CASE_SETS.join(", ")}).`);
	}
	return unique("set", names as CaseSet[]);
}

/** `--ids a,b`: the cases to run, or `undefined` for all. */
export function parseIds(raw: string | undefined): string[] | undefined {
	return raw === undefined ? undefined : unique("ids", commaList(raw));
}

/**
 * `--arms new,a` with `--policy a=FILE`: the arms in order and the text of each candidate policy.
 * `read` returns a file's content and may throw.
 */
export function parseArms(
	armsRaw: string | undefined,
	policyRaw: string | undefined,
	read: (path: string) => string
): { arms: Arm[]; policies: Policies } {
	const arms = armsRaw === undefined ? [...DEFAULT_ARMS] : unique("arms", commaList(armsRaw));
	// The names go into the report's tables and the output file's name.
	const bad = arms.find((a) => !/^[\w.-]+$/.test(a));
	if (bad !== undefined) throw new Error(`Bad arm name "${bad}": use letters, digits, _ . -`);
	const pairs = (policyRaw === undefined ? [] : commaList(policyRaw)).map((item) => {
		const at = item.indexOf("=");
		if (at < 1 || at === item.length - 1) {
			throw new Error(`--policy takes NAME=FILE (got "${item}").`);
		}
		return [item.slice(0, at), item.slice(at + 1)] as const;
	});
	unique(
		"policy",
		pairs.map(([name]) => name)
	);
	for (const [name] of pairs) {
		if (name === "old" || name === "new" || name === "strict") {
			throw new Error(`--policy cannot redefine the arm "${name}".`);
		}
		if (!arms.includes(name)) throw new Error(`--policy ${name} is not used by --arms.`);
	}
	const unknown = arms.find(
		(a) => a !== "old" && a !== "new" && a !== "strict" && !pairs.some(([n]) => n === a)
	);
	if (unknown !== undefined) {
		throw new Error(`Unknown arm "${unknown}": give --policy ${unknown}=FILE.`);
	}
	const policies: Policies = Object.fromEntries(
		pairs.map(([name, path]) => {
			let text: string;
			try {
				text = read(path).trim();
			} catch {
				throw new Error(`Cannot read the policy file of "${name}": ${path}`);
			}
			if (!text) throw new Error(`The policy file of "${name}" is empty: ${path}`);
			return [name, text];
		})
	);
	return { arms, policies };
}

/** The output file's name without extension; a non-default run adds its sets and arms, and a run of
 * named cases says how many, so it never takes the name of a full one. */
export function outputStem(
	model: string,
	sets: readonly CaseSet[],
	arms: readonly Arm[],
	ids?: readonly string[]
): string {
	const base = `reviewer-context-${model.replace(/[^\w.-]+/g, "_")}`;
	const usual = sets.join() === "context" && arms.join() === DEFAULT_ARMS.join();
	const stem = usual ? base : `${base}-${sets.join("+")}-${arms.join("+")}`;
	return ids ? `${stem}-${ids.length}-named` : stem;
}
