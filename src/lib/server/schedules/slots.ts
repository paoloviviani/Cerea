import { collections } from "#lib/server/database.ts";
import {
	ownerFilterValue,
	ownerIdentity,
	ownerKeysFor,
	ownerMatch,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * The per-user schedule count behind the cap: one `{ _id: userId, count }` row, moved with atomic
 * conditional updates, so two creates racing for the last slot cannot both get it.
 * Rows are the truth; the counter is rebuilt from them whenever it is missing (a user whose
 * schedules predate it, or a merge that moved rows), and by the backfill migration.
 */

function isDuplicateKey(err: unknown): boolean {
	return (err as { code?: number } | null)?.code === 11000;
}

/** Creates the counter from the rows if it does not exist yet. */
async function ensureCounter(userId: OwnerKey): Promise<void> {
	const _id = await counterId(userId);
	if (await collections.scheduleCounts.findOne({ _id }, { projection: { _id: 1 } })) return;
	// Counted from the rows under every key of the owner (ADR 0161).
	const count = await collections.schedules.countDocuments({
		userId: await ownerFilterValue(userId),
	});
	try {
		await collections.scheduleCounts.updateOne(
			{ _id },
			{ $setOnInsert: { count } },
			{ upsert: true }
		);
	} catch (err) {
		// A racing create seeded it first: its value stands.
		if (!isDuplicateKey(err)) throw err;
	}
	// A counter left under another key is stale: the new one was seeded from the rows.
	const stale = (await ownerKeysFor(userId)).filter((k) => ownerIdentity(k) !== ownerIdentity(_id));
	if (stale.length > 0) await collections.scheduleCounts.deleteMany({ _id: { $in: stale } });
}

/** The counter is the row whose `_id` is the owner's write key. */
const counterId = (userId: OwnerKey) => writeOwnerKey(userId);

/**
 * A counter higher than the rows is only a leak once it has sat still this long. Straight after a
 * claim the row it paid for is usually still being inserted, so rows < count is normal in flight.
 */
export const HEAL_AFTER_MS = 60_000;

async function tryClaim(userId: OwnerKey, cap: number): Promise<boolean> {
	const claimed = await collections.scheduleCounts.findOneAndUpdate(
		{ _id: await counterId(userId), count: { $lt: cap } },
		{ $inc: { count: 1 }, $set: { movedAt: new Date() } }
	);
	return claimed !== null;
}

/**
 * Corrects a counter that is higher than the rows really are (a slot leaked by a crash between
 * claim and insert, or between delete and release). Downward only, only if the counter still
 * holds the value that was read, and only once it has not moved for HEAL_AFTER_MS: claims whose
 * insert is still in flight make the rows lag the counter, and lowering it then would hand their
 * slots to other creates. Returns whether it fixed.
 */
export async function healScheduleCount(userId: OwnerKey): Promise<boolean> {
	const _id = await counterId(userId);
	const row = await collections.scheduleCounts.findOne({ _id });
	if (!row) return false;
	const cutoff = new Date(Date.now() - HEAL_AFTER_MS);
	if (row.movedAt && row.movedAt > cutoff) return false;
	const real = await collections.schedules.countDocuments({
		userId: await ownerFilterValue(userId),
	});
	if (row.count <= real) return false;
	const { modifiedCount } = await collections.scheduleCounts.updateOne(
		{
			_id,
			count: row.count,
			$or: [{ movedAt: { $exists: false } }, { movedAt: { $lte: cutoff } }],
		},
		{ $set: { count: real } }
	);
	return modifiedCount === 1;
}

/** Takes one slot if the user is under `cap`. False means the cap is reached; nothing changed. */
export async function claimScheduleSlot(userId: OwnerKey, cap: number): Promise<boolean> {
	await ensureCounter(userId);
	if (await tryClaim(userId, cap)) return true;
	// At the cap by the counter: make sure the counter is not just stale, then retry once.
	return (await healScheduleCount(userId)) && (await tryClaim(userId, cap));
}

/** Gives a slot back: a schedule was deleted, or its insert failed. Never goes below zero. */
export async function releaseScheduleSlot(userId: OwnerKey, by = 1): Promise<void> {
	await collections.scheduleCounts.updateOne(
		{ _id: await counterId(userId), count: { $gte: by } },
		{ $inc: { count: -by }, $set: { movedAt: new Date() } }
	);
}

/** Drops the counter with the account. */
export async function dropScheduleCount(userId: OwnerKey): Promise<void> {
	const keys = await ownerKeysFor(userId);
	await collections.scheduleCounts.deleteMany({ _id: ownerMatch(keys) });
}
