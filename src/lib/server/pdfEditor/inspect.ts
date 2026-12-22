/**
 * Whether bytes are a PDF, and whether it is digitally signed or encrypted: what the server checks
 * before it stores a PDF viewer save. The file is untrusted, and pdf.js parses synchronously in
 * Node (its "fake worker"), decompressing into memory that no V8 heap limit counts (a few kilobytes
 * of doubly deflated data become gigabytes). So it runs in a process of its own, `node` with an
 * empty environment (none of the server's secrets), which is killed past a resident memory budget
 * or a time limit, and at most `MAX_INSPECT_PROCESSES` run at once. The child also keeps those
 * limits itself and ends when the server does, for a server that is gone or too busy to look.
 * The bytes go over stdin and the answer comes back on a pipe of its own.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { logger } from "#lib/server/logger.ts";
import { hasSignatureByteRange } from "#lib/utils/pdfSignature.ts";

export const INSPECT_TIMEOUT_MS = 10_000;
export const INSPECT_MEMORY_BUDGET_BYTES = 512 * 1024 * 1024;
export const MAX_INSPECT_PROCESSES = 2;
const QUEUE_WAIT_MS = 15_000;
const POLL_MS = 10;
/** The child's own time limit is this much later, so that the server's is the one that is logged. */
const SELF_TIMEOUT_GRACE_MS = 2_000;

export type PdfInspection =
	| { ok: true; signed: boolean; encrypted: boolean }
	/**
	 * Not a PDF, or one that cannot be read within the limits; too many checks at once; or the
	 * check could not be run.
	 */
	| { ok: false; reason: "not_pdf" | "busy" | "unavailable" };

export interface InspectLimits {
	timeoutMs?: number;
	memoryBudgetBytes?: number;
	/** The highest resident memory seen, where `/proc` says it (the tests prove the limit with it). */
	onPeak?: (bytes: number) => void;
}

// `argv`: the pdf.js module, the memory budget, the time limit and the server's process id. The
// watch is a thread of its own, since pdf.js keeps the main one busy while it parses.
const CHILD_SOURCE = `
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");
const [pdfjsUrl, budget, timeLimit, parent] = process.argv.slice(1);
new Worker(
	"const { workerData: w } = require('node:worker_threads');" +
		"const end = Date.now() + w.timeLimit;" +
		"setInterval(() => (process.memoryUsage.rss() > w.budget || Date.now() > end || process.ppid !== w.parent)" +
		" && process.kill(process.pid, 'SIGKILL'), 10);",
	{ eval: true, workerData: { budget: Number(budget), timeLimit: Number(timeLimit), parent: Number(parent) } }
).unref();
(async () => {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	const bytes = new Uint8Array(Buffer.concat(chunks));
	const answer = (value) => fs.writeSync(3, JSON.stringify(value));
	try {
		const pdfjs = await import(pdfjsUrl);
		const task = pdfjs.getDocument({
			data: bytes,
			useSystemFonts: false,
			isEvalSupported: false,
			verbosity: 0,
		});
		try {
			const doc = await task.promise;
			const { info } = await doc.getMetadata();
			const encrypted = Boolean(info.EncryptFilterName);
			await doc.getPage(1);
			let signed = false;
			if (info.IsSignaturesPresent) {
				signed = Boolean(await doc.getSignatures());
			}
			answer({ ok: true, signed, encrypted });
		} finally {
			await task.destroy().catch(() => undefined);
		}
	} catch (err) {
		answer(
			err && err.name === "PasswordException"
				? { ok: true, signed: false, encrypted: true }
				: { ok: false }
		);
	}
	process.exit(0);
})();
`;

let live = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<boolean> {
	if (live < MAX_INSPECT_PROCESSES) {
		live += 1;
		return true;
	}
	return new Promise((resolve) => {
		const grant = () => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			waiting.splice(waiting.indexOf(grant), 1);
			resolve(false);
		}, QUEUE_WAIT_MS);
		waiting.push(grant);
	});
}

