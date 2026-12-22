/**
 * Removing users' uploads. Apart from `userUploads.ts` so app sign-in can end a sign-in's uploads
 * without loading everything that reads a file.
 */
import type { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { releaseDigests } from "#lib/server/transfer/blobRefs.ts";
import type { TransferTicket } from "#lib/types/FileRegistry.ts";

/** The row, its staged chunks, and its bytes unless something else of the owner names them. */
export async function removeUpload(row: TransferTicket): Promise<void> {
	await collections.transferTickets.deleteOne({ _id: row._id });
	await collections.transferChunks.deleteMany({ uploadId: row._id });
	if (row.upload?.sha256) await releaseDigests(row.userId, [row.upload.sha256]);
}

/** An app sign-in ended: what it uploaded and no message took goes with it. */
export async function endUploadsOfSignIn(signInId: ObjectId): Promise<void> {
	const rows = await collections.transferTickets
		.find({
			"userUpload.appSignInId": signInId.toString(),
			"userUpload.claim": { $exists: false },
		})
		.toArray();
	for (const row of rows) await removeUpload(row);
}
