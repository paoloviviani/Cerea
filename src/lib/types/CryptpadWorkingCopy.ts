import type { ObjectId } from "mongodb";
import type { Binary } from "mongodb";
import type { Conversation } from "./Conversation";

/**
 * The latest autosave of an Office file open in CryptPad: a working copy, not a version.
 *
 * CryptPad hands the platform the whole file every few seconds while it is being edited. Storing
 * each as a version would bury the history, so the newest one replaces the last here (one per
 * conversation and file name) and becomes a version when the session closes or the model needs
 * to read the file. 30 days (TTL on `updatedAt`).
 */
export interface CryptpadWorkingCopy {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	name: string;
	/** The version the editing session was opened on (the new version derives from it). */
	sourceSha: string;
	/** The message that holds the file, where the committed version is recorded. */
	messageId: string;
	userId?: ObjectId;
	bytes: Binary;
	size: number;
	updatedAt: Date;
}
