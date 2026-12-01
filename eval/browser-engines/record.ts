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
export function record(r: RunRecord, dir = path.join(import.meta.dirname, "results")) {
	fs.mkdirSync(dir, { recursive: true });
	const cost = costEur(r.model, r.promptTokens, r.completionTokens);
	fs.appendFileSync(
		path.join(dir, "runs.jsonl"),
		JSON.stringify({ ...r, costEur: cost, at: new Date().toISOString() }) + "\n"
	);
	console.log(
		`[${r.engine}/${r.model}${r.vision ? "+v" : ""}] ${r.task}#${r.run} ok=${r.ok} steps=${r.steps} tok=${r.promptTokens}/${r.completionTokens} ${r.wallSec.toFixed(1)}s eur=${cost.toFixed(4)} ${r.notes.join("; ")}`
	);
}
export function spentEur(dir = path.join(import.meta.dirname, "results")): number {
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
