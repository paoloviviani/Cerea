import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey";

/**
 * A coding-agent session still to be deleted because the chat that owned it was deleted
 * (`server/code/sessionRemovals.ts`). One row per (user, machine, session). Until it is gone the
 * session is hidden. Gone with the computer and with the account.
 */
export interface AgentSessionRemoval {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	title: string;
	/** The session's agent, once a listing has shown it. */
	backend?: string;
	/** The deleted chat that owned it. */
	conversationId: ObjectId;
	/** When the delete was asked: a session made under the id after it is another one. */
	queuedAt: Date;
	/** Tries made while the computer was online. */
	attempts: number;
	/** When the row is due and, while an instance works on it, its lease. */
	nextTryAt: Date;
	/** How long the tries have been failing with the computer online, and when the last one did. */
	failingMs?: number;
	lastFailedAt?: Date;
}
