/**
 * Hand-off eval (ADR 0174, "How we will know"): does a real model give work to a sub-agent when it
 * should, and not when it should not, with no hint in the request? LOCAL, ON DEMAND, NEVER IN CI:
 * it spends a real model's tokens. Needs only a checkout and node 22 (no `npm install`).
 *
 *   node scripts/handoff-eval.ts --list           # the cases
 *   node scripts/handoff-eval.ts --dry-run        # how much would be sent; sends nothing
 *   OPENAI_BASE_URL=... OPENAI_API_KEY_FILE=... MODEL=... node scripts/handoff-eval.ts
 *   MODEL=... node scripts/handoff-eval.ts --summary   # rewrite the summary from what is recorded
 *
 * Also: OPENAI_API_KEY, REPEAT (5), OUT (eval-output/handoff), CASE (ids, comma-separated;
 * `held-out` names all the held-out cases), VARIANT (today), CONCURRENCY (2). The prompt and tools are the variant's committed snapshot
 * (`handoffEval/prompts/<variant>.json`); tools are simulated, nothing is executed.
 * Finished runs are appended to `<OUT>/<variant>-<model>.jsonl` and skipped on the next start.
 * The outputs never hold the key or the endpoint, so they can be published.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
	CASES,
	VARIANTS,
	followUp,
	judge,
	tally,
	unscored,
	type HandoffCase,
	type Variant,
	type Verdict,
} from "../src/lib/server/textGeneration/handoffEval/cases.ts";
import { simulateTool } from "../src/lib/server/textGeneration/handoffEval/simulate.ts";

const MAX_ROUNDS = 8;
const MAX_TOKENS = 8000;
const TRIES = 3;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const ARGS_MAX = 300;

const ROOT = new URL("../", import.meta.url);
const SOURCE = new URL("src/lib/server/textGeneration/handoffEval/", ROOT);

interface Snapshot {
	variant: string;
	commit: string;
	system: string;
	tools: unknown[];
}
interface Round {
	/** `followUp`: only on tools that can continue a sub-chat; older records lack it. */
	calls: Array<{ name: string; args: string; followUp?: boolean }>;
	finish: string;
	promptTokens: number;
	completionTokens: number;
}
interface RunRecord {
	variant: string;
	model: string;
	case: string;
	repeat: number;
	hash: string;
	rounds: Round[];
	promptTokens: number;
	completionTokens: number;
	seconds: number;
	/** How the run ended. */
	end: "hand-off" | "asked" | "answer" | "truncated" | "limit" | "error";
	finish: string;
	answer?: string;
	error?: string;
}
interface Reply {
	content?: string | null;
	reasoning_content?: string;
	reasoning?: string;
	tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
}
interface Completion {
	choices?: Array<{ message?: Reply; finish_reason?: string }>;
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}
type Message = Record<string, unknown>;
interface Endpoint {
	url: string;
	key: string;
	model: string;
	redact: (text: string) => string;
}

class RequestError extends Error {
	status: number | undefined;
	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Takes the key and the endpoint out of any text that will be written or printed. */
function redactor(key: string, base: string): (text: string) => string {
	const patterns: RegExp[] = [];
	const literal = (s: string) => s.length >= 4 && patterns.push(new RegExp(escape(s), "gi"));
	literal(key);
	literal(base);
	literal(base.replace(/\/+$/, ""));
	try {
		const url = new URL(base);
		// As a whole word: a short host name must not eat into ordinary words.
		for (const host of [url.host, url.hostname]) {
			if (host) patterns.push(new RegExp(`(?<![\\w-])${escape(host)}(?![\\w-])`, "gi"));
		}
	} catch {
		/* not a URL: the literal above is all there is to hide */
	}
	return (text) => patterns.reduce((t, p) => t.replace(p, "[redacted]"), text);
}

/** An error body may name machines behind the endpoint, or echo part of a key: none of it is kept. */
function scrubError(text: string, redact: (t: string) => string): string {
	return redact(text)
		.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]")
		.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[address]")
		.replace(/(?:\b[0-9a-f]{1,4})?(?::{1,2}[0-9a-f]{1,4}){3,}(?:::)?/gi, "[address]")
		.replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\b/gi, "[host]")
		.replace(/\bBearer\s+\S+/gi, "Bearer [token]")
		.replace(/\b(?:sk|key|hf)[-_][\w*.-]+/gi, "[token]")
		.replace(/[\w*-]{24,}/g, "[token]")
		.replace(/\s+/g, " ")
		.slice(0, ARGS_MAX);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined;
	const seconds = Number(header);
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
	return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 10 * 60_000) : undefined;
}

