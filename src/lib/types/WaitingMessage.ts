import type { ObjectId } from "mongodb";
import type { DeviceLocation } from "#lib/utils/location.ts";
import type { Conversation } from "./Conversation";
import type { OwnerKey } from "./OwnerKey";
import type { Timestamps } from "./Timestamps";

/** At most this many messages wait in one chat. */
export const MAX_WAITING_MESSAGES = 10;

/**
 * `waiting` for its reply to end, `sending`, or `held` (the reply was stopped or failed, or the
 * send was refused: never sent by itself). `sent` and `withdrawn` are what is left of one that is
 * gone, without its content, so that a repeat of its `POST` cannot make it again. A `withdrawn` row
 * with no `fingerprint` marks a withdrawal that came before its message.
 */
export type WaitingState = "waiting" | "sending" | "held" | "sent" | "withdrawn";

export interface WaitingAttachment {
	/** An upload of `/api/v3/uploads`. */
	id: string;
	name: string;
	type: string;
	size: number;
}

/** A message a user sent while a reply was running (ADR 0172). */
export interface WaitingMessage extends Timestamps {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	/** The client's id, unique in the conversation. */
	id: string;
	/** Who wrote it, and runs the turn that sends it. */
	userId?: OwnerKey;
	sessionId: string;
	authTime?: Date;
	/** The reply it goes after. */
	waitsFor: string;
	state: WaitingState;
	/** SHA-256 of what was asked to be sent. */
	fingerprint: string;
	text?: string;
	uploads: WaitingAttachment[];
	files: { fileId: string; versionId: string }[];
	dictated?: boolean;
	timezone?: string;
	location?: DeviceLocation;
	abilities: string[];
	/** While `sending`: the ids, chosen and stored before anything is sent. */
	messageId?: string;
	replyId?: string;
	parentId?: string;
	/** On one row of a batch being sent: at most one batch per chat (a unique index). */
	leader?: true;
	holder?: string;
	leaseUntil?: Date;
	attempts?: number;
	/** A working reply is ending for it until then: it cannot be taken back (`reserveForReply`). */
	reservedUntil?: Date;
	/** Stop was pressed while it was `sending`. */
	stopped?: boolean;
	/** While `held`: why its send was refused. */
	refusal?: { code: string; detail?: string };
	/** When it became `sent` or `withdrawn`: such a row is removed 30 days later. */
	doneAt?: Date;
	/** Of a withdrawal: the client's id of it, which is answered the same content until `keptUntil`. */
	take?: string;
	keptUntil?: Date;
}
