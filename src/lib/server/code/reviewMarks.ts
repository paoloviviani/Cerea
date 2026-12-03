/**
 * Keep and Revert marks of the /code change review, stored per user in the `codeReviewMarks`
 * collection (unique on userId, deviceId, sessionId, turn, path) so they follow the user from
 * phone to laptop. Marks are a record of what was reviewed, never of file content. Deleted with
 * the session, merged and erased with the account (identity/userKeyedCollections), and expired
 * after a year without a touch.
 */
import type { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "$lib/server/database";

/** Rows one session may hold: a bound, not a feature. */
export const MAX_MARK_ROWS_PER_SESSION = 2000;

export const reviewMarkSchema = z.object({
	turn: z.string().trim().min(1).max(256),
	path: z.string().min(1).max(4096),
	pair: z.string().max(64),
	kept: z.boolean(),
	deleted: z.boolean().default(false),
	keptHunks: z.array(z.string().max(64)).max(500),
	reverted: z.array(z.string().max(64)).max(500),
});
export type ReviewMarkInput = z.infer<typeof reviewMarkSchema>;

export interface ReviewMark {
	pair: string;
	kept: boolean;
	deleted: boolean;
	keptHunks: string[];
	reverted: string[];
}

export async function listReviewMarks(
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	turn: string
): Promise<Record<string, ReviewMark>> {
	const rows = await collections.codeReviewMarks
		.find({ userId, deviceId, sessionId, turn })
		.limit(MAX_MARK_ROWS_PER_SESSION)
		.toArray();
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
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	input: ReviewMarkInput
): Promise<boolean> {
	const key = { userId, deviceId, sessionId, turn: input.turn, path: input.path };
	const exists = await collections.codeReviewMarks.countDocuments(key, { limit: 1 });
	if (
		!exists &&
		(await collections.codeReviewMarks.countDocuments(
			{ userId, deviceId, sessionId },
			{ limit: MAX_MARK_ROWS_PER_SESSION }
		)) >= MAX_MARK_ROWS_PER_SESSION
	) {
		return false;
	}
	const now = new Date();
	await collections.codeReviewMarks.updateOne(
		key,
		{
			$set: {
				pair: input.pair,
				kept: input.kept,
				deleted: input.deleted,
				keptHunks: input.keptHunks,
				reverted: input.reverted,
				updatedAt: now,
			},
			$setOnInsert: { createdAt: now },
		},
		{ upsert: true }
	);
	return true;
}

/** The session is gone: so are its review marks. */
export async function deleteSessionReviewMarks(
	userId: ObjectId,
	deviceId: string,
	sessionId: string
): Promise<void> {
	await collections.codeReviewMarks.deleteMany({ userId, deviceId, sessionId });
}