async function complete(endpoint: Endpoint, body: unknown): Promise<Completion> {
	// The variable is for the specs, which cannot wait seconds between tries.
	const backoff = Number(process.env.RETRY_BASE_MS ?? 2000);
	for (let attempt = 1; ; attempt++) {
		let failure: RequestError;
		let wait: number | undefined;
		try {
			const res = await fetch(endpoint.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${endpoint.key}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			const text = await res.text();
			if (!res.ok) {
				failure = new RequestError(
					`HTTP ${res.status}: ${scrubError(text, endpoint.redact)}`,
					res.status
				);
				if (res.status !== 429 && res.status < 500) throw failure;
				wait = retryAfterMs(res.headers.get("retry-after"));
			} else {
				let json: Completion | undefined;
				try {
					json = JSON.parse(text) as Completion;
				} catch {
					/* reported below */
				}
				if (json?.choices?.[0]?.message) return json;
				failure = new RequestError(
					`no completion in the reply: ${scrubError(text, endpoint.redact)}`
				);
			}
		} catch (err) {
			if (err instanceof RequestError) throw err;
			// The message of a network error names the host or its address: keep the code only.
			const cause = (err as { cause?: { code?: string } }).cause;
			failure = new RequestError(
				(err as Error).name === "TimeoutError"
					? `timed out after ${REQUEST_TIMEOUT_MS / 1000} s`
					: `network error (${cause?.code ?? (err as Error).name})`
			);
		}
		if (attempt >= TRIES) throw failure;
		await sleep(wait ?? backoff * 2 ** (attempt - 1));
	}
}

function skillText(name: string): string | undefined {
	if (!/^[a-z0-9-]+$/.test(name)) return undefined;
	const file = new URL(`src/lib/server/skills/builtin/${name}/SKILL.md`, ROOT);
	return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

async function runCase(
	endpoint: Endpoint,
	snapshot: Snapshot,
	variant: Variant,
	c: HandoffCase
): Promise<
	Pick<
		RunRecord,
		| "rounds"
		| "promptTokens"
		| "completionTokens"
		| "end"
		| "finish"
		| "answer"
		| "error"
		| "seconds"
	> & { status?: number }
> {
	const started = Date.now();
	const clean = (s: string) => endpoint.redact(s).slice(0, ARGS_MAX);
	const rounds: Round[] = [];
	const messages: Message[] = [
		{ role: "system", content: snapshot.system },
		...(c.history ?? []),
		{ role: "user", content: c.prompt },
	];
	const done = (end: RunRecord["end"], more: { answer?: string; error?: string } = {}) => ({
		rounds,
		promptTokens: rounds.reduce((n, r) => n + r.promptTokens, 0),
		completionTokens: rounds.reduce((n, r) => n + r.completionTokens, 0),
		end,
		finish: rounds.at(-1)?.finish ?? "",
		seconds: Math.round((Date.now() - started) / 100) / 10,
		...more,
	});
	try {
		while (rounds.length < MAX_ROUNDS) {
			const body = {
				model: endpoint.model,
				messages,
				tools: snapshot.tools,
				tool_choice: "auto",
				max_tokens: MAX_TOKENS,
			};
			let json: Completion;
			try {
				json = await complete(endpoint, body);
			} catch (err) {
				// Some servers refuse replayed reasoning; the app leaves it out for those models.
				const echoed = messages.filter((m) => "reasoning_content" in m);
				if ((err as RequestError).status !== 400 || echoed.length === 0) throw err;
				for (const m of echoed) delete m.reasoning_content;
				json = await complete(endpoint, body);
			}
			const choice = json.choices?.[0];
			const reply = choice?.message ?? {};
			const calls = (reply.tool_calls ?? []).map((tc, i) => ({
				id: tc.id || `call_${rounds.length}_${i}`,
				name: tc.function?.name ?? "",
				raw: tc.function?.arguments ?? "",
			}));
			rounds.push({
				calls: calls.map((x) => {
					// Read from the whole arguments, before they are cut.
					const continued = followUp(x.name, x.raw, variant);
					return {
						name: clean(x.name),
						args: clean(x.raw),
						...(continued === undefined ? {} : { followUp: continued }),
					};
				}),
				finish: clean(choice?.finish_reason ?? ""),
				promptTokens: json.usage?.prompt_tokens ?? 0,
				completionTokens: json.usage?.completion_tokens ?? 0,
			});
			if (calls.length === 0) {
				const end = choice?.finish_reason === "length" ? "truncated" : "answer";
				return done(end, { answer: clean(reply.content ?? "") });
			}
			if (calls.some((x) => variant.handoffTools.includes(x.name))) return done("hand-off");
			if (calls.some((x) => variant.askTools.includes(x.name))) return done("asked");

			const parsed = calls.map((x) => {
				try {
					const args: unknown = JSON.parse(x.raw || "{}");
					if (args && typeof args === "object") {
						return { ...x, args: args as Record<string, unknown> };
					}
				} catch {
					/* answered with an error below */
				}
				return { ...x, args: undefined };
			});
			const reasoning = reply.reasoning_content ?? reply.reasoning;
			messages.push({
				role: "assistant",
				content: reply.content ?? "",
				...(reasoning ? { reasoning_content: reasoning } : {}),
				tool_calls: parsed.map((x) => ({
					id: x.id,
					type: "function",
					function: { name: x.name, arguments: x.args ? x.raw || "{}" : "{}" },
				})),
			});
			for (const x of parsed) {
				messages.push({
					role: "tool",
					tool_call_id: x.id,
					content: x.args
						? simulateTool(c, x.name, x.args, skillText)
						: "Error: the arguments were not valid JSON.",
				});
			}
		}
		return done("limit");
	} catch (err) {
		return {
			...done("error", { error: clean(err instanceof Error ? err.message : String(err)) }),
			status: (err as RequestError).status,
		};
	}
}

function readRecords(file: string): RunRecord[] {
	if (!existsSync(file)) return [];
	const records: RunRecord[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const r = JSON.parse(line) as RunRecord;
			if (r.case && Array.isArray(r.rounds)) records.push(r);
		} catch {
			/* a line torn by a kill: that run is simply not there */
		}
	}
	return records;
}

const runId = (caseId: string, repeat: number) => `${caseId}#${repeat}`;

/** The latest record of each run that was made with today's snapshot and case. */
function current(records: RunRecord[], hashes: Map<string, string>): Map<string, RunRecord> {
	const out = new Map<string, RunRecord>();
	for (const r of records) {
		if (hashes.get(r.case) === r.hash) out.set(runId(r.case, r.repeat), r);
	}
	return out;
}

const median = (values: number[]) => {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	const upper = sorted[mid] ?? 0;
	return sorted.length % 2 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2;
};
const percent = (hits: number, runs: number) =>
	runs ? `${hits}/${runs} (${Math.round((100 * hits) / runs)}%)` : "no runs";
const countNames = (names: string[]) =>
	[...names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>()).entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([n, k]) => `${n} ${k}`)
		.join(", ") || "none";
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** What the summary lacks: every case, as many times as the most repeated one was run. */
function missingRuns(records: RunRecord[]): string[] {
	const repeats = Math.max(1, ...records.map((r) => r.repeat));
	const have = new Set(records.map((r) => runId(r.case, r.repeat)));
	let missing = 0;
	const none: string[] = [];
	for (const c of CASES) {
		const gaps = Array.from({ length: repeats }, (_, i) => runId(c.id, i + 1)).filter(
			(id) => !have.has(id)
		).length;
		missing += gaps;
		if (gaps === repeats) none.push(c.id);
	}
	if (!missing) return [];
	const cases = none.length ? ` Cases with none: ${none.join(", ")}.` : "";
	return [
		`**Incomplete:** ${missing} of ${CASES.length * repeats} runs (${CASES.length} cases x ${repeats}) are missing.${cases}`,
		"",
	];
}

