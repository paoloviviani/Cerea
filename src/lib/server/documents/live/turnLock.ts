import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { syncOpenEditor } from "#lib/server/euroOffice/commandService.ts";
import type { LiveDocument } from "#lib/types/LiveDocument.ts";
import { collections } from "#lib/server/database.ts";
import { keepAlive, lease, type JobFields } from "#lib/server/jobs/index.ts";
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
 * The lock is editor-neutral: a *target* says how one kind of editor is closed out (`LockTarget`):
 * the Euro-Office target below (the live document, a forced save, the page reopening in reading)
 * and the text-document target (`artifactEdits/lockTarget.ts`: the pane's Markdown editor saves
 * and goes read-only). The lease, the heartbeat that renews it, once-per-turn-and-file, parallel
 * tool calls sharing one lock, and the release at the turn's end are the same for both.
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
	/** Text documents: how long the first touch waits for the open editors to save and acknowledge. */
	ackWaitMs: 10_000,
};

export function lockActive(
	live: Pick<LiveDocument, "turnLock"> | null | undefined,
	now = Date.now()
): boolean {
	return !!live?.turnLock && live.turnLock.leaseUntil.getTime() > now;
}

/** How one kind of editor is locked out of a file for the assistant's turn. */
export interface LockTarget {
	/** Part of the lock's key: files of different kinds may share a name. */
	kind: string;
	/** False when this kind of editor is not set up (nothing to lock). */
	available(): boolean;
	/**
	 * Lock the editors of this file out and collect their last words. Calls `hold()` once the
	 * lock is recorded (it then renews the lease while the turn runs and gives the file back if
	 * the turn is aborted). Resolves true when the editors were locked and are done.
	 */
	take(
		call: { conversationId: ObjectId; messageId: string; abortSignal?: AbortSignal },
		name: string,
		hold: () => void
	): Promise<boolean>;
	/** Push the lease on; false when this turn no longer holds the lock. */
	renew(conversationId: ObjectId, name: string, messageId: string): Promise<boolean>;
	/** Remove the lock of this turn (of one file, or every file of the turn). */
	release(conversationId: ObjectId, messageId: string, name?: string): Promise<void>;
}

type Held = {
	target: LockTarget;
	conversationId: ObjectId;
	name: string;
	messageId: string;
	stop: () => void;
};
/** The locks this server holds for running turns, by `kind:conversation:name:message`. */
const held = new Map<string, Held>();
/** Locks being taken (a turn's parallel tool calls share one). */
const taking = new Map<string, Promise<boolean>>();
/** Every kind of editor a turn may have locked (the turn's end releases all of them). */
const targets = new Set<LockTarget>();

export function registerLockTarget(target: LockTarget): LockTarget {
	targets.add(target);
	return target;
}

const keyOf = (target: LockTarget, conversationId: ObjectId, name: string, messageId: string) =>
	`${target.kind}:${conversationId.toString()}:${name}:${messageId}`;

function keepHolding(
	target: LockTarget,
	conversationId: ObjectId,
	name: string,
	messageId: string
) {
	const key = keyOf(target, conversationId, name, messageId);
	if (held.has(key)) return;
	const stop = keepAlive(timing.heartbeatMs, () => target.renew(conversationId, name, messageId), {
		// Taken away (released by the turn's end, or by another turn): stop renewing.
		onLost: () => stopHolding(key),
		onError: (err) => logger.warn({ err: (err as Error)?.message }, "turn_lock_renew_failed"),
	});
	held.set(key, { target, conversationId, name, messageId, stop });
}

function stopHolding(key: string) {
	const entry = held.get(key);
	if (!entry) return;
	entry.stop();
	held.delete(key);
}

/**
 * Take the file for the assistant's turn, once per turn and file. Resolves true when the user's
 * editors were locked out (the working copy is then up to date), false when there was nothing to
 * lock (not configured, no editor open): the caller does what it always did. `target` is the kind
 * of editor; Euro-Office when none is given.
 */
export async function lockForAssistantTurn(
	call: { conversationId?: ObjectId; messageId?: string; abortSignal?: AbortSignal },
	name: string,
	target: LockTarget = euroOfficeTarget
): Promise<boolean> {
	const { conversationId, messageId } = call;
	if (!conversationId || !messageId || !target.available()) return false;
	const key = keyOf(target, conversationId, name, messageId);
	// Being taken by a call of this turn: wait for it (parallel tool calls share one lock).
	const pending = taking.get(key);
	if (pending) return pending;
	if (held.has(key)) {
		// Already the turn's: say it is still going on.
		await target.renew(conversationId, name, messageId).catch(() => undefined);
		return true;
	}
	const full = { conversationId, messageId, abortSignal: call.abortSignal };
	const run = target
		.take(full, name, () => {
			keepHolding(target, conversationId, name, messageId);
			call.abortSignal?.addEventListener(
				"abort",
				() => void releaseTurnLock(conversationId, messageId, name),
				{ once: true }
			);
		})
		.catch((err) => {
			logger.warn({ err: (err as Error)?.message }, "turn_lock_failed");
			return false;
		})
		.finally(() => taking.delete(key));
	taking.set(key, run);
	return run;
}

/**
 * The lease inside the live document's `turnLock` (ADR 0153): the turn's message id owns it. Only
 * the renewal is the lease primitive's. Taking is not an acquire (`takeOffice` writes the lock
 * over whatever the row had, once the editors have been asked to save), and the release removes
 * the locks of every file of the turn in one `updateMany`: neither matches `lease.free`/`release`.
 */
export const TURN_LOCK: JobFields = { until: "turnLock.leaseUntil", owner: "turnLock.messageId" };

async function renewOffice(
	conversationId: ObjectId,
	name: string,
	messageId: string
): Promise<boolean> {
	return lease.renew(
		collections.liveDocuments,
		TURN_LOCK,
		{ conversationId, name },
		{ owner: messageId, ttlMs: timing.leaseMs }
	);
}

async function takeOffice(
	call: { conversationId: ObjectId; messageId: string; abortSignal?: AbortSignal },
	name: string,
	hold: () => void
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
	hold();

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

async function releaseOffice(
	conversationId: ObjectId,
	messageId: string,
	name?: string
): Promise<void> {
	await collections.liveDocuments.updateMany(
		{
			conversationId,
			"turnLock.messageId": messageId,
			...(name === undefined ? {} : { name }),
		},
		{ $unset: { turnLock: "" } }
	);
}

/** Euro-Office: the live document's lock, the forced save, the page's reopening in reading. */
export const euroOfficeTarget: LockTarget = registerLockTarget({
	kind: "office",
	available: () => !!euroOfficeConfig(),
	take: takeOffice,
	renew: renewOffice,
	release: releaseOffice,
});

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
	for (const target of targets) {
		try {
			await target.release(conversationId, messageId, name);
		} catch (err) {
			// The lease runs out by itself.
			logger.warn({ err: (err as Error)?.message, kind: target.kind }, "turn_lock_release_failed");
		}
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
