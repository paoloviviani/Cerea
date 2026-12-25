import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";

/**
 * The editors open on one text document (a Markdown artifact) of a conversation, and the assistant's
 * turn lock on them (ADR 0135, turn-based editing; `server/artifactEdits`). One row per
 * (conversation, document identifier), expiring a day after its last change.
 */
export interface ArtifactEditorRecord {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	identifier: string;
	/** Editing sessions of the pane, each beating while it is open. */
	editors: Array<{ key: string; beatAt: Date; ackAt?: Date }>;
	/**
	 * The assistant's turn has the document: editors are in reading until the turn ends or the
	 * lease runs out. `keys` are the editing sessions that were open when the lock was taken.
	 */
	lock?: { messageId: string; keys: string[]; lockedAt: Date; leaseUntil: Date };
	/** Last change (TTL). Named `beatAt` in the index so every write refreshes it. */
	beatAt: Date;
}

/**
 * A hand edit of a text artifact, stored on its own (not on the message): a turn saves the
 * conversation's `messages` wholesale, so an edit pushed onto a message while a turn runs (the
 * user's last words before the assistant's turn, from another window) would be overwritten by the
 * turn's next save. Served on the messages as `artifactEdits` (`server/artifactEdits/rows.ts`).
 */
export interface ArtifactEditRow {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	/** The answer the edited version belongs to: the edit sits after it, before the next answer's. */
	messageId: string;
	/** `ArtifactEdit` fields: */
	branchId?: string;
	id: string;
	identifier: string;
	content: string;
	session?: string;
	beforeAssistant?: true;
	at: Date;
}
