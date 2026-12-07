import type { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import { editorIsOpen, lockIsActive } from "./store";

/**
 * Stand-in for the turn lock of `feat/turn-editing` (ADR 0135, amended: turn-based), behind the
 * same shape: `lockForAssistantTurn(call, name)`, `releaseTurnLock(conversationId, messageId, name?)`,
 * `lockActive`. That branch keys its lock on a live Office document and Euro-Office's forced save;
 * this one keys it on a text artifact and the pane editor's own save. When the two land together
 * the editor-specific part is the one `takeLock` below (the wait for the editor's last save), and
 * everything else is the same lease: renewed every `heartbeatMs` while the turn runs, counted only
 * while `leaseUntil` is in the future, so a server that dies never leaves an editor stuck.
 *
 * The first read or write of the artifact in a turn locks every editor that is open on it: they
 * save (a `user` version, "Before the assistant's changes") and go read-only; the turn then reads
 * the saved text. A turn that does not touch the artifact locks nothing, and an artifact with no
 * editor open is never locked.
 */
export const timing = {
	leaseMs: 90_000,
	heartbeatMs: 20_000,
	/** How long the first touch waits for the open editors to save. */
	ackWaitMs: 10_000,
	pollMs: 250,
};

export const lockActive = lockIsActive;

type Held = {
	conversationId: ObjectId;
	identifier: string;
	messageId: string;
	timer: ReturnType<typeof setInterval>;
};
const held = new Map<string, Held>();
const taking = new Map<string, Promise<boolean>>();
const keyOf = (c: ObjectId, name: string, m: string) => `${c.toString()}:${name}:${m}`;

async function renew(conversationId: ObjectId, identifier: string, messageId: string) {
	const res = await collections.conversations.updateOne(
		{
			_id: conversationId,
			artifactEditors: { $elemMatch: { identifier, "lock.messageId": messageId } },
		},
		{ $set: { "artifactEditors.$[e].lock.leaseUntil": new Date(Date.now() + timing.leaseMs) } },
		{ arrayFilters: [{ "e.identifier": identifier, "e.lock.messageId": messageId }] }
	);
	return res.modifiedCount > 0;
}

function keepHolding(conversationId: ObjectId, identifier: string, messageId: string) {
	const key = keyOf(conversationId, identifier, messageId);
	if (held.has(key)) return;
	const timer = setInterval(() => {
		void renew(conversationId, identifier, messageId)
			.then((still) => {
				if (!still) stopHolding(key);
			})
			.catch((err) => logger.warn({ err: (err as Error)?.message }, "artifact_lock_renew_failed"));
	}, timing.heartbeatMs);
	timer.unref?.();
	held.set(key, { conversationId, identifier, messageId, timer });
}

function stopHolding(key: string) {
	const entry = held.get(key);
	if (!entry) return;
	clearInterval(entry.timer);
	held.delete(key);
}

async function editorsOf(conversationId: ObjectId, identifier: string) {
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { artifactEditors: 1 } }
	);
	return (conv?.artifactEditors ?? []).filter((r) => r.identifier === identifier);
}

/**
 * Take the artifact for the assistant's turn, once per turn and artifact. Resolves true when the
 * user's editors were locked out and have saved (the stored text is then current), false when
 * there was nothing to lock: the caller does what it always did.
 */
export async function lockForAssistantTurn(
	call: { conversationId?: ObjectId; messageId?: string; abortSignal?: AbortSignal },
	name: string
): Promise<boolean> {
	const { conversationId, messageId } = call;
	if (!conversationId || !messageId) return false;
	const key = keyOf(conversationId, name, messageId);
	const pending = taking.get(key);
	if (pending) return pending;
	if (held.has(key)) {
		await renew(conversationId, name, messageId).catch(() => undefined);
		return true;
	}
	const run = takeLock({ conversationId, messageId, abortSignal: call.abortSignal }, name)
		.catch((err) => {
			logger.warn({ err: (err as Error)?.message }, "artifact_lock_failed");
			return false;
		})
		.finally(() => taking.delete(key));
	taking.set(key, run);
	return run;
}

async function takeLock(
	call: { conversationId: ObjectId; messageId: string; abortSignal?: AbortSignal },
	identifier: string
): Promise<boolean> {
	const { conversationId, messageId } = call;
	const open = (await editorsOf(conversationId, identifier)).filter((r) => editorIsOpen(r));
	if (open.length === 0) return false;
	const keys = open.map((r) => r.key);
	await collections.conversations.updateOne(
		{ _id: conversationId, "artifactEditors.key": { $in: keys } },
		{
			$set: {
				"artifactEditors.$[e].lock": {
					messageId,
					leaseUntil: new Date(Date.now() + timing.leaseMs),
				},
			},
		},
		{ arrayFilters: [{ "e.key": { $in: keys } }] }
	);
	keepHolding(conversationId, identifier, messageId);
	call.abortSignal?.addEventListener(
		"abort",
		() => void releaseTurnLock(conversationId, messageId, identifier),
		{ once: true }
	);
	// The editors' last words: each saves (or says it has nothing to save) and acknowledges.
	const deadline = Date.now() + timing.ackWaitMs;
	for (;;) {
		const now = await editorsOf(conversationId, identifier);
		const waiting = now.filter((r) => keys.includes(r.key) && editorIsOpen(r) && !r.lock?.ackAt);
		if (waiting.length === 0) return true;
		if (Date.now() >= deadline) {
			logger.warn({ identifier }, "artifact_lock_editors_did_not_save");
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
	}
}

/** Give the artifact back: the turn ended (finished, failed, stopped). No `name`: every artifact of the turn. */
export async function releaseTurnLock(
	conversationId: ObjectId,
	messageId: string,
	name?: string
): Promise<void> {
	for (const [key, entry] of held) {
		if (
			entry.conversationId.equals(conversationId) &&
			entry.messageId === messageId &&
			(name === undefined || entry.identifier === name)
		) {
			stopHolding(key);
		}
	}
	try {
		// Only a conversation with a lock of this turn: most turns never touched an editor.
		await collections.conversations.updateOne(
			{ _id: conversationId, "artifactEditors.lock.messageId": messageId },
			{ $unset: { "artifactEditors.$[e].lock": "" } },
			{
				arrayFilters: [
					{
						"e.lock.messageId": messageId,
						...(name === undefined ? {} : { "e.identifier": name }),
					},
				],
			}
		);
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "artifact_lock_release_failed");
	}
}

export const __test = { held, taking };
