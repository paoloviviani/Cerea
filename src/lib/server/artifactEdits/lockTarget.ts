import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { lease, type JobFields } from "#lib/server/jobs/index.ts";
import { logger } from "#lib/server/logger.ts";
import {
	registerLockTarget,
	timing,
	type LockTarget,
} from "#lib/server/documents/live/turnLock.ts";
import { editorIsOpen } from "./store";

/**
 * The text-document side of the turn lock (ADR 0135, amended: turn-based). The lock itself (lease,
 * heartbeat, once per turn and document, release at the turn's end) is `documents/live/turnLock.ts`;
 * this is what is specific to the pane's Markdown editor.
 *
 * The first read or write of the document in a turn locks every editor open on it: each sees the
 * lock on its next heartbeat, saves (a `user` version, "Before the assistant's changes") and goes
 * read-only, then acknowledges. The turn reads the saved text. A document with no editor open is
 * never locked.
 */
/** The lease inside the editors row's `lock`, owned by the turn's message id (see `TURN_LOCK`). */
const ARTIFACT_LOCK: JobFields = { until: "lock.leaseUntil", owner: "lock.messageId" };

export const artifactLockTarget: LockTarget = registerLockTarget({
	kind: "artifact",
	available: () => true,

	async take(call, identifier, hold) {
		const { conversationId, messageId } = call;
		const record = await collections.artifactEditors.findOne({ conversationId, identifier });
		const open = (record?.editors ?? []).filter((e) => editorIsOpen(e));
		if (open.length === 0) return false;
		const keys = open.map((e) => e.key);
		const now = Date.now();
		await collections.artifactEditors.updateOne(
			{ conversationId, identifier },
			{
				$set: {
					lock: {
						messageId,
						keys,
						lockedAt: new Date(now),
						leaseUntil: new Date(now + timing.leaseMs),
					},
				},
			}
		);
		hold();
		// The editors' last words: each saves (or says it has nothing to save) and acknowledges.
		const deadline = Date.now() + timing.ackWaitMs;
		for (;;) {
			const current = await collections.artifactEditors.findOne({ conversationId, identifier });
			if (!current?.lock || current.lock.messageId !== messageId) return false;
			const waiting = current.editors.filter(
				(e) => keys.includes(e.key) && editorIsOpen(e) && !e.ackAt
			);
			if (waiting.length === 0) return true;
			if (Date.now() >= deadline) {
				logger.warn({ identifier }, "artifact_lock_editors_did_not_save");
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
		}
	},

	async renew(conversationId: ObjectId, identifier: string, messageId: string) {
		return lease.renew(
			collections.artifactEditors,
			ARTIFACT_LOCK,
			{ conversationId, identifier },
			{ owner: messageId, ttlMs: timing.leaseMs }
		);
	},

	async release(conversationId: ObjectId, messageId: string, identifier?: string) {
		// Only a document with a lock of this turn: most turns never touched an editor.
		await collections.artifactEditors.updateMany(
			{
				conversationId,
				"lock.messageId": messageId,
				...(identifier === undefined ? {} : { identifier }),
			},
			{ $unset: { lock: "", "editors.$[].ackAt": "" } }
		);
	},
});
