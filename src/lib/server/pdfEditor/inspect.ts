/**
 * Whether bytes are a PDF, and whether it is digitally signed or encrypted: what the server checks
 * before it stores a PDF viewer save. The file is untrusted, and pdf.js parses synchronously in
 * Node (its "fake worker"), so it runs in a thread of its own that is terminated at a time limit,
 * with a capped heap and a capped number of threads (the shape of `sharing/bundleInWorker.ts`).
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { logger } from "#lib/server/logger.ts";

export const INSPECT_TIMEOUT_MS = 10_000;
export const MAX_INSPECT_WORKERS = 2;
const QUEUE_WAIT_MS = 15_000;

export type PdfInspection =
	| { ok: true; signed: boolean; encrypted: boolean }
	/** Not a PDF, or one that cannot be read within the limits. */
	| { ok: false; reason: "not_pdf" | "busy" };

/**
 * A signature's `/ByteRange [0 b c d]`, with the two spans inside the file. A signature dictionary
 * cannot sit in a compressed object stream (the range is over the file's own bytes), so this also
 * finds a signature whose form does not announce itself (`SigFlags`), which pdf.js then skips.
 */
export function hasSignatureByteRange(bytes: Buffer): boolean {
	let at = bytes.indexOf("/ByteRange");
	for (let seen = 0; at >= 0 && seen < 1000; seen += 1) {
		const match = /^\/ByteRange\s*\[\s*0\s+(\d{1,12})\s+(\d{1,12})\s+(\d{1,12})\s*\]/.exec(
			bytes.toString("latin1", at, at + 200)
		);
		if (match) {
			const [, firstLength, secondStart, secondLength] = match.map(Number);
			if (firstLength < secondStart && secondStart + secondLength <= bytes.length) return true;
		}
		at = bytes.indexOf("/ByteRange", at + 1);
	}
	return false;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
	try {
		const pdfjs = await import(workerData.pdfjs);
		const task = pdfjs.getDocument({
			data: workerData.bytes,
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
			parentPort.postMessage({ ok: true, signed, encrypted });
		} finally {
			await task.destroy().catch(() => undefined);
		}
	} catch (err) {
		parentPort.postMessage(
			err && err.name === "PasswordException"
				? { ok: true, signed: false, encrypted: true }
				: { ok: false }
		);
	}
})();
`;

let live = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<boolean> {
	if (live < MAX_INSPECT_WORKERS) {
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
	timeoutMs = INSPECT_TIMEOUT_MS
): Promise<PdfInspection> {
	// The header is where the format says it is (within the first KiB), as the document service reads it.
	if (!bytes.subarray(0, 1024).includes("%PDF-")) return { ok: false, reason: "not_pdf" };
	if (!(await acquire())) return { ok: false, reason: "busy" };
	try {
		const found = await run(bytes, timeoutMs);
		if (!found.ok) return { ok: false, reason: "not_pdf" };
		return { ...found, signed: found.signed || hasSignatureByteRange(bytes) };
	} finally {
		release();
	}
}

type WorkerResult = { ok: true; signed: boolean; encrypted: boolean } | { ok: false };

async function run(bytes: Buffer, timeoutMs: number): Promise<WorkerResult> {
	const pdfjs = pathToFileURL(
		createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs")
	).href;
	// A copy of its own, handed over: pdf.js detaches the buffer it is given.
	const copy = new Uint8Array(bytes);
	let worker: Worker | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await new Promise<WorkerResult>((resolve) => {
			worker = new Worker(WORKER_SOURCE, {
				eval: true,
				workerData: { pdfjs, bytes: copy },
				transferList: [copy.buffer],
				env: {},
				stdout: true,
				stderr: true,
				resourceLimits: { maxOldGenerationSizeMb: 512 },
			});
			timer = setTimeout(() => {
				logger.warn("[pdf-edit] checking a PDF ran out of time");
				resolve({ ok: false });
			}, timeoutMs);
			worker.once("message", (result: WorkerResult) => resolve(result));
			worker.once("error", (err) => {
				logger.warn({ err: err.message }, "[pdf-edit] checking a PDF failed");
				resolve({ ok: false });
			});
			worker.once("exit", () => resolve({ ok: false }));
		});
	} finally {
		clearTimeout(timer);
		await worker?.terminate().catch(() => undefined);
	}
}
