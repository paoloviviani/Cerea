import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { MAX_DELIVERABLE_BYTES } from "#lib/server/execution/deliverables.ts";
import { logger } from "#lib/server/logger.ts";
import { euroOfficeConfig, toServerUrl } from "./config";
import { bearerOf, verifyJwt } from "./jwt";
import { callerAllowed, linkAllowed } from "./rateLimit";
import {
	removeSession,
	saveFromEditor,
	type EditorSaveKind,
} from "#lib/server/documents/live/liveDocument.ts";
import { getLive } from "#lib/server/documents/live/liveDocumentStore.ts";
import { forgetLockedKey, lockedSaveRule } from "#lib/server/documents/live/turnLock.ts";
import { dropSession } from "./commandService";
import { documentKey, linkSignInStands, readLink } from "./tokens";

/** The server's report is a few hundred bytes; anything larger is not one. */
export const MAX_CALLBACK_BODY_BYTES = 64 * 1024;
/** The saved file is fetched from the server for at most this long. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface CallbackAnswer {
	status: number;
	/** `{"error": 0}` tells the server the file was kept; anything else makes it retry and keep its copy. */
	body: { error: number };
}

const refuse = (status: number): CallbackAnswer => ({ status, body: { error: 1 } });
const ok: CallbackAnswer = { status: 200, body: { error: 0 } };

/** The body of a response, read up to a cap; null when it is larger. */
export async function readCapped(res: Response, max: number): Promise<Buffer | null> {
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > max) return null;
	if (!res.body) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = res.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

/**
 * What a report means for the live document (ADR 0135 §1). Status 2 (the last session closed with
 * changes) and the user's own request for a version take a snapshot; every other forced save moves the
 * working copy only: the assistant's read (`forcesavetype` 0 / `userdata` "assistant"), the editor's
 * timer (2), a form (3). `label` is the name the user gave a "Save a version" request.
 */
function saveOf(
	status: number,
	body: Record<string, unknown>,
	label: string | undefined
): EditorSaveKind | null {
	if (status === 2) return { snapshot: "closed" };
	if (status === 6) {
		if (body.userdata === "snapshot") return { snapshot: "saved", ...(label ? { label } : {}) };
		if (body.userdata === "assistant" || body.forcesavetype === 0) return "working";
		if (body.forcesavetype === 1) return { snapshot: "saved" };
		return "working";
	}
	return null;
}

/**
 * What the Document Server reports about an open document. Nothing in the body is believed until
 * its signature checks out, and nothing is fetched or stored until the report matches the link:
 *
 * 1. the caller and the file are within their rate limits;
 * 2. the body's JWT (the `Authorization` header's `payload`, or the body's own `token`) verifies
 *    with the shared secret; what was signed is acted on, never the unsigned copy next to it;
 * 3. the URL's link (signed by Cerea, scoped to one file version) verifies, and the body's document
 *    key is that version's key;
 * 4. a save's result URL passes the allow-list (`toServerUrl`: only the configured server, no
 *    redirect), arrives within the size cap, and is an Office package of the kind opened.
 */
