import type { ObjectId } from "mongodb";
import { getBus } from "./index";

/** An event was appended to a turn's log, or the turn changed state. */
export function turnChannel(conversationId: ObjectId | string, messageId: string): string {
	return `turn:${conversationId.toString()}:${messageId}`;
}

/** A reply's draft changed. Apart from the turn's doorbell: it must not make the tail read Mongo. */
export function draftChannel(conversationId: ObjectId | string, messageId: string): string {
	return `draft:${conversationId.toString()}:${messageId}`;
}

/** Someone reads a reply's drafts: the run writing it hears this (`generation/drafts.ts`). */
export function draftFollowChannel(conversationId: ObjectId | string, messageId: string): string {
	return `draftfollow:${conversationId.toString()}:${messageId}`;
}

/** Who a liveness feed belongs to: the signed-in user, else the anonymous session. */
export interface LiveOwner {
	userId?: { toString(): string };
	sessionId?: string;
}

/**
 * The liveness doorbell of one owner. A feed only wakes for its own user's changes, so a busy
 * neighbour does not make every open feed re-read.
 */
export function liveChannel(owner: LiveOwner): string {
	if (owner.userId) return `live:u:${owner.userId.toString()}`;
	if (owner.sessionId) return `live:s:${owner.sessionId}`;
	return LIVE_ANY_CHANNEL;
}

/** Rung when a change cannot name its owner (a reaper, an orphan sweep): every feed re-reads. */
export const LIVE_ANY_CHANNEL = "live:any";

/** The channels a feed of this owner listens to. */
export function liveChannelsFor(owner: LiveOwner): string[] {
	const own = liveChannel(owner);
	return own === LIVE_ANY_CHANNEL ? [own] : [own, LIVE_ANY_CHANNEL];
}

/** The turn's log grew (or its state changed): its tail wakes. Never throws. */
export function ringTurn(conversationId: ObjectId | string, messageId: string): void {
	getBus().publish(turnChannel(conversationId, messageId));
}

/** A turn's state moved: its tail and the owner's liveness feeds look again. */
export function ringTurnState(
	conversationId: ObjectId | string,
	messageId: string,
	owner: LiveOwner = {}
): void {
	ringTurn(conversationId, messageId);
	getBus().publish(liveChannel(owner));
}

/** A generation began, ended or was interrupted: the owner's liveness feeds look again. */
export function ringLive(owner: LiveOwner = {}): void {
	getBus().publish(liveChannel(owner));
}

/** The doorbell of one owner's conversation list: made, renamed, moved, archived or deleted. */
export function chatsChannel(owner: LiveOwner): string {
	return `chats:${liveChannel(owner)}`;
}

/** The caller's conversation list changed. */
export function ringChats(locals: { user?: { _id: { toString(): string } }; sessionId?: string }) {
	getBus().publish(
		chatsChannel(locals.user ? { userId: locals.user._id } : { sessionId: locals.sessionId })
	);
}

/** As `ringChats`, for the owner a stored row names, which may be someone other than the caller. */
export function ringChatsOfRow(row: { userId?: { toString(): string }; sessionId?: string }) {
	getBus().publish(chatsChannel(row));
}

/** The doorbell of one user's connectors: added, changed, removed, signed in to or switched. */
export function connectorsChannel(owner: LiveOwner): string {
	return `connectors:${liveChannel(owner)}`;
}

/** The doorbell of one user's computers: added, confirmed, changed, removed, online or not. */
export function computersChannel(owner: LiveOwner): string {
	return `computers:${liveChannel(owner)}`;
}

/** Something about one of this user's computers changed. */
export function ringComputers(userId: { toString(): string }) {
	getBus().publish(computersChannel({ userId }));
}

/** Something about the connectors this user sees changed. */
export function ringConnectors(userId: { toString(): string }) {
	getBus().publish(connectorsChannel({ userId }));
}

/** The doorbell of what agents do on one user's computers (`code/agentFeed.ts`). */
export function agentsChannel(owner: LiveOwner): string {
	return `agents:${liveChannel(owner)}`;
}

export function ringAgents(userId: { toString(): string }) {
	getBus().publish(agentsChannel({ userId }));
}
