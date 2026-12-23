/**
 * The lock a token refresh runs under. A refresh token is sent to the provider once, so an answer
 * that cannot be stored is kept here, and its lock row with it: this process's next request for the
 * same key uses and stores it, and no other process refreshes while the row lasts. The row is never
 * extended. Once it has run out (or this process has restarted) another process reads the spent
 * token, the provider refuses it, and that sign-in ends.
 */
import type { ObjectId } from "mongodb";
import { acquireLock, LOCK_LIFE_MS, releaseLock } from "#lib/migrations/lock.ts";
import { logger } from "#lib/server/logger.ts";

const KEPT = 1_000;
const TRIES = 3;
const RETRY_MS = 100;

/** A database write worth a few tries: what depends on it cannot be made again. */
export async function retried<T>(op: () => Promise<T>): Promise<T> {
	for (let left = TRIES; ; left -= 1) {
		try {
			return await op();
		} catch (err) {
			if (left <= 1) throw err;
			await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
		}
	}
}

export interface RefreshLock<T> {
	/** Tokens not stored yet. Set on the provider's answer, cleared once the database has it. */
	unstored?: T;
	/** Releases the lock, unless something is still unstored. */
	release(): Promise<void>;
}

export class RefreshLocks<T> {
	private readonly held = new Map<string, { value: T; lockId?: ObjectId; until: number }>();

	/** What is kept for `key`, without taking the lock. */
	kept(key: string): T | undefined {
		return this.held.get(key)?.value;
	}

	/** The lock, or false while another request or process has it. Database errors are thrown. */
	async take(key: string): Promise<RefreshLock<T> | false> {
		const entry = this.held.get(key);
		let lockId = entry && Date.now() < entry.until ? entry.lockId : undefined;
		let until = entry?.until ?? 0;
		if (lockId && entry) {
			// Ours already: taken before any await, so only one request gets it.
			entry.lockId = undefined;
		} else {
			until = Date.now() + LOCK_LIFE_MS;
			const acquired = await acquireLock(key);
			if (!acquired) return false;
			lockId = acquired;
		}
		const id = lockId;
		const lock: RefreshLock<T> = {
			unstored: this.held.get(key)?.value,
			release: async () => {
				this.held.delete(key);
				if (lock.unstored !== undefined) {
					this.held.set(key, { value: lock.unstored, lockId: id, until });
					if (this.held.size > KEPT) this.held.delete(this.held.keys().next().value as string);
					return;
				}
				// A lock that cannot be released runs out by itself.
				await retried(() => releaseLock(key, id)).catch((err) =>
					logger.warn({ err }, "Could not release the token refresh lock")
				);
			},
		};
		return lock;
	}
}
