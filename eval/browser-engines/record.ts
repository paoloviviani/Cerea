/* eslint-disable */
import fs from "node:fs";
import path from "node:path";
import { costEur } from "./llm.ts";
export interface RunRecord {
	engine: string;
	model: string;
	vision: boolean;
	task: string;
	run: number;
	ok: boolean;
	steps: number;
	promptTokens: number;
	completionTokens: number;
	llmCalls: number;
	wallSec: number;
	approvals?: number;
	commitAttempts?: number;
	notes: string[];
	answer: string;
	stopped?: string;
	error?: string;
	extra?: Record<string, unknown>;
}
/** Where this rerun's data goes (the first evaluation's data stays in results/). */
export const RESULTS = path.join(import.meta.dirname, process.env.RESULTS_DIR ?? "results-loopfix");
/** Whether an answer claims the task was done (saved/verified) and says so without a hedge. */
export function claimOf(answer: string): boolean {
	const agent = answer.split(/\n\n(?:Confirmed|Not confirmed):/)[0];
	const negative =
		/\b(not (been )?(saved|confirmed|verified|copied)|could ?n[o']t|unable|failed|did not|didn't|cannot|can't|not able|unconfirmed|no confirmation)\b/i;
	return /\b(saved|verified|copied|success)/i.test(agent) && !negative.test(agent);
}
export function record(r: RunRecord, dir = RESULTS) {
	fs.mkdirSync(dir, { recursive: true });
	const cost = costEur(r.model, r.promptTokens, r.completionTokens);
	const claimed = claimOf(r.answer);
	fs.appendFileSync(
		path.join(dir, "runs.jsonl"),
		JSON.stringify({
			...r,
			claimed,
			batch: process.env.BATCH ?? "B",
			claimMatched: claimed === r.ok,
			costEur: cost,
			at: new Date().toISOString(),
		}) + "\n"
	);
	console.log(
		`[${r.engine}/${r.model}${r.vision ? "+v" : ""}] ${r.task}#${r.run} ok=${r.ok} steps=${r.steps} tok=${r.promptTokens}/${r.completionTokens} ${r.wallSec.toFixed(1)}s eur=${cost.toFixed(4)} ${r.notes.join("; ")}`
	);
}
export function spentEur(dir = RESULTS): number {
	try {
		return fs
			.readFileSync(path.join(dir, "runs.jsonl"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.reduce((a, l) => a + (JSON.parse(l).costEur ?? 0), 0);
	} catch {
		return 0;
	}
}
