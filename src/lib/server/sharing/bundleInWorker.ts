/**
 * Bundle an agent's page in a worker thread, with a hard time limit (ADR 0150 item 3).
 *
 * The page and its files are untrusted text from a machine; parsing and serializing them is
 * synchronous work that a crafted page can stretch to many seconds (a deeply nested 500 KB page
 * blocked the event loop for 10 s). So it never runs on the request thread: it runs here, in a
 * thread that is terminated at `BUNDLE_TIMEOUT_MS`, and the caller falls back to the raw page
 * (served sandboxed, as the panel shows a page it could not bundle). Input is bounded before
 * anything is parsed: a size cap and a nesting-depth cap.
 */
import { Worker } from "node:worker_threads";

import workerSource from "./pageBundle.worker.ts?nodeWorkerSource";
import type { WorkerInput, WorkerOutput } from "./pageBundle.worker";
import { logger } from "#lib/server/logger.ts";

/** The most time the bundling thread gets; then it is terminated. */
export const BUNDLE_TIMEOUT_MS = 5_000;
/** At most this many bundling threads live at once, so a burst of shares cannot starve the process. */
export const MAX_BUNDLE_WORKERS = 3;
/** A call that cannot get a thread within this long gives up and returns null (the raw page is served). */
export const BUNDLE_QUEUE_WAIT_MS = 10_000;
/** Deeper markup than any real page: refused before parsing. */
export const MAX_PAGE_NESTING = 256;
/** The page's own markup, at most (the copy cap of a text file, `AGENT_COPY_TEXT_MAX`). */
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;

const VOID = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"source",
	"track",
	"wbr",
]);

/**
 * The deepest tag nesting of some markup, by one linear scan. A cheap pre-scan that only catches
 * the common case (a plain run of nested tags); markup that hides its nesting from a regex
 * (comments, `<script>` or attribute text, malformed tags) passes it. The worker's time limit is
 * the real guard.
 */
export function nestingDepth(html: string): number {
	let depth = 0;
	let max = 0;
	const tag = /<(\/?)([a-zA-Z][^\s/>]*)[^>]*?(\/?)>/g;
	for (let m = tag.exec(html); m; m = tag.exec(html)) {
		if (m[1]) {
			depth = Math.max(depth - 1, 0);
		} else if (!m[3] && !VOID.has(m[2].toLowerCase())) {
			depth += 1;
			if (depth > max) max = depth;
			if (max > MAX_PAGE_NESTING) return max;
		}
	}
	return max;
}

let live = 0;
const waiting: Array<(release: (() => void) | null) => void> = [];

/** Threads running now (for tests). */
export function liveBundleWorkers(): number {
	return live;
}

/** A free thread slot, or null when none came free within `waitMs`. */
function acquire(waitMs: number): Promise<(() => void) | null> {
	const release = () => {
		live -= 1;
		const next = waiting.shift();
		if (next) {
			live += 1;
			next(release);
		}
	};
	if (live < MAX_BUNDLE_WORKERS) {
		live += 1;
		return Promise.resolve(release);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			const at = waiting.indexOf(grant);
			if (at >= 0) waiting.splice(at, 1);
			resolve(null);
		}, waitMs);
		const grant = (r: (() => void) | null) => {
			clearTimeout(timer);
			resolve(r);
		};
		waiting.push(grant);
	});
}

export interface BundleJob {
	html: string;
	path: string;
	deck: boolean;
	files: Record<string, Uint8Array>;
}

/** The bundled page, or null when it was refused, failed or ran out of time (use the raw page). */
export async function bundleInWorker(
	job: BundleJob,
	timeoutMs = BUNDLE_TIMEOUT_MS,
	queueWaitMs = BUNDLE_QUEUE_WAIT_MS
): Promise<string | null> {
	if (Buffer.byteLength(job.html) > MAX_PAGE_BYTES) return null;
	if (nestingDepth(job.html) > MAX_PAGE_NESTING) {
		logger.warn("[share] an agent page is nested too deeply to bundle");
		return null;
	}
	const release = await acquire(queueWaitMs);
	if (!release) {
		logger.warn("[share] could not bundle an agent page: too many bundlings in progress");
		return null;
	}
	const input: WorkerInput = job;
	return new Promise((resolve) => {
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(workerSource, {
				eval: true,
				workerData: input,
				env: {},
				resourceLimits: { maxOldGenerationSizeMb: 512 },
			});
		} catch (err) {
			release();
			logger.warn(`[share] could not bundle an agent page: ${(err as Error).message}`);
			resolve(null);
			return;
		}
		const done = (html: string | null, why?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// The slot frees once the thread is really gone, so the cap counts live threads.
			void worker
				.terminate()
				.catch(() => {})
				.finally(release);
			if (why) logger.warn(`[share] could not bundle an agent page: ${why}`);
			resolve(html);
		};
		const timer = setTimeout(() => done(null, "timed out"), timeoutMs);
		worker.once("message", (out: WorkerOutput) =>
			done(out.ok ? out.html : null, out.ok ? undefined : out.error)
		);
		worker.once("error", (err) => done(null, err.message));
		worker.once("exit", () => done(null, "the thread ended early"));
	});
}