export async function handleDocumentServerCallback(input: {
	token: string;
	body: string;
	authorization: string | null;
	address: string | undefined;
}): Promise<CallbackAnswer> {
	const cfg = euroOfficeConfig();
	if (!cfg) return refuse(404);
	if (!callerAllowed(input.address)) return refuse(429);
	if (Buffer.byteLength(input.body) > MAX_CALLBACK_BODY_BYTES) return refuse(413);

	let raw: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(input.body);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(400);
		raw = parsed as Record<string, unknown>;
	} catch {
		return refuse(400);
	}

	const fromHeader = await verifyJwt(bearerOf(input.authorization), cfg.secret);
	const fromBody = typeof raw.token === "string" ? await verifyJwt(raw.token, cfg.secret) : null;
	const verified =
		(fromHeader?.payload && typeof fromHeader.payload === "object"
			? (fromHeader.payload as Record<string, unknown>)
			: null) ?? (fromBody as Record<string, unknown> | null);
	// The editor configuration a browser holds carries the same signature; it is not a report.
	if (!verified || "editorConfig" in verified || "document" in verified) {
		logger.warn({}, "euro_office_callback_unsigned");
		return refuse(403);
	}

	const scope = await readLink("eo-callback", input.token);
	if (!scope || !ObjectId.isValid(scope.cid)) {
		logger.warn({}, "euro_office_callback_link_refused");
		return refuse(403);
	}
	if (!linkAllowed(scope.cid, scope.name)) return refuse(429);
	const key = documentKey(scope);
	if (verified.key !== key) {
		logger.warn({ name: scope.name }, "euro_office_callback_key_mismatch");
		return refuse(403);
	}

	// A save is a write: an ended sign-in makes none. What the server holds for that session is
	// not kept, and the session is closed and forgotten.
	if (!(await linkSignInStands(scope))) {
		const cid = new ObjectId(scope.cid);
		await removeSession(cid, scope.name, key).catch(() => undefined);
		await forgetLockedKey(cid, scope.name, key).catch(() => undefined);
		if (scope.uid) await dropSession(key, scope.uid);
		logger.info({ name: scope.name }, "euro_office_callback_sign_in_ended");
		return refuse(403);
	}

	const status = Number(verified.status);
	if (status === 3 || status === 7) {
		logger.warn({ status, name: scope.name }, "euro_office_save_error");
		return ok;
	}
	const conversationId = new ObjectId(scope.cid);
	// 4 (closed without changes) ends the session without a save.
	if (status === 4) {
		await removeSession(conversationId, scope.name, key).catch(() => undefined);
		await forgetLockedKey(conversationId, scope.name, key).catch(() => undefined);
		return ok;
	}
	const liveNow = await getLive(conversationId, scope.name).catch(() => null);
	let save = saveOf(status, verified, liveNow?.pendingSnapshot?.label);
	// 1 (someone connected): nothing to keep.
	if (!save) return ok;
	// An editor the assistant's turn closed (docs/dev/euro-office.md, "Turn-based editing"). While the
	// lock settles, its last words move the working copy and are no version of their own ("Before the
	// assistant's changes" is the snapshot of them). Afterwards nothing it says may become the working
	// copy: its closing save is a side version (dropped when it only repeats a version the file has),
	// and any other late save is dropped.
	const rule = lockedSaveRule(liveNow, key);
	if (rule === "settling" && status === 2) save = "working";
	if (rule === "late") {
		if (status !== 2) {
			logger.warn({ name: scope.name }, "euro_office_late_save_dropped");
			return ok;
		}
		save = "side";
	}

	const url = typeof verified.url === "string" ? toServerUrl(verified.url, cfg) : null;
	if (!url) {
		logger.warn({ name: scope.name }, "euro_office_callback_url_refused");
		return refuse(403);
	}
	try {
		const conversation = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { _id: 1 } }
		);
		if (!conversation) {
			// Deleted while open: nothing to keep the file in, and nothing for the server to retry.
			logger.info({}, "euro_office_callback_conversation_gone");
			return ok;
		}
		const res = await fetch(url, {
			redirect: "error",
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`download ${res.status}`);
		const bytes = await readCapped(res, MAX_DELIVERABLE_BYTES);
		if (!bytes || bytes.byteLength === 0) throw new Error("result empty or too large");
		const saved = await saveFromEditor({
			conversationId,
			userId: scope.uid && ObjectId.isValid(scope.uid) ? new ObjectId(scope.uid) : undefined,
			messageId: scope.mid,
			name: scope.name,
			linkSha: scope.sha,
			sessionKey: key,
			bytes,
			save,
		});
		if (saved.kind === "refused") {
			logger.warn({ name: scope.name, why: saved.error }, "euro_office_save_refused");
			return refuse(422);
		}
		// The last session closed: it is no longer open (a new key is made for the next editor).
		if (status === 2) {
			await removeSession(conversationId, scope.name, key).catch(() => undefined);
			await forgetLockedKey(conversationId, scope.name, key).catch(() => undefined);
		}
		return ok;
	} catch (err) {
		logger.error(
			{ err: (err as Error)?.message, name: scope.name, status },
			"euro_office_callback_failed"
		);
		return refuse(502);
	}
}
