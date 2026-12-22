import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * One file's review marks in the /code change review (see `server/code/reviewMarks.ts`), so Keep
 * and Revert follow the user between browsers. Keyed by the user, the paired computer, the agent
 * session and the reviewed turn (`turn`: a message id of it, or "session"), then the file's path.
 * Hunks are named by a stable key (a hash of the hunk's position and changed lines), so a mark
 * survives a reload and stops applying to a different change.
 */
export interface CodeReviewMarkRow {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	turn: string;
	path: string;
	/** Hash of the file's before/after the file-level marks were made against. */
	pair: string;
	kept: boolean;
	/** The agent-created file was deleted by Revert. */
	deleted: boolean;
	keptHunks: string[];
	reverted: string[];
	createdAt: Date;
	updatedAt: Date;
}
