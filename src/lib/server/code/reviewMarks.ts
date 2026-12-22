/**
 * Keep and Revert marks of the /code change review, stored per user in the `codeReviewMarks`
 * collection (unique on userId, deviceId, sessionId, turn, path) so they follow the user from
 * phone to laptop. Marks are a record of what was reviewed, never of file content. Deleted with
 * the session, merged and erased with the account (identity/userKeyedCollections), and expired
 * after a year without a touch.
 */
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { reviewMarkSchema } from "#lib/codeContract.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { withOwnerSet, writeOwnedRow } from "#lib/server/identity/ownedRow.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** Rows one session may hold: a bound, not a feature. */
export const MAX_MARK_ROWS_PER_SESSION = 2000;

// The schema is part of the panel's contract (`#lib/codeContract.ts`); re-exported here for the store.
export { reviewMarkSchema };
export type ReviewMarkInput = z.infer<typeof reviewMarkSchema>;

export interface ReviewMark {
	pair: string;
	kept: boolean;
	deleted: boolean;
	keptHunks: string[];
	reverted: string[];
}

export async function listReviewMarks(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string,
	turn: string
): Promise<Record<string, ReviewMark>> {
	const rows = await collections.codeReviewMarks
		.find({ userId: await ownerFilterValue(userId), deviceId, sessionId, turn })
		.limit(MAX_MARK_ROWS_PER_SESSION)
		.toArray();
	// One file under both keys (ADR 0161): the row under the write key is read last, so it wins.
	const key = String(await writeOwnerKey(userId));
	rows.sort((a, b) => Number(String(a.userId) === key) - Number(String(b.userId) === key));
	const out: Record<string, ReviewMark> = {};
	for (const r of rows) {
		out[r.path] = {
			pair: r.pair,
			kept: r.kept === true,
			deleted: r.deleted === true,
			keptHunks: r.keptHunks ?? [],
			reverted: r.reverted ?? [],
		};
	}
	return out;
}

/** Saves one file's marks (replacing the row); false when the session is at its row bound. */
export async function saveReviewMark(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string,
	input: ReviewMarkInput
): Promise<boolean> {
	const owner = await ownerFilterValue(userId);
	const rest = { deviceId, sessionId, turn: input.turn, path: input.path };
	const exists = await collections.codeReviewMarks.countDocuments(
		{ userId: owner, ...rest },
		{ limit: 1 }
	);
	if (
		!exists &&
		(await collections.codeReviewMarks.countDocuments(
			{ userId: owner, deviceId, sessionId },
			{ limit: MAX_MARK_ROWS_PER_SESSION }
		)) >= MAX_MARK_ROWS_PER_SESSION
	) {
		return false;
	}
	const now = new Date();
	const update = {
		$set: {
			pair: input.pair,
			kept: input.kept,
			deleted: input.deleted,
			keptHunks: input.keptHunks,
			reverted: input.reverted,
			updatedAt: now,
		},
		$setOnInsert: { createdAt: now },
	};
	await writeOwnedRow(collections.codeReviewMarks, userId, rest, (filter, set) =>
		collections.codeReviewMarks.updateOne(filter, withOwnerSet(update, set), { upsert: true })
	);
	return true;
}

/** The session is gone: so are its review marks. */
export async function deleteSessionReviewMarks(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<void> {
	await collections.codeReviewMarks.deleteMany({
		userId: await ownerFilterValue(userId),
		deviceId,
		sessionId,
	});
}
