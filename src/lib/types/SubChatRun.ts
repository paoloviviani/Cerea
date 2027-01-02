import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey";
import type { Timestamps } from "./Timestamps";

export type SubChatRunState = "queued" | "running" | "ended";

export type SubChatRunOutcome = "finished" | "failed" | "stopped" | "interrupted";

/**
 * One piece of work a chat handed to a sub-chat (ADR 0174): the task, or a follow-up. `running`
 * covers a reply that is parked too: the row ends when nothing under the sub-chat is at work.
 */
export interface SubChatRun extends Timestamps {
	_id: ObjectId;
	parentConversationId: ObjectId;
	/** The reply that handed off, and its call. */
	parentMessageId: string;
	toolCallId: string;
	/** Unique: a repeat of the call makes no second row. */
	toolUuid: string;
	subChatId: ObjectId;
	/** As on a parked call: the identity the sub-chat's turn is rebuilt from. */
	userId?: OwnerKey;
	sessionId?: string;
	authTime?: Date;
	/** The parent's turn is held to that sign-in, so the sub-chat's is too. */
	heldToSignIn?: boolean;
	task: string;
	/** The sub-chat's two messages, named before they exist, so that a restart cannot send twice. */
	messageId: string;
	replyId: string;
	/** The parent's turn is a scheduled run that parks no approvals: the sub-chat follows its rule. */
	unattended?: { permissionMode: "ask" | "allow" };
	state: SubChatRunState;
	/** Held by the process that is starting or running the turn. */
	leaseUntil?: Date;
	leaseOwner?: string;
	attempts: number;
	/** A queued row put back for later: not before then. */
	retryAt?: Date;
	/** Times it was put back for want of the user's token, and for any other reason. */
	tokenWaits?: number;
	deferrals?: number;
	startedAt?: Date;
	/** The task is in the sub-chat: it is never sent again. */
	storedAt?: Date;
	endedAt?: Date;
	outcome?: SubChatRunOutcome;
	error?: string;
	/** When the parent was given the result. Not used yet. */
	/** The reply the row was judged by: its result is read up to there. */
	resultMessageId?: string;
	/** Since when each agent session's computer has not been heard, by `agentSessionChats` id. */
	unheard?: Record<string, Date>;
	/** Ended without an agent session's outcome, its computer being away too long. */
	sessionsUnread?: boolean;
	/** Ended because the user kept the sub-chat as their own: its reply is not to be stopped. */
	released?: boolean;
	deliveredAt?: Date;
}
