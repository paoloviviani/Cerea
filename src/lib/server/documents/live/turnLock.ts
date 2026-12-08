import type { ObjectId } from "mongodb";
import { logger } from "$lib/server/logger";
import { euroOfficeConfig } from "$lib/server/euroOffice/config";
import { syncOpenEditor } from "$lib/server/euroOffice/commandService";
import type { LiveDocument } from "$lib/types/LiveDocument";
import { collections } from "$lib/server/database";
import { getLive } from "./liveDocumentStore";

/**
 * The user and the assistant take turns on a file (ADR 0135, "Amendment: turn-based editing").
 *
 * When the assistant first reads or writes a file that has an editor open during a turn, the open
 * editors save into the working copy (a forced save), the lock is recorded on the live document and
 * the user's editors go to reading (the page does that: it sees the lock in the status route and
 * reopens the file in reading, which the open route records), the editors save one last time, and the
 * assistant then works on the working copy with the ordinary
 * document engine. When the turn ends, for any reason, the lock is released and the page reopens the
 * editor on the result.
 *
 * A turn that does not touch the file locks nothing, and a file with no editor open is never locked
 * (no editor, no waiting: the tools behave as they always did).
 *
 * The lock is a lease. The server that holds it renews it every `timing.heartbeatMs` while the turn runs;
 * a server that dies leaves a lock that stops counting after `timing.leaseMs`, so the user's editor is
 * never stuck. The editor-specific part is one call (`syncOpenEditor`: the forced save) and the
 * page's own reopening; everything else here is editor-neutral.
 */

/**
 * `leaseMs`: how long a lock holds without being renewed. `heartbeatMs`: how often the running turn
 * renews it. `closeWaitMs`: how long the first read waits for the user's editors to close after the
 * lock (the page reopens them on its next status check); `settleMs`: how long after the first reopening
 * the other windows of the user get; `pollMs`: how often that wait looks.
 * Mutable only for the tests.
 */
export const timing = {
	leaseMs: 90_000,
	heartbeatMs: 20_000,
	closeWaitMs: 16_000,
	settleMs: 2_200,
	resyncMs: 2_000,
	pollMs: 250,
};

export function lockActive(
	live: Pick<LiveDocument, "turnLock"> | null | undefined,
	now = Date.now()
): boolean {
	return !!live?.turnLock && live.turnLock.leaseUntil.getTime() > now;
}

type Held = {
	conversationId: ObjectId;
	name: string;
	messageId: string;
	timer: ReturnType<typeof setInterval>;
};
/** The locks this server holds for running turns, by `conversation:name:message`. */
const held = new Map<string, Held>();
/** Locks being taken (a turn's parallel tool calls share one). */
const taking = new Map<string, Promise<boolean>>();

const keyOf = (conversationId: ObjectId, name: string, messageId: string) =>
	`${conversationId.toString()}:${name}:${messageId}`;

async function renew(conversationId: ObjectId, name: string, messageId: string): Promise<boolean> {
	const res = await collections.liveDocuments.updateOne(
		{ conversationId, name, "turnLock.messageId": messageId },
		{ $set: { "turnLock.leaseUntil": new Date(Date.now() + timing.leaseMs) } }
	);
	return res.matchedCount > 0;
}

function keepHolding(conversationId: ObjectId, name: string, messageId: string) {
	const key = keyOf(conversationId, name, messageId);
	if (held.has(key)) return;
	const timer = setInterval(() => {
		void renew(conversationId, name, messageId)
			.then((still) => {
				// Taken away (released by the turn's end, or by another turn): stop renewing.
				if (!still) stopHolding(key);
			})
			.catch((err) => logger.warn({ err: (err as Error)?.message }, "turn_lock_renew_failed"));
	}, timing.heartbeatMs);
	timer.unref?.();
	held.set(key, { conversationId, name, messageId, timer });
}

function stopHolding(key: string) {
	const entry = held.get(key);
	if (!entry) return;
	clearInterval(entry.timer);
	held.delete(key);
}

/**
 * Take the file for the assistant's turn, once per turn and file. Resolves true when the user's
 * editors were locked out (the working copy is then up to date), false when there was nothing to
 * lock (not configured, no editor open): the caller does what it always did.
 */
export async function lockForAssistantTurn(
	call: { conversationId?: ObjectId; messageId?: string; abortSignal?: AbortSignal },
	name: string
): Promise<boolean> {
	const { conversationId, messageId } = call;
	if (!conversationId || !messageId || !euroOfficeConfig()) return false;
	const key = keyOf(conversationId, name, messageId);
	// Being taken by a call of this turn: wait for it (parallel tool calls share one lock).
	const pending = taking.get(key);
	if (pending) return pending;
	if (held.has(key)) {
		// Already the turn's: say it is still going on.
		await renew(conversationId, name, messageId).catch(() => undefined);
		return true;
	}
	const run = takeLock(call as Required<Pick<typeof call, "conversationId" | "messageId">>, name)
		.catch((err) => {
			logger.warn({ err: (err as Error)?.message }, "turn_lock_failed");
			return false;
		})
		.finally(() => taking.delete(key));
	taking.set(key, run);
	return run;
}

