import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";

/**
 * The live document of an editable Office file (ADR 0135): its working copy. Versions are
 * snapshots (rows of `codeExecutionOutputs`); the working copy is what the editor sessions
 * keep saving into, and is never a version. One record per (conversation, file name).
 *
 * The working copy's bytes are a blob of the `codeOutputs` bucket named by `gridFsId`, or, when
 * the working copy IS a snapshot (nothing changed since), no blob and `workingSha` names the
 * snapshot's row.
 */
export interface LiveDocument {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	userId?: OwnerKey;
	name: string;
	/** Content hash of the working copy. */
	workingSha: string;
	/** The content digest of the working copy (ignores dates), told by `inspectOoxml`. */
	workingDigest?: string;
	gridFsId?: ObjectId;
	size?: number;
	/** The working copy before the last change: a session opened on it may still fetch it. */
	previousSha?: string;
	previousGridFsId?: ObjectId;
	/** The editing session whose save wrote the working copy. */
	workingSession?: string;
	/** The snapshot the working copy was last equal to or derived from. */
	baseSha: string;
	/** The message that holds the file (where a snapshot is recorded). */
	messageId?: string;
	/** Editor sessions opened for editing and not closed yet, with the snapshot each opened on. */
	sessions: Array<{ key: string; baseSha: string; openedAt: Date }>;
	/** A "Save a version" request waiting for the editor's save to arrive. */
	pendingSnapshot?: { label?: string; at: Date };
	/**
	 * The assistant's turn has the file (ADR 0135, turn-based editing): the user's editors are in
	 * reading until the turn ends or the lease runs out. `keys` are the editing sessions that were
	 * open when the lock was taken; `reopenedAt` is when an editor of the page asked for the file
	 * again and was given reading; `sha` is the working copy the assistant started from, set once
	 * the user's editors have said their last words (until then their saves still move it).
	 */
	/** Editing sessions a turn lock closed whose closing report has not come yet (their late words are a side version). */
	lockedKeys?: string[];
	turnLock?: {
		messageId: string;
		keys: string[];
		reopenedAt?: Date;
		sha?: string;
		lockedAt: Date;
		/** Renewed while the turn runs (a heartbeat); a server that died leaves a lock that expires by itself. */
		leaseUntil: Date;
	};
	/** The working copy the assistant was last told about. */
	newsSeenSha?: string;
	updatedAt: Date;
	createdAt: Date;
}
