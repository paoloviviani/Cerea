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
