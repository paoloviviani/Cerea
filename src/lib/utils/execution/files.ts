import { base } from "#lib/utils/base.ts";
import { m } from "#lib/paraglide/messages.js";
import { ApiV3Error } from "#lib/utils/apiV3.ts";
import { apiV3All } from "#lib/utils/apiV3Pages.ts";
import { MAX_FILE_BYTES, MOUNT_ROOT } from "./protocol";
import { formatNumber } from "#lib/i18n/format.ts";
import type { ExecutionSession } from "./runtime";

/**
 * Host-side file loading: fetch within the runtime's 50 MB boundary, then
 * hand the bytes to the worker.
 *
 * The cap is a pre-fetch boundary on purpose. A Content-Length over the cap
 * aborts before the body is read; a missing one is handled by streaming with
 * a hard stop, so an oversized file is refused by name and number — never
 * downloaded in full and then discarded, and never silently truncated.
 */

/**
 * A file over the cap, refused before (or while) it was read. The message
 * speaks for the runtime's own limit; a caller with a stricter cap says its
 * own in its own words, from `bytes`.
 */
export class OverCapError extends Error {
	constructor(readonly bytes: number) {
		super(
			m["chat.errors.over_cap"]({
				size: formatNumber(bytes / (1024 * 1024), {
					minimumFractionDigits: 1,
					maximumFractionDigits: 1,
				}),
			})
		);
	}
}

/**
 * A request the server answered with an error status. Carries the URL and the
 * status so a caller can report both: the message alone ("the request failed
 * (404)") says what went wrong but not for which file, which is what somebody
 * debugging a missing `/mnt/data` entry needs.
 */
export class FetchFailedError extends Error {
	constructor(
		readonly url: string,
		readonly status: number,
		message: string
	) {
		super(message);
	}
}

async function discardBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// The body is already dead or the stream unsupported; nothing to free.
	}
}

export async function fetchWithinCap(
	url: string,
	maxBytes: number = MAX_FILE_BYTES,
	/** Aborts the request and the body read: a stalled download must not hold a run. */
	signal?: AbortSignal
): Promise<ArrayBuffer> {
	const response = await fetch(url, { credentials: "same-origin", ...(signal ? { signal } : {}) });
	if (!response.ok) {
		// The app's own endpoints answer errors as JSON with a human message;
		// surface it rather than a bare status code.
		let detail = "";
		try {
			const body = (await response.json()) as { detail?: unknown; error?: { message?: string } };
			// A problem of `/api/v3`, else the web's own routes' shape.
			detail = [body.detail, body.error?.message].find((text) => typeof text === "string") ?? "";
		} catch {
			// Not JSON; fall back to the status alone.
		}
		throw new FetchFailedError(
			url,
			response.status,
			detail || m["chat.errors.request_failed_status"]({ status: response.status })
		);
	}

	const declared = Number(response.headers.get("Content-Length"));
	if (Number.isFinite(declared) && declared > 0) {
		if (declared > maxBytes) {
			await discardBody(response);
			throw new OverCapError(declared);
		}
		// Not returned whole: the declared length can be wrong, or describe encoded bytes.
	}

	const reader = response.body?.getReader();
	if (!reader) return response.arrayBuffer();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await discardBody(response);
			throw new OverCapError(total);
		}
		chunks.push(value);
	}
	const joined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined.buffer;
}

export interface KnowledgeFileRef {
	storeId: string;
	storeName: string;
	documentId: string;
	title: string;
	filename: string | null;
}

export interface MountedFile {
	path: string;
	name: string;
}

/**
 * Every knowledge document the caller can read, across every base reachable
 * with their own identity. Only indexed-ready documents are offered: a
 * pending or failed row has no text to analyze yet, and mounting it would
 * hand the runtime an empty file with a confusing silence behind it.
 */
export async function listKnowledgeFiles(): Promise<KnowledgeFileRef[]> {
	let stores: Array<{ id: string; name: string }>;
	try {
		stores = await apiV3All("/knowledge-bases", 500);
	} catch (err) {
		if (!(err instanceof ApiV3Error)) throw err;
		throw new Error(`Could not load the knowledge bases (${err.status}).`, { cause: err });
	}
	const refs: KnowledgeFileRef[] = [];
	for (const store of stores) {
		let docs: Array<{ id: string; title: string; filename: string | null; status: string }>;
		try {
			docs = await apiV3All(`/knowledge-bases/${encodeURIComponent(store.id)}/documents`, 500);
		} catch (err) {
			// One unreadable base must not sink the whole picker.
			if (err instanceof ApiV3Error) continue;
			throw err;
		}
		for (const doc of docs) {
			if (doc.status !== "ready") continue;
			refs.push({
				storeId: store.id,
				storeName: store.name,
				documentId: doc.id,
				title: doc.title,
				filename: doc.filename,
			});
		}
	}
	return refs;
}

/**
 * Fetch one knowledge document's indexed text and write it into the runtime
 * at /mnt/data/<filename>. The document's text is what retrieval serves;
 * original uploads stay behind the forwarder's deliberate boundary.
 */
export async function mountKnowledgeFile(
	session: ExecutionSession,
	ref: KnowledgeFileRef
): Promise<MountedFile> {
	const bytes = await fetchWithinCap(
		`${base}/api/v3/knowledge-bases/${encodeURIComponent(ref.storeId)}/documents/${encodeURIComponent(ref.documentId)}/text`
	);
	const body = JSON.parse(new TextDecoder().decode(bytes)) as {
		filename?: string | null;
		title?: string;
		text?: string;
	};
	const name = body.filename || ref.title || "document.txt";
	const written = await session.loadFiles([{ name, data: body.text ?? "" }]);
	return { path: written[0] ?? `${MOUNT_ROOT}/${name}`, name };
}

/**
 * Mount a file attached to a chat message. Attachment bytes are served by the
 * existing conversation-output route, which already authenticates against the
 * conversation (or its share) and reports Content-Length — the cap does the
 * rest before anything is read.
 */
export async function mountConversationFile(
	session: ExecutionSession,
	conversationId: string,
	file: { name: string; value: string }
): Promise<MountedFile> {
	const bytes = await fetchWithinCap(`${base}/conversation/${conversationId}/output/${file.value}`);
	const written = await session.loadFiles([{ name: file.name, data: bytes }]);
	return { path: written[0] ?? `${MOUNT_ROOT}/${file.name}`, name: file.name };
}
