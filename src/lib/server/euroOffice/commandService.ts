import { euroOfficeConfig } from "./config";
import { signJwt } from "./jwt";
import { documentKey } from "./tokens";
import { attachmentShaOf, latestVersionOf } from "./store";
import { getLive, removeSession, snapshotWorking } from "$lib/server/documents/live/liveDocument";
import { collections } from "$lib/server/database";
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

export async function forceSave(
	key: string,
	userdata: "assistant" | "snapshot" = "assistant"
): Promise<ForceSaveOutcome> {
	const result = await command({ c: "forcesave", key, userdata });
	if (!result) return "failed";
	if (result.error === 0) return "saving";
	if (result.error === 4) return "no_changes";
	if (result.error === 1) return "no_session";
	return "failed";
}

/**
 * Whether the server still holds a document under this key (the Command Service's `info`): `false`
 * when it does not know the key (nobody has it open any more), `null` when it cannot be asked.
 */
export async function isSessionOpen(key: string): Promise<boolean | null> {
	const result = await command({ c: "info", key });
	if (!result) return null;
	if (result.error === 0) return true;
	if (result.error === 1) return false;
	return null;
}

const WAIT_MS = 10_000;
const POLL_MS = 250;

/**
 * The editing sessions that may be open on a file: the ones recorded when each opened (the live
 * document), else, for a session opened before the live document existed, the keys the newest
 * version implies.
 */
async function openKeys(conversationId: ObjectId, name: string): Promise<string[]> {
	const live = await getLive(conversationId, name);
	const keys = new Set((live?.sessions ?? []).map((s) => s.key));
	const latest = await latestVersionOf(conversationId, name);
	const shas = new Set<string>();
	if (latest) {
		shas.add(latest.sha256);
		if (latest.derivedFromSha256) shas.add(latest.derivedFromSha256);
	} else {
		const attached = await attachmentShaOf(conversationId, name);
		if (attached) shas.add(attached);
	}
	if (live) shas.add(live.workingSha);
	for (const sha of shas) keys.add(documentKey({ cid: conversationId.toString(), name, sha }));
	return [...keys];
}

/** Ask every open session of the file to save; the keys the server does not know are forgotten. */
async function forceSaveAll(
	conversationId: ObjectId,
	name: string,
	userdata: "assistant" | "snapshot"
): Promise<boolean> {
	let pending = false;
	for (const key of await openKeys(conversationId, name)) {
		const outcome = await forceSave(key, userdata);
		if (outcome === "saving") pending = true;
		if (outcome === "no_session") await removeSession(conversationId, name, key);
	}
	return pending;
}

/**
 * Before the assistant reads or edits a file the user may have open: ask the editor to save what it
 * holds and wait (briefly) for that to reach the live document's working copy, so the assistant sees
 * the user's edits. Silent when nothing is configured or no editor is open on the file. A forced save
 * moves the working copy only; it never makes a version (ADR 0135 §1).
 */
export async function syncOpenEditor(
	conversationId: ObjectId,
	name: string,
	options?: { waitMs?: number; retryMs?: number }
): Promise<"saved" | "unchanged"> {
	if (!euroOfficeConfig()) return "unchanged";
	const before = (await getLive(conversationId, name))?.workingSha;
	// Right after the assistant's own write the server may not have registered the change yet and
	// answers "nothing to save": with `retryMs` the request is repeated until it does (seen on the real
	// server: without it the assistant's edit made no version until the editor closed).
	const retryUntil = Date.now() + (options?.retryMs ?? 0);
	let asked = await forceSaveAll(conversationId, name, "assistant");
	while (!asked && Date.now() < retryUntil) {
		await new Promise((resolve) => setTimeout(resolve, 700));
		asked = await forceSaveAll(conversationId, name, "assistant");
	}
	if (!asked) return "unchanged";
	const deadline = Date.now() + (options?.waitMs ?? WAIT_MS);
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const now = (await getLive(conversationId, name))?.workingSha;
		if (now && now !== before) return "saved";
	}
	logger.warn({ name }, "euro_office_forcesave_timeout");
	return "unchanged";
}

/**
 * "Save a version": make the editors save and keep the result as a snapshot, named when the user
 * named it. With no editor open, the working copy is the snapshot's content.
 */
export async function requestSnapshot(options: {
	conversationId: ObjectId;
	name: string;
	label?: string;
	userId?: ObjectId;
	waitMs?: number;
}): Promise<"saved" | "unchanged"> {
	const { conversationId, name } = options;
	if (!euroOfficeConfig()) return "unchanged";
	const live = await getLive(conversationId, name);
	if (!live) return "unchanged";
	const before = (await latestVersionOf(conversationId, name))?.sha256;
	await collections.liveDocuments.updateOne(
		{ _id: live._id },
		{
			$set: {
				pendingSnapshot: { ...(options.label ? { label: options.label } : {}), at: new Date() },
			},
		}
	);
	const pending = await forceSaveAll(conversationId, name, "snapshot");
	if (!pending) {
		// No session answers: whatever the working copy holds is the snapshot.
		const done = await snapshotWorking({
			conversationId,
			name,
			userId: options.userId,
			reason: "saved",
			...(options.label ? { label: options.label } : {}),
		});
		await collections.liveDocuments.updateOne(
			{ _id: live._id },
			{ $unset: { pendingSnapshot: "" } }
		);
		return done.kind === "stored" ? "saved" : "unchanged";
	}
	const deadline = Date.now() + (options.waitMs ?? WAIT_MS);
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const now = (await latestVersionOf(conversationId, name))?.sha256;
		if (now && now !== before) return "saved";
	}
	await collections.liveDocuments.updateOne({ _id: live._id }, { $unset: { pendingSnapshot: "" } });
	return "unchanged";
}