function release(): void {
	const next = waiting.shift();
	if (next) next();
	else live -= 1;
}

export async function inspectPdf(
	bytes: Buffer,
	limits: InspectLimits = {}
): Promise<PdfInspection> {
	// The header is where the format says it is (within the first KiB), as the document service reads it.
	if (!bytes.subarray(0, 1024).includes("%PDF-")) return { ok: false, reason: "not_pdf" };
	if (!(await acquire())) return { ok: false, reason: "busy" };
	try {
		const found = await run(bytes, limits);
		if (!found.ok) return { ok: false, reason: found.failed ? "unavailable" : "not_pdf" };
		return { ...found, signed: found.signed || hasSignatureByteRange(bytes) };
	} finally {
		release();
	}
}

type ChildResult =
	| { ok: true; signed: boolean; encrypted: boolean }
	/** `failed`: no process was started. */
	| { ok: false; failed?: boolean };

/** A process's resident memory from `/proc`; 0 once it has gone. */
function residentBytes(pid: number): number {
	try {
		const found = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "latin1"));
		return found ? Number(found[1]) * 1024 : 0;
	} catch {
		return 0;
	}
}

async function run(bytes: Buffer, limits: InspectLimits): Promise<ChildResult> {
	const {
		timeoutMs = INSPECT_TIMEOUT_MS,
		memoryBudgetBytes = INSPECT_MEMORY_BUDGET_BYTES,
		onPeak,
	} = limits;
	const pdfjs = pathToFileURL(
		createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs")
	).href;
	const hasProc = existsSync("/proc/self/status");
	const args = [
		pdfjs,
		String(memoryBudgetBytes),
		String(timeoutMs + SELF_TIMEOUT_GRACE_MS),
		String(process.pid),
	];
	const notStarted = (err: unknown): ChildResult => {
		logger.warn({ err: (err as Error).message }, "[pdf-edit] checking a PDF could not start");
		return { ok: false, failed: true };
	};
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(process.execPath, ["-e", CHILD_SOURCE, "--", ...args], {
			env: {},
			stdio: ["pipe", "ignore", "ignore", "pipe"],
		});
	} catch (err) {
		return notStarted(err);
	}
	let failure: ChildResult | undefined;
	let peak = 0;
	let answer = "";
	let poll: ReturnType<typeof setInterval> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const kill = (why: string) => {
		logger.warn(`[pdf-edit] checking a PDF ${why}`);
		child.kill("SIGKILL");
	};
	try {
		await new Promise<void>((resolve) => {
			child.once("close", () => resolve());
			child.once("error", (err) => {
				// With no process id it never ran; otherwise it could not be signalled.
				if (child.pid === undefined) failure = notStarted(err);
				else logger.warn({ err: err.message }, "[pdf-edit] checking a PDF failed");
				resolve();
			});
			(child.stdio[3] as Readable | undefined)?.on("data", (chunk: Buffer) => {
				if (answer.length < 1000) answer += chunk.toString("latin1");
			});
			// A child that was killed, or gave up, closes the pipe with bytes still to go.
			child.stdin?.on("error", () => undefined);
			child.stdin?.end(bytes);
			timer = setTimeout(() => kill("ran out of time"), timeoutMs);
			const pid = child.pid;
			if (!hasProc || pid === undefined) return;
			poll = setInterval(() => {
				const now = residentBytes(pid);
				peak = Math.max(peak, now);
				if (now > memoryBudgetBytes) {
					clearInterval(poll);
					kill("took too much memory");
				}
			}, POLL_MS);
		});
	} finally {
		clearInterval(poll);
		clearTimeout(timer);
		if (child.exitCode === null) child.kill("SIGKILL");
		onPeak?.(peak);
	}
	if (failure) return failure;
	try {
		return JSON.parse(answer) as ChildResult;
	} catch {
		return { ok: false };
	}
}