async function takeLock(
	call: { conversationId: ObjectId; messageId: string; abortSignal?: AbortSignal },
	name: string
): Promise<boolean> {
	const { conversationId, messageId } = call;
	const before = await getLive(conversationId, name);
	if (!before || before.sessions.length === 0) return false;
	if (call.abortSignal?.aborted) return false;

	// 1. The editors save what the user typed into the working copy (an editor the server no
	//    longer knows is forgotten here).
	await syncOpenEditor(conversationId, name).catch(() => undefined);
	const open = await getLive(conversationId, name);
	if (!open || open.sessions.length === 0) return false;

	// 2. The lock: from here the page puts the user's editors in reading.
	const now = Date.now();
	const keys = open.sessions.map((s) => s.key);
	await collections.liveDocuments.updateOne(
		{ conversationId, name },
		{
			$set: {
				turnLock: {
					messageId,
					keys,
					lockedAt: new Date(now),
					leaseUntil: new Date(now + timing.leaseMs),
				},
				// Kept after the turn: the editors' closing saves come seconds later (callback.ts).
				lockedKeys: [...new Set([...(open.lockedKeys ?? []), ...keys])].slice(-10),
			},
		}
	);
	keepHolding(conversationId, name, messageId);
	call.abortSignal?.addEventListener(
		"abort",
		() => void releaseTurnLock(conversationId, messageId, name),
		{ once: true }
	);

	// 3. The page reopens the editor in reading (a request for the file while locked), or the
	//    editors went away. Another window of the user reopens within one status check of the
	//    first: give it that long.
	const deadline = Date.now() + timing.closeWaitMs;
	let reopened = false;
	let lastSync = Date.now();
	for (;;) {
		const live = await getLive(conversationId, name);
		if (!live?.turnLock || live.turnLock.messageId !== messageId) return false;
		reopened = !!live.turnLock.reopenedAt;
		if (reopened || !live.sessions.some((s) => keys.includes(s.key))) break;
		if (Date.now() >= deadline) {
			logger.warn({ name }, "turn_lock_editors_did_not_reopen");
			break;
		}
		// While the page lets the editor send its last words (input stopped), keep asking it to save: once
		// the server has them, the working copy has them before the editor goes away.
		if (Date.now() - lastSync >= timing.resyncMs) {
			lastSync = Date.now();
			await syncOpenEditor(conversationId, name, { waitMs: 3000 }).catch(() => undefined);
			continue;
		}
		await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
	}
	if (reopened) await new Promise((resolve) => setTimeout(resolve, timing.settleMs));

	// 4. Their last words: one more save of whatever the editors still hold, then the assistant
	//    starts from the working copy as it is. From here a late save of theirs no longer moves it.
	await syncOpenEditor(conversationId, name).catch(() => undefined);
	const armed = await collections.liveDocuments.updateOne(
		{ conversationId, name, "turnLock.messageId": messageId },
		[{ $set: { "turnLock.sha": "$workingSha" } }]
	);
	return armed.matchedCount > 0;
}

/**
 * Give the file back: the turn ended (finished, failed, stopped). `name` limits it to one file; the
 * turn's end passes none and releases every file of the turn.
 */
export async function releaseTurnLock(
	conversationId: ObjectId,
	messageId: string,
	name?: string
): Promise<void> {
	for (const [key, entry] of held) {
		if (
			entry.conversationId.equals(conversationId) &&
			entry.messageId === messageId &&
			(name === undefined || entry.name === name)
		) {
			stopHolding(key);
		}
	}
	try {
		await collections.liveDocuments.updateMany(
			{
				conversationId,
				"turnLock.messageId": messageId,
				...(name === undefined ? {} : { name }),
			},
			{ $unset: { turnLock: "" } }
		);
	} catch (err) {
		// The lease runs out by itself.
		logger.warn({ err: (err as Error)?.message }, "turn_lock_release_failed");
	}
}

/**
 * What a save from an editing session means to the turn lock. `settling`: the lock is taken but
 * not armed, the editor is still saying its last words (they move the working copy). `late`: the
 * lock is armed or already released, and the editor was one the lock closed: nothing it says may
 * become the working copy any more (the assistant read, or wrote, from the working copy as it was).
 * `none`: not a locked session.
 */
export function lockedSaveRule(
	live: LiveDocument | null,
	sessionKey: string
): "none" | "settling" | "late" {
	if (!live) return "none";
	const lock = live.turnLock;
	if (lock?.keys.includes(sessionKey)) return lock.sha ? "late" : "settling";
	return live.lockedKeys?.includes(sessionKey) ? "late" : "none";
}

/** The editor's closing report came: it has nothing more to say, forget it was one the lock closed. */
export async function forgetLockedKey(
	conversationId: ObjectId,
	name: string,
	key: string
): Promise<void> {
	await collections.liveDocuments.updateOne(
		{ conversationId, name, lockedKeys: key },
		{ $pull: { lockedKeys: key } }
	);
}

export const __test = { held, taking };
