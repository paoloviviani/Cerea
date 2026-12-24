/**
 * The lock a token refresh runs under. A refresh token is sent to the provider once, so an answer
 * that cannot be stored is kept here, and its lock row with it: this process's next request for the
 * same key uses and stores it, and no other process refreshes while the row lasts. The row is never
 * extended. Once it has run out (or this process has restarted) another process reads the spent
 * token, the provider refuses it, and that sign-in ends.
 *
 * What is kept is dropped once the access token it holds has run out, and never before the lock row
 * has: the row alone is too short, as this process can still use and store the answer afterwards.
 */
import type { ObjectId } from "mongodb";
import { acquireLock, LOCK_LIFE_MS, releaseLock } from "#lib/migrations/lock.ts";
import { logger } from "#lib/server/logger.ts";

const KEPT = 1_000;
const TRIES = 3;
const RETRY_MS = 100;
/** The longest delay a timer takes. */
const MAX_DELAY_MS = 2 ** 31 - 1;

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

/**
 * Until when a copy of an access token is used: a minute short of its end, or half of the time left
 * when it is received if that is less, so a short-lived token does not count as run out at once.
 */
export function tokenUseEnd(endsAt: Date, receivedMs = Date.now()): Date {
	const margin = Math.max(0, Math.min(60_000, (endsAt.getTime() - receivedMs) / 2));
	return new Date(endsAt.getTime() - margin);
}

export interface RefreshLock<T> {
	/** Tokens not stored yet. Set on the provider's answer, cleared once the database has it. */
	unstored?: T;
	/** Releases the lock, unless something is still unstored. */
	release(): Promise<void>;
}

export class RefreshLocks<T> {
	private readonly held = new Map<
		string,
		{ value: T; lockId?: ObjectId; until: number; timer: NodeJS.Timeout }
	>();

	/** `hide` and `show` turn a value into the form it is held in, and back. */
	constructor(
		private readonly options: {
			expiresAt: (value: T) => Date;
			hide?: (value: T) => T;
			show?: (value: T) => T;
		}
	) {}

	/** What is kept for `key`, without taking the lock. */
	kept(key: string): T | undefined {
		const entry = this.held.get(key);
		return entry && (this.options.show?.(entry.value) ?? entry.value);
	}

	/** Drops what is kept for `key`, and releases the lock row kept with it. */
	async forget(key: string): Promise<void> {
		const lockId = this.held.get(key)?.lockId;
		this.drop(key);
		if (lockId) await this.free(key, lockId);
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
			unstored: this.kept(key),
			release: async () => {
				this.drop(key);
				if (lock.unstored !== undefined) {
					this.keep(key, lock.unstored, id, until);
					return;
				}
				await this.free(key, id);
			},
		};
		return lock;
	}

	private keep(key: string, value: T, lockId: ObjectId, until: number): void {
		const life = Math.max(until, this.options.expiresAt(value).getTime()) - Date.now();
		const timer = setTimeout(() => this.held.delete(key), Math.min(life, MAX_DELAY_MS));
		timer.unref();
		this.held.set(key, {
			value: this.options.hide?.(value) ?? value,
			lockId,
			until,
			timer,
		});
		if (this.held.size > KEPT) this.drop(this.held.keys().next().value as string);
	}

	private drop(key: string): void {
		clearTimeout(this.held.get(key)?.timer);
		this.held.delete(key);
	}

	/** A lock that cannot be released runs out by itself. */
	private async free(key: string, lockId: ObjectId): Promise<void> {
		await retried(() => releaseLock(key, lockId)).catch((err) =>
			logger.warn({ err }, "Could not release the token refresh lock")
		);
	}
}
