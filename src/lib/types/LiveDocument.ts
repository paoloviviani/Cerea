import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";
import type { User } from "./User";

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
	userId?: User["_id"];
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
	sessions: Array<{
		key: string;
		baseSha: string;
		openedAt: Date;
		/** What the assistant's participant needs to join the same session (ADR 0135 §2). */
		sha?: string;
		messageId?: string;
		userId?: User["_id"];
	}>;
	/** A "Save a version" request waiting for the editor's save to arrive. */
	pendingSnapshot?: { label?: string; at: Date };
	/**
	 * While the assistant is writing into the open document (the pane says so): set when its live
	 * edit starts and shortly past its end, so a page that asks every few seconds sees it.
	 */
	assistantEditingUntil?: Date;
	/** The working copy the assistant was last told about. */
	newsSeenSha?: string;
	updatedAt: Date;
	createdAt: Date;
}
