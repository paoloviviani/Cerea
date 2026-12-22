/**
 * The page bundler off the request path (ADR 0150 item 3). Runs in a `worker_thread` started by
 * `bundleInWorker.ts`, which owns the time limit and terminates this thread when it is exceeded:
 * parsing untrusted markup with linkedom is synchronous and can take seconds on a pathological
 * page, and must never run on the thread that serves requests. Built to one self-contained script
 * by the `?nodeWorkerSource` plugin of `vite.config.ts`, so it needs no file of its own at run time.
 *
 * It reads nothing itself: the files kept beside the page arrive with the message.
 */
import { parentPort, workerData } from "node:worker_threads";
import { parseHTML } from "linkedom";

import { bundlePage, PageFileTooLarge } from "#lib/utils/pageBundle.ts";

export interface WorkerInput {
	html: string;
	path: string;
	deck: boolean;
	files: Record<string, Uint8Array>;
}

export type WorkerOutput = { ok: true; html: string } | { ok: false; error: string };

async function run(input: WorkerInput): Promise<WorkerOutput> {
	try {
		const bundle = await bundlePage(
			input.html,
			input.path,
			async (path, remaining) => {
				const bytes = input.files[path];
				if (!bytes) throw new Error("not kept");
				if (bytes.byteLength > remaining) throw new PageFileTooLarge();
				return bytes;
			},
			{ deck: input.deck, parse: (html) => parseHTML(html).document as unknown as Document }
		);
		return { ok: true, html: bundle.html };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

void run(workerData as WorkerInput).then((out) => parentPort?.postMessage(out));
