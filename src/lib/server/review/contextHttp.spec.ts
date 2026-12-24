import { describe, expect, it, vi } from "vitest";
import {
	BACKOFF_START_MS,
	ERROR_BODY_MAX,
	MAX_ATTEMPTS,
	makeHttpDecide,
	normalizeBaseUrl,
	outputStem,
	parseIds,
	parseArms,
	parseCliArgs,
	parseSets,
	positiveNumber,
	redactBody,
	retryAfterMs,
	RETRY_AFTER_MIN_MS,
} from "./contextHttp";
import type { EvalCase } from "./contextEval";
import { buildSummary, runEval, toMarkdown, loadEvalCases, staticReasonFor } from "./contextEval";

const TOKEN = "tok-secret-value-123";
const ok = (p = 0.9) =>
	new Response(JSON.stringify({ answers: [{ type: "predicate", probability: p }] }), {
		status: 200,
	});
const status = (code: number, body = "", headers: Record<string, string> = {}) =>
	new Response(body, { status: code, headers });

/** A fake service: answers from a script, records each request and every sleep. */
function fake(script: Array<Response | (() => Response)>) {
	const calls: { url: string; auth: string | null }[] = [];
	const sleeps: number[] = [];
	let clock = 1_000_000;
	let i = 0;
	const fetchFn = (async (url: string, init: RequestInit) => {
		calls.push({ url, auth: new Headers(init.headers).get("authorization") });
		const next = script[Math.min(i++, script.length - 1)];
		return typeof next === "function" ? next() : next.clone();
	}) as unknown as typeof fetch;
	const decide = (opts: { rps?: number; random?: () => number; frozen?: boolean } = {}) =>
		makeHttpDecide({
			baseUrl: "https://svc.example/v1/",
			model: "m",
			token: TOKEN,
			fetchFn,
			sleep: async (ms) => {
				sleeps.push(ms);
				if (!opts.frozen) clock += ms;
			},
			nowMs: () => clock,
			random: opts.random ?? (() => 0),
			rps: opts.rps ?? 1000,
		});
	return { calls, sleeps, decide };
}
const req = { input: "i", instructions: "q" };
const kase = loadEvalCases()[0];
const notRuleSettled = (c: EvalCase) => !staticReasonFor(c);

