/**
 * One browser task at a time on a machine, as a lease on the device row (ADR 0116).
 *
 * In memory it would only hold within one server process; a second pod, or a restart that lost
 * the set, would run two tasks in one browser. The lease is a field on the device document taken
 * with one atomic update: it is free when absent or past its `until`, and the holder renews it
 * while the task runs, so a crashed holder frees the machine within a minute on its own.
 */

import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { keepAlive, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export const LEASE_TTL_MS = 60_000;
const RENEW_EVERY_MS = 20_000;

export interface Lease {
	release(): Promise<void>;
	/**
	 * Whether this task still holds the machine: renewed within the TTL, and the row still names
	 * it and has not run out. A holder that cannot renew (the database is unreachable) loses it.
	 */
	check(): Promise<boolean>;
}

export interface LeaseStore {
	acquire(deviceId: string, userId: ObjectId, holder: string): Promise<Lease | null>;
}

/** The lease on the device row: gone when released, so `browserLease` is absent, never empty. */
const LEASE: JobFields = {
	until: "browserLease.until",
	owner: "browserLease.holder",
	unset: "browserLease",
};

export const mongoLeaseStore: LeaseStore = {
	async acquire(deviceId, userId, holder) {
		const _id = new ObjectId(deviceId);
		const now = new Date();
		// Under either key (ADR 0161); the `ObjectId` itself while the re-key is off.
		const owner = await ownerFilterValue(userId);
		const taken = await collections.codeDevices.updateOne(
			{ _id, userId: owner, ...lease.free(LEASE, now) },
			lease.take(LEASE, holder, now, LEASE_TTL_MS)
		);
		if (taken.modifiedCount !== 1) return null;
		let renewedAt = now.getTime();
		const stopRenewing = keepAlive(RENEW_EVERY_MS, async () => {
			const held = await lease.renew(
				collections.codeDevices,
				LEASE,
				{ _id, userId: owner },
				{ owner: holder, ttlMs: LEASE_TTL_MS }
			);
			if (held) renewedAt = Date.now();
			return held;
		});
		return {
			async check() {
				if (Date.now() - renewedAt >= LEASE_TTL_MS) return false;
				return lease
					.stillMine(collections.codeDevices, LEASE, { _id, userId: owner }, holder)
					.catch(() => false);
			},
			async release() {
				stopRenewing();
				await lease
					.release(collections.codeDevices, LEASE, { _id, userId: owner }, { owner: holder })
					.catch(() => undefined);
			},
		};
	},
};

/** An in-process store for tests of callers that need no database. */
export function memoryLeaseStore(): LeaseStore {
	const held = new Set<string>();
	return {
		async acquire(deviceId) {
			if (held.has(deviceId)) return null;
			held.add(deviceId);
			return { release: async () => void held.delete(deviceId), check: async () => true };
		},
	};
}
