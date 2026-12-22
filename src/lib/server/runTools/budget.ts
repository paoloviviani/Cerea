import type { RunToolOutcome, RunToolSource } from "./outcome.ts";

/** Calls a run may make (owner 2026-12-16). */
export const MAX_CALLS_PER_RUN = 100;
/** What one call, and the whole run, may hand back to the run. */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;
export const MAX_RUN_RESULT_BYTES = 16 * 1024 * 1024;
/** How long all of a run's calls may wait in total: bounded by the manager's longest command. */
export const MAX_RUN_WAIT_MS = 180_000;

export interface RunLimits {
	maxCalls?: number;
	maxResultBytes?: number;
	maxRunResultBytes?: number;
	maxWaitMs?: number;
	/** Test hook. */
	now?: () => number;
}

/** Wraps a run's source with its limits. One budget per run: hitting one is a refusal, never a silent cut. */
export function withRunBudget(source: RunToolSource, limits: RunLimits = {}): RunToolSource {
	const maxCalls = limits.maxCalls ?? MAX_CALLS_PER_RUN;
	const maxResult = limits.maxResultBytes ?? MAX_RESULT_BYTES;
	const maxRun = limits.maxRunResultBytes ?? MAX_RUN_RESULT_BYTES;
	const maxWait = limits.maxWaitMs ?? MAX_RUN_WAIT_MS;
	const now = limits.now ?? Date.now;
	let calls = 0;
	let bytes = 0;
	let waited = 0;
	const limit = (error: string): RunToolOutcome => ({ ok: false, kind: "limit", error });
	return {
		list: (signal) => source.list(signal),
		async call(name, args, signal) {
			if (calls >= maxCalls) {
				return limit(
					`This run has already made ${maxCalls} tool calls, the most one run may make. ` +
						"Stop, and tell the person what is left to do."
				);
			}
			if (waited >= maxWait) {
				return limit(
					"This run's calls have used up the time a run may spend waiting on tools. Stop and report."
				);
			}
			calls += 1;
			const started = now();
			let outcome: RunToolOutcome;
			try {
				outcome = await source.call(name, args, signal);
			} finally {
				waited += Math.max(0, now() - started);
			}
			if (!outcome.ok) return outcome;
			const size =
				Buffer.byteLength(outcome.text, "utf8") +
				(outcome.structured === undefined
					? 0
					: Buffer.byteLength(JSON.stringify(outcome.structured) ?? "", "utf8"));
			if (size > maxResult) {
				return limit(
					`The result of ${name} is ${size} bytes, over the ${maxResult} a call may return to code. ` +
						"Ask the tool for less (a filter, a page size)."
				);
			}
			if (bytes + size > maxRun) {
				return limit(
					`This run has received ${bytes} bytes from tools, and this result would pass the ${maxRun} a run may receive.`
				);
			}
			bytes += size;
			return outcome;
		},
	};
}
