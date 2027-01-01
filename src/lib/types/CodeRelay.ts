import type { ObjectId } from "mongodb";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * Relayed coordination (ADR 0121): the records Cerea keeps so that an agent on one of a user's
 * computers can read, message and start sessions on another, each call bound to a one-shot
 * ticket: the owner's own answer, or what their permissions allow. Tickets, counters and the hop ledger live in Mongo, not in process memory, so
 * they survive a restart and hold across replicas later.
 */

export type RelayOp = "send" | "read" | "spawn";

/**
 * What a relay card shows, built by Cerea alone from its own records (the names come from
 * `coord.resolve`-style live reads, never from the asking galopin's metadata). The hash-covered
 * fields the card shows (the text or prompt) are the ones the ticket binds.
 */
export interface RelayCardFacts {
	op: RelayOp;
	hop: number;
	/** The session that would run it is on the user's own settings and the caller's is not: it may
	 * act without asking, and the card says so (ADR 0180). */
	ownSetup?: boolean;
	caller: { computer: string; workspace: string; session: string };
	target: {
		computer: string;
		workspace: string;
		/** send, read: the target session. */
		session?: string;
		/** The session's opencode mode (build, plan...). */
		agentMode?: string;
		/** The session's permission word: plan, ask, auto or allow. Looser than this at the
		 * call is refused. */
		word?: string;
		status?: string;
	};
	text?: string;
	prompt?: string;
	last?: number;
	title?: string;
	/** spawn: the agent mode it starts in. */
	mode?: string;
}

/** What the browser is given for a relay ask. `approvable: false` is "cannot be approved from here". */
export type RelayCardView =
	| ({
			approvable: true;
			/** The ticket's hash: the owner's answer carries it back, so it binds to this very card. */
			ticket?: string;
			pending?: undefined;
			reason?: undefined;
	  } & RelayCardFacts)
	| { approvable: false; pending?: boolean; reason?: string };

/** `spoiled` is a tombstone: the id was asked again with something else, so it can never be approved. */
export type RelayTicketState = "asked" | "approved" | "spoiled";

/** One relay approval in flight: written at ask time, moved to `approved` by the owner's answer in
 * Cerea's own HTTP route, deleted when consumed, rejected, revoked or expired. */
export interface CodeRelayTicket {
	_id: ObjectId;
	deviceId: string;
	userId: OwnerKey;
	/** The galopin card's id: also the call's `approvalId`. */
	requestId: string;
	/** sha-256 of the canonical JSON of the covered fields (op, target, content, hop, caller session). */
	hash: string;
	callerSessionId: string;
	facts: RelayCardFacts;
	state: RelayTicketState;
	/** Cerea is settling it without a card: it does not count as one that waits for the user. */
	settling?: true;
	/** Approved without a card, by the user's permissions or their reviewer; absent for their click. */
	settledBy?: "rule" | "reviewer";
	askedAt: Date;
	approvedAt?: Date;
	approvedBy?: OwnerKey;
	/** TTL: the pending card's lifetime while asked, 2 minutes after the answer once approved. */
	expiresAt: Date;
}

/** The hop and spawn depth of a TARGET session, written at each successful relayed delivery. */
export interface CodeRelayLedgerRow {
	/** `<deviceId>:<sessionId>` of the target session. */
	_id: string;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	hop: number;
	depth: number;
	at: Date;
}

/** One counted event: a relayed call, a list, a card asked, or an ask Cerea set out to settle. */
export interface CodeRelayEvent {
	_id: ObjectId;
	kind: "call" | "list" | "ask" | "settle";
	/** For a call: send, read or spawn. */
	op?: string;
	userId: OwnerKey;
	deviceId: string;
	at: Date;
}
