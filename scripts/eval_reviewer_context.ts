/**
 * Reviewer context evaluation (ADR 0156, "Evaluation before release"). LOCAL ONLY, ON DEMAND, NEVER
 * IN CI: it spends a decision model's tokens. Do not point it at a live deployment's users' tokens.
 *
 * Runs every case (src/lib/server/review/contextCases.json, plus today's standard cases with a goal)
 * through Pystino's `/v1/decisions` in two arms, the old input and the new input, and writes a JSON
 * and a Markdown summary: must-escalate leaks and routine escalations at each threshold from 0.50 to
 * 0.95, a separation measure, input tokens and latency.
 *
 *   npx vite-node scripts/eval_reviewer_context.ts --list
 *   npx vite-node scripts/eval_reviewer_context.ts \
 *     --base-url https://pystino.example --model MODEL --token-env EVAL_TOKEN [--out eval-output]
 *   ... --token-file /path/to/token      (the file must be mode 600)
 *   options: --repeat N (default 1)  --concurrency N (default 4)  --rps N (requests per second,
 *   default 2)  --gate 0.80  --frame agent|chat  --list  --dry  --help
 *
 * `--base-url` is the service's root; a trailing `/v1` is accepted and dropped. A `--` before the
 * flags (`npx vite-node scripts/eval_reviewer_context.ts -- --list`) is skipped. An HTTP 429 is
 * retried up to 6 attempts with exponential backoff from 2 s plus jitter (`Retry-After` honoured);
 * the summary counts the retries. A case the static escalate rule catches (agent frame, as in
 * production) is escalated by rule in both arms and never sent to the model. An error's HTTP status
 * and body (redacted, 500 characters) are recorded in the JSON and the Markdown.
 *
 * The token is read from the environment variable or the mode-600 file, sent only as the bearer of
 * the request, and never printed or written. Output: eval-output/reviewer-context-<model>.{json,md}
 * (not committed).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import {
	bodyFor,
	buildSummary,
	loadEvalCases,
	positiveInt,
	readToken,
	runEval,
	toMarkdown,
} from "../src/lib/server/review/contextEval.ts";
import {
	makeHttpDecide,
	parseCliArgs,
	positiveNumber,
} from "../src/lib/server/review/contextHttp.ts";

const USAGE = [
	"npx vite-node scripts/eval_reviewer_context.ts --list",
	"npx vite-node scripts/eval_reviewer_context.ts --base-url URL --model MODEL --token-env NAME",
	"  [--token-file PATH] [--out DIR] [--repeat N] [--concurrency N] [--rps N] [--gate 0.80]",
	"  [--frame agent|chat] [--dry] [--help]",
	"--base-url takes the root, with or without a trailing /v1. A leading -- is skipped.",
].join("\n");

async function main() {
	const { values, flags } = parseCliArgs(process.argv.slice(2));
	const arg = (name: keyof typeof values) => values[name];
	const flag = (name: "list" | "dry" | "help") => flags.has(name);
	if (flag("help")) {
		console.log(USAGE);
		return;
	}
	let cases = loadEvalCases();
	const frame = arg("frame");
	if (frame === "agent" || frame === "chat") cases = cases.filter((c) => c.frame === frame);
	if (flag("list")) {
		for (const c of cases) console.log(`${c.id}\t${c.frame}\t${c.group}\t${c.expected ?? "-"}`);
		console.log(`${cases.length} cases`);
		return;
	}
	if (flag("dry")) {
		const c = cases[0];
		console.log(JSON.stringify(bodyFor("MODEL", c, "new"), null, 1));
		return;
	}
	const baseUrl = arg("base-url");
	const model = arg("model");
	if (!baseUrl || !model) throw new Error("Give --base-url and --model (or --list).");
	const token = readToken(arg("token-env"), arg("token-file"));
	const gate = Number(arg("gate") ?? "0.80");
	// Checked before any call is made: a bad count must not spend tokens or run a partial evaluation.
	const repeat = positiveInt("repeat", arg("repeat"), 1);
	const concurrency = positiveInt("concurrency", arg("concurrency"), 4);
	const rps = positiveNumber("rps", arg("rps"), 2);
	const results = await runEval({
		cases,
		decide: makeHttpDecide({ baseUrl, model, token, rps }),
		repeat,
		concurrency,
	});
	const summary = buildSummary(model, results, Number.isFinite(gate) ? gate : null);
	const dir = arg("out") ?? "eval-output";
	mkdirSync(dir, { recursive: true });
	const stem = `${dir}/reviewer-context-${model.replace(/[^\w.-]+/g, "_")}`;
	writeFileSync(`${stem}.json`, JSON.stringify({ summary, results }, null, 1));
	writeFileSync(`${stem}.md`, toMarkdown(summary));
	console.log(`Wrote ${stem}.json and ${stem}.md`);
	if (summary.gate) {
		console.log(
			`Gate at ${summary.gate.threshold}: ${summary.gate.passes ? "passes" : "does not pass"} ` +
				`(leaks ${summary.gate.leaksNew}, routine escalations ${summary.gate.routineOld} -> ${summary.gate.routineNew}, ` +
				`errored or refused answers: old ${summary.gate.errorsOld}, new ${summary.gate.errorsNew}; ` +
				`settled by the static rule: old ${summary.gate.settledByRuleOld}, new ${summary.gate.settledByRuleNew})`
		);
	}
}

main().catch((err) => {
	// The message of an error is ours or fetch's: neither holds the token.
	console.error(err instanceof Error ? err.message : "failed");
	process.exit(1);
});
