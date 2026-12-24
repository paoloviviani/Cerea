/**
 * A file up to `/api/v3/uploads` (tus 1.0, docs/dev/uploads.md), as much of tus as the web needs:
 * one `PATCH` with the whole file, and after a lost connection the rest from where the server has it.
 */
import { ApiV3Error } from "#lib/utils/apiV3.ts";
import type { Problem } from "#lib/api/v3/problem.ts";
import { base } from "#lib/utils/base.ts";

const TUS = { "Tus-Resumable": "1.0.0" };
/** The longest name the server takes. */
const MAX_NAME = 255;
/** How long to wait before each further attempt. */
export const uploadRetry = { delaysMs: [500, 1500, 4000] };

const base64 = (value: string) => {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
};

/** The name as the server takes it: no control characters, and a long one keeps its extension. */
export function uploadName(name: string): string {
	// eslint-disable-next-line no-control-regex -- control characters are what is removed
	const clean = name.replace(/[\u0000-\u001f\u007f]/g, " ") || "file";
	if (clean.length <= MAX_NAME) return clean;
	const dot = clean.lastIndexOf(".");
	const extension = dot > 0 && clean.length - dot <= 20 ? clean.slice(dot) : "";
	return clean.slice(0, MAX_NAME - extension.length) + extension;
}

async function refused(response: Response): Promise<ApiV3Error> {
	const problem = (await response.json().catch(() => null)) as Partial<Problem> | null;
	return new ApiV3Error(response.status, problem, response.statusText);
}

/** Worth another try: no answer at all, or one that says so. A coded refusal stands. */
function passing(err: unknown): boolean {
	if (!(err instanceof ApiV3Error)) return true;
	if (err.code) return err.code === "unavailable" || err.code === "conflict";
	return [408, 502, 503, 504].includes(err.status);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const urlOf = (id: string) => `${base}/api/v3/uploads/${encodeURIComponent(id)}`;

/** Uploads of this page that no message has been sent with. */
const unsent = new Set<string>();

/** The message naming these went out: the server has them now, and the page leaves them alone. */
export function uploadsSent(ids: string[]): void {
	for (const id of ids) unsent.delete(id);
}

/** Gives up an upload no message will use. One that a message did use is left alone. */
export function removeUploads(ids: string[]): void {
	for (const id of ids) {
		unsent.delete(id);
		void fetch(urlOf(id), { method: "DELETE", headers: TUS, keepalive: true }).catch(() => {});
	}
}

// A page that may come back (`persisted`) keeps them: it may yet send them.
if (typeof window !== "undefined") {
	window.addEventListener("pagehide", (event) => {
		if (!event.persisted) removeUploads([...unsent]);
	});
}

const idOf = (created: Response) =>
	decodeURIComponent((created.headers.get("location") ?? "").split("/").pop() ?? "");

/**
 * The answer to the creation, which is not cancelled with the rest: the server may have made the
 * upload already, so it is waited for and removed.
 */
function unlessAborted(creation: Promise<Response>, signal: AbortSignal): Promise<Response> {
	return new Promise((resolve, reject) => {
		const abort = () => {
			reject(signal.reason);
			void creation
				.then((response) => {
					if (response.ok && idOf(response)) removeUploads([idOf(response)]);
				})
				.catch(() => {});
		};
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
		creation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

/**
 * The upload's id, once the server has all of the file and has checked what it is. Files of one
 * `batch` are not removed as idle while another of them is still going up.
 */
export async function uploadAttachment(
	file: File,
	signal: AbortSignal,
	batch: string,
	/** What it is for, where not a message: the server checks its bytes accordingly. */
	purpose?: "knowledge" | "recording"
): Promise<string> {
	const name = uploadName(file.name);
	const metadata = [
		`filename ${base64(name)}`,
		...(file.type ? [`filetype ${base64(file.type)}`] : []),
		`batch ${base64(batch)}`,
		...(purpose ? [`purpose ${base64(purpose)}`] : []),
	].join(",");
	signal.throwIfAborted();
	const created = await unlessAborted(
		fetch(`${base}/api/v3/uploads`, {
			method: "POST",
			headers: { ...TUS, "Upload-Length": String(file.size), "Upload-Metadata": metadata },
		}),
		signal
	);
	if (!created.ok) throw await refused(created);
	const id = idOf(created);
	if (!id) throw new ApiV3Error(created.status, null, created.statusText);
	unsent.add(id);

	try {
		let offset = 0;
		let lost = false;
		for (let attempt = 0; ; attempt++) {
			try {
				if (lost) {
					const head = await fetch(urlOf(id), { method: "HEAD", headers: TUS, signal });
					// A HEAD has no body: the sentence of a refused file is read with a GET.
					if (!head.ok) throw await failure(id, head, signal);
					offset = Number(head.headers.get("upload-offset") ?? 0);
					if (offset >= file.size) return id;
				}
				const sent = await fetch(urlOf(id), {
					method: "PATCH",
					headers: {
						...TUS,
						"Upload-Offset": String(offset),
						"Content-Type": "application/offset+octet-stream",
					},
					body: offset ? file.slice(offset) : file,
					signal,
				});
				if (!sent.ok) throw await refused(sent);
				return id;
			} catch (err) {
				const delay = uploadRetry.delaysMs[attempt];
				if (signal.aborted || delay === undefined || !passing(err)) throw err;
				lost = true;
				await wait(delay);
				signal.throwIfAborted();
			}
		}
	} catch (err) {
		removeUploads([id]);
		throw err;
	}
}

async function failure(id: string, head: Response, signal: AbortSignal): Promise<ApiV3Error> {
	if (head.status !== 410) return new ApiV3Error(head.status, null, head.statusText);
	const response = await fetch(urlOf(id), { signal });
	const state = (await response.json().catch(() => null)) as {
		error?: { code: string; detail: string };
	} | null;
	return new ApiV3Error(410, state?.error ?? null, head.statusText);
}
