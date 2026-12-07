import { euroOfficeConfig } from "./config";
import { signJwt } from "./jwt";
import { documentKey } from "./tokens";
import { attachmentShaOf, latestVersionOf, EDITOR_TOOL } from "./store";
import { logger } from "$lib/server/logger";
import type { ObjectId } from "mongodb";

/** Command Service error codes (the server's documentation): 0 done, 1 unknown key, 4 nothing to save. */
export type ForceSaveOutcome = "saving" | "no_changes" | "no_session" | "failed";

/**
 * One call to the server's Command Service, signed. Only the content type and the signed
 * `Authorization` go out: no cookie, no header of any user's request is ever forwarded.
 */
async function command(body: Record<string, unknown>): Promise<{ error: number } | null> {
	const cfg = euroOfficeConfig();
	if (!cfg) return null;
	try {
		const res = await fetch(`${cfg.internalUrl}/command`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${await signJwt({ payload: body }, cfg.secret, { expiresInSeconds: 300 })}`,
			},
			body: JSON.stringify({
				...body,
				token: await signJwt(body, cfg.secret, { expiresInSeconds: 300 }),
			}),
			redirect: "error",
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok) return null;
		const parsed = (await res.json()) as { error?: unknown };
		return { error: typeof parsed.error === "number" ? parsed.error : -1 };
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "euro_office_command_failed");
		return null;
	}
}

export async function forceSave(key: string): Promise<ForceSaveOutcome> {
	const result = await command({ c: "forcesave", key, userdata: "assistant" });
	if (!result) return "failed";
	if (result.error === 0) return "saving";
	if (result.error === 4) return "no_changes";
	if (result.error === 1) return "no_session";
	return "failed";
}

const WAIT_MS = 10_000;
const POLL_MS = 250;

/**
 * The editing sessions that may be open on a file: the session key is a function of the version the
 * editor was opened on, which is the newest version, or (when the newest is one of a session's own
 * saves, or was derived from one) the version that session started from.
 */
async function candidateKeys(conversationId: ObjectId, name: string): Promise<string[]> {
	const latest = await latestVersionOf(conversationId, name);
	const shas = new Set<string>();
	if (latest) {
		shas.add(latest.sha256);
		if (latest.derivedFromSha256) shas.add(latest.derivedFromSha256);
	} else {
		const attached = await attachmentShaOf(conversationId, name);
		if (attached) shas.add(attached);
	}
	return [...shas].map((sha) => documentKey({ cid: conversationId.toString(), name, sha }));
}

/**
 * Before the assistant reads or edits a file the user may have open: ask the editor to save what it
 * holds and wait (briefly) for that to arrive as a version, so the assistant sees the user's
 * edits. Silent when nothing is configured or no editor is open on the file. The version it makes
 * is the one rule 1 allows (`commitEditorSave`, reason "assistant").
 */
export async function syncOpenEditor(
	conversationId: ObjectId,
	name: string,
	options?: { waitMs?: number }
): Promise<"saved" | "unchanged"> {
	if (!euroOfficeConfig()) return "unchanged";
	const latest = await latestVersionOf(conversationId, name);
	let pending = false;
	for (const key of await candidateKeys(conversationId, name)) {
		if ((await forceSave(key)) === "saving") pending = true;
	}
	if (!pending) return "unchanged";
	const before = latest?.sha256;
	const deadline = Date.now() + (options?.waitMs ?? WAIT_MS);
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const now = await latestVersionOf(conversationId, name);
		if (now && now.sha256 !== before) return now.tool === EDITOR_TOOL ? "saved" : "unchanged";
	}
	logger.warn({ name }, "euro_office_forcesave_timeout");
	return "unchanged";
}
