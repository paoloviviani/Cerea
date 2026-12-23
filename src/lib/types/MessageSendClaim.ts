import type { ObjectId } from "mongodb";
import type { Conversation } from "./Conversation";

/** What a send was answered with, and what a repeat of it is answered with. */
export interface SendAnswer {
	/** The user's message the reply answers. */
	messageId: string;
	replyId: string;
	/** Follow the reply's events after this number. */
	eventNumber: number;
}

/**
 * A send over `/api/v3`, claimed by the id the client chose for the reply (ADR 0169, section 7):
 * `starting` while its messages and log are being stored, `started` once it is answered.
 */
export interface MessageSendClaim {
	_id: ObjectId;
	conversationId: Conversation["_id"];
	replyId: string;
	/** SHA-256 of the normalised input: a repeat must say the same. */
	fingerprint: string;
	state: "starting" | "started";
	/**
	 * The call that is storing it, and when it last said so: an old lease is taken over. Empty
	 * once that call failed with an earlier holder still about: the next repeat takes it at once.
	 */
	holder: string;
	leaseAt: Date;
	/** The run ids this claim gave the reply: what tells its own messages from another's. */
	generationIds: string[];
	answer?: SendAnswer;
	/** A stop of the reply that came while it was still being stored. */
	stopAt?: Date;
	createdAt: Date;
}