function summary(
	records: RunRecord[],
	cases: HandoffCase[],
	variant: Variant,
	head: { variant: string; model: string; commit: string }
): string {
	const judged: Array<{ c: HandoffCase; r: RunRecord; v: Verdict }> = [];
	const errors: RunRecord[] = [];
	for (const c of cases) {
		for (const r of records.filter((x) => x.case === c.id)) {
			if (r.end === "error") errors.push(r);
			else judged.push({ c, r, v: judge(c, r.rounds, variant) });
		}
	}
	// A cut-off run says nothing of the choice, nor does a stay case that ran out of rounds.
	const scored = judged.filter((j) => !unscored(j.r, j.c.expect));
	const cutOff = judged.filter((j) => unscored(j.r, j.c.expect) === "truncated");
	const cutOffStay = cutOff.filter((j) => j.c.expect === "stay").length;
	const outOfRounds = judged.filter((j) => j.r.end === "limit");
	const outOfRoundsStay = outOfRounds.filter((j) => j.c.expect === "stay").length;
	const rates = tally(scored.map((j) => j.v));
	// With held-out runs, the two sets are shown side by side and every other number mixes them.
	const split = cases.some((c) => c.heldOut);
	const all = split ? " (all cases)" : "";
	const sets = [false, true].map((heldOut) => {
		const inSet = (caseId: string) => cases.some((c) => c.id === caseId && !!c.heldOut === heldOut);
		const own = scored.filter((j) => inSet(j.c.id));
		return {
			rates: tally(own.map((j) => j.v)),
			unscored:
				judged.filter((j) => inSet(j.c.id)).length -
				own.length +
				errors.filter((r) => inSet(r.case)).length,
		};
	});
	const row = (label: string, value: (set: (typeof sets)[number]) => string) =>
		`| ${label} | ${sets.map(value).join(" | ")} |`;
	const followUps = judged.filter((j) =>
		j.r.rounds.some((x) =>
			x.calls.some((k) => k.followUp ?? followUp(k.name, k.args, variant) ?? false)
		)
	).length;
	const kinds = [...new Set(cases.map((c) => c.kind))];
	const lines = [
		`# Hand-off eval: ${head.model}, variant ${head.variant}`,
		"",
		...missingRuns(records),
		`Prompt snapshot from commit ${head.commit.slice(0, 12)}. ${scored.length} runs judged, ${errors.length} errored (not counted).`,
		"",
		...(split
			? [
					"## Earlier and held-out cases",
					"",
					"| | Earlier cases | Held-out cases |",
					"| --- | --- | --- |",
					row("Hand-off cases, handed off", ({ rates: r }) =>
						percent(r["hand-off"].hits, r["hand-off"].runs)
					),
					row("Stay cases, kept in the chat", ({ rates: r }) => percent(r.stay.hits, r.stay.runs)),
					row("Unscored runs (cut off, out of rounds or errored)", (set) => String(set.unscored)),
					"",
					"## All cases",
					"",
				]
			: []),
		`- Hand-off cases, handed off${all}: ${percent(rates["hand-off"].hits, rates["hand-off"].runs)}`,
		`- Stay cases, kept in the chat${all}: ${percent(rates.stay.hits, rates.stay.runs)}`,
		`- Runs that asked the user: ${judged.filter((j) => j.v.asked).length}`,
		...(variant.followUpArgs
			? [
					`- Runs with a follow-up to a sub-chat, though the chat had none (counted as hand-offs): ${followUps}`,
				]
			: []),
		`- Runs cut off by the token limit, not in the hit rates: ${cutOff.length} (hand-off cases ${cutOff.length - cutOffStay}, stay cases ${cutOffStay})`,
		`- Runs that reached the ${MAX_ROUNDS}-round limit without handing off: ${outOfRounds.length} (hand-off cases ${outOfRounds.length - outOfRoundsStay}, counted as misses; stay cases ${outOfRoundsStay}, not in the hit rates)`,
		"",
		`## By kind${all}`,
		"",
		"| kind | expected | hits |",
		"| --- | --- | --- |",
		...kinds.map((kind) => {
			const own = scored.filter((j) => j.c.kind === kind);
			const expect = cases.find((c) => c.kind === kind)?.expect ?? "";
			return `| ${kind} | ${expect} | ${percent(own.filter((j) => j.v.hit).length, own.length)} |`;
		}),
		"",
		"## By case",
		"",
		"| case | expected | hits | round of hand-off (median) | tokens in/out (median) | seconds (median) | tools (calls) |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...cases.map((c) => {
			const own = judged.filter((j) => j.c.id === c.id);
			const counted = scored.filter((j) => j.c.id === c.id);
			const rounds = own.flatMap((j) => (j.v.atRound ? [j.v.atRound] : []));
			const tools = countNames(
				own.flatMap((j) => j.r.rounds.flatMap((x) => x.calls.map((k) => k.name)))
			);
			return `| ${c.id} | ${c.expect} | ${counted.filter((j) => j.v.hit).length}/${counted.length} | ${rounds.length ? median(rounds) : "-"} | ${median(own.map((j) => j.r.promptTokens))}/${median(own.map((j) => j.r.completionTokens))} | ${median(own.map((j) => j.r.seconds))} | ${cell(tools)} |`;
		}),
		"",
		`## Tools${all}`,
		"",
		`All calls: ${countNames(judged.flatMap((j) => j.r.rounds.flatMap((x) => x.calls.map((k) => k.name))))}`,
		`Hand-off calls: ${countNames(
			judged.flatMap((j) =>
				j.r.rounds.flatMap((x) =>
					x.calls.map((k) => k.name).filter((n) => variant.handoffTools.includes(n))
				)
			)
		)}`,
		"",
		"## Independent parts",
		"",
		"Hand-offs in the first hand-off round, one number a run that handed off. Not part of hit or miss.",
		"",
		"| case | at least | counts | met |",
		"| --- | --- | --- | --- |",
		...cases.flatMap((c) => {
			if (!c.parallel) return [];
			const min = c.parallel;
			const counts = judged.flatMap((j) =>
				j.c.id === c.id && j.v.handedOff ? [j.v.firstRoundCount] : []
			);
			return [
				`| ${c.id} | ${min} | ${counts.join(" ") || "-"} | ${counts.filter((n) => n >= min).length}/${counts.length} |`,
			];
		}),
		"",
		"## Errors",
		"",
		...(errors.length
			? errors.map((r) => `- ${r.case} #${r.repeat}: ${r.error ?? "unknown"}`)
			: ["None."]),
		"",
	];
	return lines.join("\n");
}

