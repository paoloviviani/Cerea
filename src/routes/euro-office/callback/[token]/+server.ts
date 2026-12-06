import type { RequestHandler } from "./$types";
import { json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { euroOfficeConfig, toServerUrl } from "$lib/server/euroOffice/config";
import { bearerOf, verifyJwt } from "$lib/server/euroOffice/jwt";
import { documentKey, readLink } from "$lib/server/euroOffice/tokens";
import { saveEditorVersion } from "$lib/server/euroOffice/store";
import { MAX_DELIVERABLE_BYTES } from "$lib/server/execution/deliverables";
import { logger } from "$lib/server/logger";

/**
 * Where the Document Server reports what happens to an open document.
 *
 * The body is only believed when its JWT checks out: the one in `Authorization` (its `payload`
 * claim holds the body) or the body's own `token`. The URL's link says which file it is about
 * and the body's `key` must be that version's key. Status 2 (closed after changes) and 6
 * (force-saved) download the result and store it as a new version; 1 (someone connected) and 4
 * (closed without changes) need nothing; 3 and 7 (it could not save) are logged. The answer is
 * always `{"error": 0}` except when Cerea could not keep the file (`{"error": 1}`: the server
 * retries and keeps its copy).
 */
export const POST: RequestHandler = async ({ params, request }) => {
	const cfg = euroOfficeConfig();
	if (!cfg) return json({ error: 1 }, { status: 404 });

	const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!raw || typeof raw !== "object") return json({ error: 1 }, { status: 400 });

	const fromHeader = await verifyJwt(bearerOf(request.headers.get("authorization")), cfg.secret);
	const fromBody = typeof raw.token === "string" ? await verifyJwt(raw.token, cfg.secret) : null;
	const verified = (fromHeader?.payload as Record<string, unknown> | undefined) ?? fromBody;
	if (!verified || typeof verified !== "object") {
		logger.warn("euro_office_callback_unsigned");
		return json({ error: 1 }, { status: 403 });
	}
	// What was signed is what is acted on, never the unsigned copy next to it.
	const body = verified as Record<string, unknown>;

	const scope = await readLink("eo-callback", params.token);
	if (!scope || !ObjectId.isValid(scope.cid)) return json({ error: 1 }, { status: 403 });
	if (body.key !== documentKey(scope)) return json({ error: 1 }, { status: 403 });

	const status = Number(body.status);
	if (status === 3 || status === 7) {
		logger.warn({ status, name: scope.name }, "euro_office_save_error");
		return json({ error: 0 });
	}
	if (status !== 2 && status !== 6) return json({ error: 0 });

	const url = typeof body.url === "string" ? toServerUrl(body.url, cfg) : null;
	if (!url) {
		logger.warn({ name: scope.name }, "euro_office_callback_url_refused");
		return json({ error: 1 });
	}
	try {
		const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
		if (!res.ok) throw new Error(`download ${res.status}`);
		const declared = Number(res.headers.get("content-length"));
		if (declared > MAX_DELIVERABLE_BYTES) throw new Error("result too large");
		const bytes = Buffer.from(await res.arrayBuffer());
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_DELIVERABLE_BYTES) {
			throw new Error("result empty or too large");
		}
		// An Office file is a zip: refuse anything that is not one.
		if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("result is not an Office file");
		const saved = await saveEditorVersion({
			conversationId: new ObjectId(scope.cid),
			userId: scope.uid && ObjectId.isValid(scope.uid) ? new ObjectId(scope.uid) : undefined,
			messageId: scope.mid,
			name: scope.name,
			sourceSha: scope.sha,
			bytes,
			reason: status === 2 ? "closed" : "forcesave",
		});
		if ("error" in saved) {
			logger.warn({ name: scope.name, error: saved.error }, "euro_office_save_refused");
			return json({ error: 1 });
		}
		return json({ error: 0 });
	} catch (err) {
		logger.error({ err, name: scope.name, status }, "euro_office_callback_failed");
		return json({ error: 1 });
	}
};
