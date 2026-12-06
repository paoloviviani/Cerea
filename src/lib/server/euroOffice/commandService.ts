import { euroOfficeConfig } from "./config";
import { signJwt } from "./jwt";
import { documentKey } from "./tokens";
import { attachmentShaOf, latestVersionOf, EDITOR_TOOL } from "./store";
import { logger } from "$lib/server/logger";
import type { ObjectId } from "mongodb";

/** Command Service error codes (the server's documentation): 0 done, 1 unknown key, 4 nothing to save. */
export type ForceSaveOutcome = "saving" | "no_changes" | "no_session" | "failed";

async function command(body: Record<string, unknown>): Promise<{ error: number } | null> {
	const cfg = euroOfficeConfig();
	if (!cfg) return null;
	const token = await signJwt(body, cfg.secret);
	try {
		const res = await fetch(`${cfg.internalUrl}/command`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${await signJwt({ payload: body }, cfg.secret)}`,
			},
			body: JSON.stringify({ ...body, token }),
			redirect: "error",
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok) return null;
		const parsed = (await res.json()) as { error?: unknown };
		return { error: typeof parsed.error === "number" ? parsed.error : -1 };
	} catch (err) {
		logger.warn({ err }, "euro_office_command_failed");
		return null;
	}
}

export async function forceSave(key: string): Promise<ForceSaveOutcome> {
	const result = await command({ c: "forcesave", key });
	if (!result) return "failed";
	if (result.error === 0) return "saving";
	if (result.error === 4) return "no_changes";
	if (result.error === 1) return "no_session";
	return "failed";
}

const WAIT_MS = 10_000;
const POLL_MS = 250;

/**
 * Before the model reads or edits a file the user may have open: ask the editor to save what it
 * holds and wait (briefly) for that save to arrive as a version, so the model sees the user's
 * unsaved edits. Silent when nothing is configured or no editor is open on the file.
 *
 * The open session's key is a function of the version it was opened on: the newest stored
 * version, or the one a session's own save was derived from. Both are tried.
 */
export async function syncOpenEditor(
	conversationId: ObjectId,
	name: string,
	options?: { waitMs?: number }
): Promise<"saved" | "unchanged"> {
	if (!euroOfficeConfig()) return "unchanged";
	const latest = await latestVersionOf(conversationId, name);
	const candidates = new Set<string>();
	if (latest) {
		candidates.add(latest.sha256);
		if (latest.tool === EDITOR_TOOL && latest.derivedFromSha256)
			candidates.add(latest.derivedFromSha256);
	} else {
		const attached = await attachmentShaOf(conversationId, name);
		if (attached) candidates.add(attached);
	}
	let pending = false;
	for (const sha of candidates) {
		const key = documentKey({ cid: conversationId.toString(), name, sha });
		if ((await forceSave(key)) === "saving") pending = true;
	}
	if (!pending) return "unchanged";
	const before = latest?.sha256;
	const deadline = Date.now() + (options?.waitMs ?? WAIT_MS);
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const now = await latestVersionOf(conversationId, name);
		if (now && now.sha256 !== before) return "saved";
	}
	logger.warn({ name }, "euro_office_forcesave_timeout");
	return "unchanged";
}
