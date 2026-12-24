/**
 * Removing users' uploads. Apart from `userUploads.ts` so app sign-in can end a sign-in's uploads
 * without loading everything that reads a file.
 */
import type { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { releaseDigests } from "#lib/server/transfer/blobRefs.ts";
import type { TransferTicket, UserUpload } from "#lib/types/FileRegistry.ts";

/** A claim or a check this long without a sign of life was left by a process that died. */
export const STALE_MS = 2 * 60 * 1000;

/** A message has the upload, or a call that is alive is giving it to one. */
export function claimHeld(claim: NonNullable<UserUpload["claim"]>): boolean {
	if (claim.sentAt) return true;
	return claim.holders.length > 0 && claim.at.getTime() >= Date.now() - STALE_MS;
}

/** The same, as a filter: rows that `claimHeld` says no message has and no one is giving away. */
export const freeClaim = (now = new Date()) => ({
	$or: [
		{ "userUpload.claim": { $exists: false } },
		{
			"userUpload.claim.sentAt": { $exists: false },
			$or: [
				{ "userUpload.claim.at": { $lt: new Date(now.getTime() - STALE_MS) } },
				{ "userUpload.claim.holders": { $size: 0 } },
			],
		},
	],
});

/**
 * The row, its staged chunks, and its bytes unless something else of the owner names them. False,
 * and nothing removed, when a message took it, is taking it or waits with it: that is part of
 * the delete itself. `evenWaiting`: also one a message waits with.
 */
export async function removeUpload(
	row: TransferTicket,
	only: object = {},
	{ evenWaiting = false } = {}
): Promise<boolean> {
	const notKept = evenWaiting ? {} : { "userUpload.keptFor": { $exists: false } };
	const removed = await collections.transferTickets.findOneAndDelete({
		_id: row._id,
		$and: [freeClaim(), only, notKept],
	});
	if (!removed) return false;
	await collections.transferChunks.deleteMany({ uploadId: removed._id });
	if (removed.upload?.sha256) await releaseDigests(removed.userId, [removed.upload.sha256]);
	return true;
}

/** An app sign-in ended: what it uploaded and no message took goes with it. */
export async function endUploadsOfSignIn(signInId: ObjectId): Promise<void> {
	const rows = await collections.transferTickets
		.find({ "userUpload.appSignInId": signInId.toString(), ...freeClaim() })
		.toArray();
	for (const row of rows) await removeUpload(row, {}, { evenWaiting: true });
}