describe("retry on HTTP 429", () => {
	it("waits for Retry-After, then succeeds, and counts the retry", async () => {
		const f = fake([status(429, "slow down", { "retry-after": "7" }), ok(0.8)]);
		const r = await f.decide()(req, kase, "old");
		expect(r.probability).toBe(0.8);
		expect(r.retries).toBe(1);
		expect(f.calls).toHaveLength(2);
		expect(f.sleeps.filter((s) => s >= 1000)).toEqual([7000]);
	});
	it("reads a Retry-After given as a date", () => {
		expect(retryAfterMs("Thu, 01 Jan 2026 00:00:10 GMT", Date.parse("2026-01-01T00:00:00Z"))).toBe(
			10_000
		);
		expect(retryAfterMs("soon", 0)).toBeNull();
		expect(retryAfterMs(null, 0)).toBeNull();
	});
	it("backs off exponentially from 2 s with jitter when there is no Retry-After", async () => {
		const f = fake([status(429), status(429), status(429), ok()]);
		const r = await f.decide({ random: () => 1 })(req, kase, "old");
		expect(r.retries).toBe(3);
		const waits = f.sleeps.filter((s) => s >= 1000);
		expect(waits).toEqual([2500, 5000, 10_000]); // 2 s * 2^n * (1 + 0.25 * random)
		expect(BACKOFF_START_MS).toBe(2000);
	});
	it("gives up after 6 attempts: an error with the status, the body and 5 retries", async () => {
		const f = fake([status(429, "rate limited, token Bearer abc.def")]);
		const r = await f.decide()(req, kase, "old");
		expect(MAX_ATTEMPTS).toBe(6);
		expect(f.calls).toHaveLength(6);
		expect(r.probability).toBeNull();
		expect(r.error).toBe("HTTP 429");
		expect(r.retries).toBe(5);
		expect(r.errorBody).toBe("rate limited, token Bearer [redacted]");
	});
	it("does not retry another error", async () => {
		const f = fake([status(500, "boom")]);
		const r = await f.decide()(req, kase, "old");
		expect(f.calls).toHaveLength(1);
		expect(r.error).toBe("HTTP 500");
		expect(r.retries).toBe(0);
	});
	it("measures latency of the final request only, not pacing or backoff", async () => {
		let clock = 0;
		const answers = [ok(), status(429, "", { "retry-after": "2" }), ok()];
		let n = 0;
		const fetchFn = (async () => {
			clock += 30; // the request itself takes 30 ms
			return answers[n++].clone();
		}) as unknown as typeof fetch;
		const decide = makeHttpDecide({
			baseUrl: "https://svc.example",
			model: "m",
			token: TOKEN,
			fetchFn,
			sleep: async (ms) => {
				clock += ms;
			},
			nowMs: () => clock,
			random: () => 0,
			rps: 1,
		});
		await decide(req, kase, "old");
		const r = await decide(req, kase, "old"); // paced about 1 s, then a 429 and a 2 s wait
		expect(r.retries).toBe(1);
		expect(clock).toBeGreaterThan(3000);
		expect(r.latencyMs).toBe(30);
	});
	it("takes a Retry-After of 0 as at least the minimum wait", async () => {
		expect(retryAfterMs("0", 0)).toBe(RETRY_AFTER_MIN_MS);
		const f = fake([status(429, "", { "retry-after": "0" }), ok()]);
		await f.decide()(req, kase, "old");
		expect(f.sleeps.filter((s) => s >= 100)).toEqual([RETRY_AFTER_MIN_MS]);
	});
	it("pauses every worker when one gets a 429", async () => {
		let clock = 1_000_000;
		const waits: number[] = [];
		const release: Array<() => void> = [];
		let open = false;
		const answers = [status(429, "", { "retry-after": "10" }), ok(), ok()];
		let n = 0;
		const fetchFn = (async () => answers[n++].clone()) as unknown as typeof fetch;
		const d = makeHttpDecide({
			baseUrl: "https://svc.example",
			model: "m",
			token: TOKEN,
			fetchFn,
			// The clock stays still and each wait is held until released, then waits pass at once.
			sleep: (ms) => {
				waits.push(ms);
				return open ? Promise.resolve() : new Promise<void>((r) => release.push(r));
			},
			nowMs: () => clock,
			random: () => 0,
			rps: 1000,
		});
		const a = d(req, kase, "old");
		await vi.waitFor(() => expect(waits).toEqual([10_000]));
		const b = d(req, kase, "old"); // a second worker starts while the first waits
		await vi.waitFor(() => expect(waits).toEqual([10_000, 10_000]));
		clock += 10_000;
		open = true;
		release.forEach((r) => r());
		expect((await a).probability).toBe(0.9);
		expect((await b).probability).toBe(0.9);
	});
	it("caps the rate across calls", async () => {
		const f = fake([ok()]);
		const d = f.decide({ rps: 2, frozen: true });
		await Promise.all([d(req, kase, "old"), d(req, kase, "old"), d(req, kase, "old")]);
		expect(f.sleeps).toEqual([500, 1000]);
	});
	it("posts to /v1/decisions once, whichever form of the base URL was given", async () => {
		const f = fake([ok()]);
		await f.decide()(req, kase, "old");
		expect(f.calls[0].url).toBe("https://svc.example/v1/decisions");
		expect(f.calls[0].auth).toBe(`Bearer ${TOKEN}`);
	});
});

