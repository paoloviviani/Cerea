import { collections } from "#lib/server/database.ts";
import { ObjectId } from "mongodb";
import type { Semaphores } from "#lib/types/Semaphore.ts";

/*
 * Not on the lease primitive (`#lib/server/jobs`, ADR 0153), on purpose: this lock's semantics are
 * not a lease's. The row's `_id` is the lock id that callers and specs hold; a lock that ran out is
 * taken over only when Mongo's TTL monitor has deleted its row (`deleteAt`), and `isDBLocked` is
 * "the row still exists", which is what a waiting instance polls on start-up. A lease would
 * take an expired lock at once and count only live ones, a change to when a second instance may
 * run migrations that is not worth making for the sake of sharing code.
 */

/** How long a lock row lasts unless it is released or refreshed. */
export const LOCK_LIFE_MS = 1000 * 60 * 3;

/**
 * Returns the lock id if the lock was acquired, false if another holds it. Any other database error
 * is thrown: it says nothing about who holds the lock.
 */
export async function acquireLock(key: Semaphores | string): Promise<ObjectId | false> {
	try {
		const id = new ObjectId();

		const insert = await collections.semaphores.insertOne({
			_id: id,
			key,
			createdAt: new Date(),
			updatedAt: new Date(),
			deleteAt: new Date(Date.now() + LOCK_LIFE_MS),
		});

		return insert.acknowledged ? id : false; // true if the document was inserted
	} catch (e) {
		// unique index violation, so there must already be a lock
		if ((e as { code?: number }).code === 11000) return false;
		throw e;
	}
}

export async function releaseLock(key: Semaphores | string, lockId: ObjectId) {
	await collections.semaphores.deleteOne({
		_id: lockId,
		key,
	});
}

export async function isDBLocked(key: Semaphores | string): Promise<boolean> {
	const res = await collections.semaphores.countDocuments({
		key,
	});
	return res > 0;
}

export async function refreshLock(key: Semaphores | string, lockId: ObjectId): Promise<boolean> {
	const result = await collections.semaphores.updateOne(
		{
			_id: lockId,
			key,
		},
		{
			$set: {
				updatedAt: new Date(),
				deleteAt: new Date(Date.now() + 1000 * 60 * 3), // 3 minutes
			},
		}
	);

	return result.matchedCount > 0;
}