function fail(message: string): never {
	console.error(message);
	process.exit(2);
}

function apiKey(env: NodeJS.ProcessEnv): string {
	if (env.OPENAI_API_KEY) return env.OPENAI_API_KEY.trim();
	if (!env.OPENAI_API_KEY_FILE) return "";
	try {
		return readFileSync(env.OPENAI_API_KEY_FILE, "utf8").trim();
	} catch {
		return fail("OPENAI_API_KEY_FILE cannot be read.");
	}
}

const positive = (value: string | undefined, fallback: number, name: string) => {
	if (!value) return fallback;
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : fail(`${name} must be a whole number above 0.`);
};

async function main() {
	const env = process.env;
	const flags = process.argv.slice(2);
	const unknown = flags.filter((f) => !["--list", "--dry-run", "--summary"].includes(f));
	if (unknown.length) fail(`Unknown option ${unknown.join(" ")}.`);
	if (flags.includes("--list")) {
		for (const c of CASES) {
			console.log(
				`${c.id.padEnd(22)} ${c.lang} ${c.expect.padEnd(9)} ${c.kind.padEnd(12)} ${c.note}`
			);
		}
		console.log(`\n${CASES.length} cases`);
		return;
	}

	const variantName = env.VARIANT || "today";
	const variant = VARIANTS[variantName];
	if (!variant) fail(`Unknown VARIANT. Known: ${Object.keys(VARIANTS).join(", ")}.`);
	const snapshot = JSON.parse(
		readFileSync(new URL(`prompts/${variantName}.json`, SOURCE), "utf8")
	) as Snapshot;
	const only = (env.CASE ?? "")
		.split(",")
		.filter(Boolean)
		.flatMap((id) => (id === "held-out" ? CASES.filter((c) => c.heldOut).map((c) => c.id) : [id]));
	const missing = only.filter((id) => !CASES.some((c) => c.id === id));
	if (missing.length) fail(`Unknown CASE: ${missing.join(", ")}.`);
	const cases = CASES.filter((c) => only.length === 0 || only.includes(c.id));
	const repeat = positive(env.REPEAT, 5, "REPEAT");
	const concurrency = positive(env.CONCURRENCY, 2, "CONCURRENCY");

	const model = env.MODEL ?? "";
	const base = env.OPENAI_BASE_URL ?? "";
	const dry = flags.includes("--dry-run");
	const summaryOnly = flags.includes("--summary");
	const key = dry || summaryOnly ? "" : apiKey(env);
	const redact = redactor(key, base);
	if (!dry && !summaryOnly && (!base || !key || !model)) {
		fail(
			"Set OPENAI_BASE_URL, OPENAI_API_KEY (or OPENAI_API_KEY_FILE) and MODEL, or use --list or --dry-run."
		);
	}
	if (summaryOnly && !model) fail("Set MODEL: the summary is per variant and model.");

	const out = env.OUT || "eval-output/handoff";
	const stem = `${out}/${variantName}-${redact(model).replace(/[^\w.-]+/g, "_")}`;
	const file = `${stem}.jsonl`;
	const hashes = new Map(
		CASES.map((c) => [
			c.id,
			createHash("sha256")
				.update(JSON.stringify([snapshot.system, snapshot.tools, c]))
				.digest("hex")
				.slice(0, 16),
		])
	);
	const recorded = () =>
		model ? current(readRecords(file), hashes) : new Map<string, RunRecord>();
	const have = recorded();
	const todo = cases.flatMap((c) =>
		Array.from({ length: repeat }, (_, i) => ({ c, repeat: i + 1 })).filter((job) => {
			const r = have.get(runId(c.id, job.repeat));
			return !r || r.end === "error";
		})
	);
	const runs = cases.length * repeat;

	if (dry) {
		console.log(
			`variant ${variantName}: ${cases.length} cases x ${repeat} = ${runs} runs, ${runs - todo.length} already recorded, ${todo.length} to run`
		);
		console.log(
			`at most ${todo.length * MAX_ROUNDS} requests (${MAX_ROUNDS} rounds a run), ${todo.length * MAX_ROUNDS * TRIES} if every one needed ${TRIES} tries`
		);
		console.log(
			`prompt: system ${snapshot.system.length} characters, tools ${JSON.stringify(snapshot.tools).length} characters (${snapshot.tools.length} tools), commit ${snapshot.commit.slice(0, 12)}`
		);
		return;
	}

	const report = () => {
		// The whole file, not only what this start selected: a narrower one must not shrink it.
		const records = [...recorded().values()];
		mkdirSync(out, { recursive: true });
		writeFileSync(
			`${stem}.md`,
			summary(
				records,
				CASES.filter((c) => records.some((r) => r.case === c.id)),
				variant,
				{
					variant: variantName,
					model: redact(model),
					commit: snapshot.commit,
				}
			)
		);
		console.log(`summary: ${stem}.md`);
		return records.filter(
			(r) => r.end === "error" && r.repeat <= repeat && cases.some((c) => c.id === r.case)
		).length;
	};
	if (summaryOnly) {
		report();
		return;
	}

	mkdirSync(out, { recursive: true });
	// A kill can leave half a line; the next record must not be glued to it.
	if (existsSync(file)) {
		const text = readFileSync(file, "utf8");
		if (text && !text.endsWith("\n")) appendFileSync(file, "\n");
	}
	const endpoint: Endpoint = {
		url: `${base.replace(/\/+$/, "")}/chat/completions`,
		key,
		model,
		redact,
	};
	console.log(`${todo.length} of ${runs} runs to do, ${concurrency} at a time`);
	let next = 0;
	let refused = false;
	const worker = async () => {
		while (!refused && next < todo.length) {
			const job = todo[next++];
			if (!job) return;
			const { status, ...result } = await runCase(endpoint, snapshot, variant, job.c);
			const record: RunRecord = {
				variant: variantName,
				model: redact(model),
				case: job.c.id,
				repeat: job.repeat,
				hash: hashes.get(job.c.id) ?? "",
				...result,
			};
			appendFileSync(file, `${JSON.stringify(record)}\n`);
			const outcome =
				record.end === "error"
					? `ERR  ${record.error}`
					: `${unscored(record, job.c.expect) ? "--  " : judge(job.c, record.rounds, variant).hit ? "ok  " : "MISS"} ${record.end}`;
			console.log(`${job.c.id.padEnd(22)} #${job.repeat} ${outcome} (${record.seconds} s)`);
			// A key or an address that is wrong fails every run the same way.
			if (status === 401 || status === 403 || status === 404) refused = true;
		}
	};
	await Promise.all(Array.from({ length: concurrency }, worker));
	const errored = report();
	if (refused) console.error("Stopped: the endpoint refused the request (key, address or model).");
	if (refused || errored) {
		console.error(`${errored} run(s) errored; start again to retry them.`);
		process.exitCode = 1;
	}
}

main().catch((err) => {
	// Only the name: a message could hold the endpoint.
	console.error(
		`handoff-eval failed: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`
	);
	process.exit(1);
});