describe("capture of an error", () => {
	it("keeps the status and the body, redacted and cut to 500 characters", async () => {
		const body = `bad request for sk-live_ABC123 with Bearer ${TOKEN} and ${TOKEN} ${"x".repeat(900)}`;
		const f = fake([status(400, body)]);
		const r = await f.decide()(req, kase, "new");
		expect(r.httpStatus).toBe(400);
		expect(r.errorBody).not.toContain("sk-live");
		expect(r.errorBody).not.toContain(TOKEN);
		expect(r.errorBody).toContain("Bearer [redacted]");
		expect(r.errorBody?.length).toBeLessThanOrEqual(ERROR_BODY_MAX + 1);
	});
	it("redacts the token in its JSON-escaped, URL-encoded and slash-escaped forms", () => {
		const token = "ab/cd+ef=gh/ij";
		const body = [
			JSON.stringify(token).slice(1, -1),
			encodeURIComponent(token),
			token.replace(/\//g, "\\/"),
			token,
		].join(" | ");
		expect(redactBody(body, token)).toBe("[redacted] | [redacted] | [redacted] | [redacted]");
	});
	it("redacts before cutting, so a token on the boundary is not half kept", () => {
		const text = `${"y".repeat(495)} sk-abcdefghij`;
		expect(redactBody(text)).not.toMatch(/sk-/);
	});
	it("reaches the JSON results and the Markdown", async () => {
		const f = fake([status(400, 'invalid "s3://bucket" for Bearer zzz')]);
		const only = [loadEvalCases().find(notRuleSettled) as EvalCase];
		const results = await runEval({ cases: only, decide: f.decide() });
		expect(results.every((x) => x.httpStatus === 400 && x.errorBody?.includes("s3://"))).toBe(true);
		const summary = buildSummary("m", results, 0.8);
		expect(summary.errorCases).toHaveLength(2);
		expect(summary.errorCases[0].body).toBe('invalid "s3://bucket" for Bearer [redacted]');
		const md = toMarkdown(summary);
		expect(md).toContain("## Errors");
		expect(md).toContain("| 400 |");
		expect(md).not.toContain("zzz");
		expect(JSON.stringify(results)).not.toContain("zzz");
	});
	it("counts retries in the summary", async () => {
		const f = fake([status(429, "", { "retry-after": "1" }), ok(0.9)]);
		const only = [loadEvalCases().find(notRuleSettled) as EvalCase];
		const results = await runEval({ cases: only, decide: f.decide(), concurrency: 1 });
		const summary = buildSummary("m", results, 0.8);
		expect(summary.byFrame.all.reduce((n, a) => n + a.retries, 0)).toBe(1);
		expect(toMarkdown(summary)).toContain("Retries (HTTP 429)");
	});
});

describe("the command line", () => {
	it("strips a trailing /v1 or /v1/", () => {
		for (const u of [
			"https://h.example",
			"https://h.example/",
			"https://h.example/v1",
			"https://h.example/v1/",
		]) {
			expect(normalizeBaseUrl(u)).toBe("https://h.example");
		}
		expect(normalizeBaseUrl("https://h.example/api/v1")).toBe("https://h.example/api");
	});
	it("skips a leading --", () => {
		const a = parseCliArgs(["--", "--list", "--frame", "chat"]);
		expect(a.flags.has("list")).toBe(true);
		expect(a.values.frame).toBe("chat");
		expect(parseCliArgs(["script.ts", "--", "--rps", "0.5"]).values.rps).toBe("0.5");
		expect(parseCliArgs(["--list"]).flags.has("list")).toBe(true);
	});
	it("rejects an unknown flag and a missing value, and checks --rps", () => {
		expect(() => parseCliArgs(["--", "--rpz", "2"])).toThrow(/Unknown option --rpz/);
		expect(() => parseCliArgs(["--model"])).toThrow(/needs a value/);
		expect(positiveNumber("rps", undefined, 2)).toBe(2);
		expect(positiveNumber("rps", "0.5", 2)).toBe(0.5);
		expect(() => positiveNumber("rps", "0", 2)).toThrow(/--rps/);
		expect(() => positiveNumber("rps", "fast", 2)).toThrow(/--rps/);
	});
});

describe("sets, arms and policies", () => {
	const files: Record<string, string> = { "a.txt": " Policy A.\n", "empty.txt": " \n" };
	const read = (path: string) => {
		if (!(path in files)) throw new Error("ENOENT");
		return files[path];
	};
	it("reads the new flags, --policy repeatable", () => {
		const v = parseCliArgs(["--policy", "a=1", "--policy", "b=2", "--set", "asked"]).values;
		expect(v.policy).toBe("a=1,b=2");
		expect(v.set).toBe("asked");
		expect(parseCliArgs(["--arms", "new", "--max-tokens", "5"]).values["max-tokens"]).toBe("5");
	});
	it("takes a comma list of known sets, context by default", () => {
		expect(parseSets(undefined)).toEqual(["context"]);
		expect(parseSets("context,asked")).toEqual(["context", "asked"]);
		expect(parseSets("gaps")).toEqual(["gaps"]);
		expect(parseIds(undefined)).toBeUndefined();
		expect(parseIds("a,b")).toEqual(["a", "b"]);
		expect(parseCliArgs(["--ids", "a,b"]).values.ids).toBe("a,b");
		expect(() => parseSets("nope")).toThrow(/Unknown case set/);
		expect(() => parseSets("asked,asked")).toThrow(/twice/);
	});
	it("takes the arms in order with their policy files", () => {
		expect(parseArms(undefined, undefined, read)).toEqual({ arms: ["old", "new"], policies: {} });
		expect(parseArms("new,strict", undefined, read).arms).toEqual(["new", "strict"]);
		expect(parseArms("new,a", "a=a.txt", read)).toEqual({
			arms: ["new", "a"],
			policies: { a: "Policy A." },
		});
	});
	it.each([
		["new,x", undefined, /Unknown arm "x"/],
		["new", "a=a.txt", /not used/],
		["new,a", "a=missing.txt", /Cannot read/],
		["new,a", "a=empty.txt", /empty/],
		["new,new", undefined, /twice/],
		["new,a", "a=a.txt,a=a.txt", /twice/],
		["new", "new=a.txt", /redefine/],
		["strict", "strict=a.txt", /redefine/],
		["new,a", "a", /NAME=FILE/],
		["new,a|b", undefined, /Bad arm name/],
	])("refuses --arms %s --policy %s", (arms, policy, message) => {
		expect(() => parseArms(arms, policy, read)).toThrow(message);
	});
	it("names the output after the sets and arms unless they are the default", () => {
		expect(outputStem("a/b", ["context"], ["old", "new"])).toBe("reviewer-context-a_b");
		expect(outputStem("m", ["context"], ["old", "new"], ["x", "y"])).toBe(
			"reviewer-context-m-2-named"
		);
		expect(outputStem("m", ["asked", "held-out"], ["new", "a"])).toBe(
			"reviewer-context-m-asked+held-out-new+a"
		);
	});
});
