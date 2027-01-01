import type { ObjectId } from "mongodb";
import { z } from "zod";
import { logger } from "#lib/server/logger.ts";
import { CallError } from "#lib/server/code/machineCallError.ts";
import {
	clearReviewNote,
	holdAsk,
	isAskHeld,
	relayRuleNote,
	releaseAsk,
	setReviewNote,
} from "#lib/server/review/wording.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import type { Envelope, PermissionRequest } from "#lib/types/machineProtocol.ts";
import type { CodeRelayTicket, RelayCardFacts, RelayCardView } from "#lib/types/CodeRelay.ts";
import { callerFacts, cardFacts, targetFacts } from "./facts";
import { isRelayAsk, notes, setView, viewKey, viewOf, views } from "./views";
import { ticketHash } from "./hash";
import { askCapReason, noteAsk, serializedFor, takeSettle } from "./limits";
import {
	findTicket,
	recordTicket,
	returnTicket,
	revokeTicket,
	settleTicket,
	spoilTicket,
} from "./tickets";
import {
	bothSettleByRule,
	ownSetupEscalation,
	relayRoute,
	type RelayRoute,
	type RelayTarget,
} from "./policy";
import { relayedCoordinationOn } from "./switch";
import { codeRelayedCoordinationEnabled } from "#lib/server/codeEnabled.ts";
import { collections } from "#lib/server/database.ts";
import { userIdOfOwner } from "#lib/server/identity/personKey.ts";

/**
 * A relay ask, from arrival to card or no card (ADR 0121 sections 4 and 5). What a person reads
 * before approving a call to another computer is Cerea's own record, never what the asking galopin
 * wrote. When the session's step allows the call (Auto or Allow), Cerea answers the held ask
 * itself (`policy.ts`); anything else, and any failure on the way, is the card.
 *
 * A relay ask is a `permission.asked` whose metadata says `relay: true`. At that moment Cerea
 * holds the ask (it draws as a quiet line, uncounted and unpushed), resolves every name itself,
 * writes the ticket and only then settles or releases it: the card, the Needs-you row and the push
 * all render from `relayView`, which reads the record's facts. An ask
 * with no record (metadata dropped, over the cap, the resolve failed) renders as "cannot be
 * approved from here", and nothing can mint a ticket for it: fail closed.
 */

/** What galopin's relay ask must carry. Everything here is what the call will later carry, so the
 * ticket can bind to it; none of it is shown to a person unless Cerea's record repeats it. */
const askMeta = z
	.object({
		relay: z.literal(true),
		op: z.enum(["send", "read", "spawn"]),
		computerId: z.string().regex(/^[0-9a-f]{24}$/),
		sessionId: z.string().min(1).max(256).optional(),
		workspaceId: z.string().min(1).max(256).optional(),
		text: z.string().optional(),
		prompt: z.string().optional(),
		last: z.number().int().min(1).max(50).optional(),
		title: z.string().max(200).optional(),
		mode: z.enum(["plan", "build"]).optional(),
		hop: z.number().int().min(1).max(3),
	})
	.passthrough();

export const MAX_TEXT_BYTES = 8 << 10;

function tooLong(s: string | undefined): boolean {
	return s !== undefined && Buffer.byteLength(s, "utf8") > MAX_TEXT_BYTES;
}

// -- the ask-time record -----------------------------------------------------------------------

/** Why a relay ask cannot be recorded; every one fails closed. */
export class RelayAskRefused extends Error {}

/** A recorded ask that may be answered without a card. */
export interface Settling {
	ticket: CodeRelayTicket;
	computerId: string;
	called: RelayTarget;
}

/**
 * Resolve the labels, decide, check the card caps and write the ticket for one relay ask. Throws
 * `RelayAskRefused` with a sentence for the card when it cannot. `settle` is set when the call may
 * go ahead without the card; the caps and the hourly count are for cards only, so it spends none.
 */
export async function recordRelayAsk(
	userId: ObjectId,
	deviceId: string,
	request: PermissionRequest
): Promise<{ view: RelayCardView; settle?: Settling }> {
	const parsed = askMeta.safeParse(request.metadata ?? {});
	if (!parsed.success) throw new RelayAskRefused("The request's details were not valid.");
	const m = parsed.data;
	const callerSessionId = request.sessionId;
	if (!callerSessionId) throw new RelayAskRefused("The request names no calling session.");
	// The covered fields of each op, and no others.
	let covered: Parameters<typeof cardFacts>[4];
	switch (m.op) {
		case "send":
			if (!m.sessionId || m.text === undefined || !m.text.trim() || tooLong(m.text)) {
				throw new RelayAskRefused("The message was missing or too long.");
			}
			covered = { hop: m.hop, text: m.text };
			break;
		case "read":
			if (!m.sessionId || m.last === undefined) {
				throw new RelayAskRefused("The request did not say what to read.");
			}
			covered = { hop: m.hop, last: m.last };
			break;
		default:
			if (
				!m.workspaceId ||
				m.prompt === undefined ||
				!m.prompt.trim() ||
				tooLong(m.prompt) ||
				!m.title ||
				!m.mode
			) {
				throw new RelayAskRefused(
					"The new session's prompt, title or mode was missing or too long."
				);
			}
			covered = { hop: m.hop, prompt: m.prompt, title: m.title, mode: m.mode };
	}
	const hash = ticketHash({
		op: m.op,
		computerId: m.computerId,
		sessionId: m.sessionId ?? null,
		workspaceId: m.workspaceId ?? null,
		text: covered.text ?? null,
		prompt: covered.prompt ?? null,
		last: covered.last ?? null,
		title: covered.title ?? null,
		mode: covered.mode ?? null,
		hop: m.hop,
		callerSessionId,
	});
	const switchedOn = async () => {
		if (!codeRelayedCoordinationEnabled() || !(await relayedCoordinationOn(userId))) {
			throw new RelayAskRefused("Relayed coordination is switched off in your Cerea settings.");
		}
	};
	// The switches, at ask time: a card that could only fail is not offered.
	await switchedOn();
	// What is read from the computers is read before the owner's queue, so a slow one holds up no
	// other computer's asks.
	let fresh: { facts: RelayCardFacts; route: RelayRoute } | undefined;
	if (!(await findTicket(deviceId, request.id))) {
		try {
			const caller = await callerFacts(userId, deviceId, callerSessionId);
			const target = await targetFacts(userId, {
				op: m.op,
				computerId: m.computerId,
				sessionId: m.sessionId,
				workspaceId: m.workspaceId,
			});
			const called: RelayTarget = { computerId: m.computerId, op: m.op, sessionId: m.sessionId };
			const ownSetup = await ownSetupEscalation(deviceId, callerSessionId, called);
			fresh = {
				facts: {
					...cardFacts(m.op, caller, caller.sessionTitle, target, covered),
					...(ownSetup ? { ownSetup } : {}),
				},
				route: bothSettleByRule(deviceId, m.computerId)
					? await relayRoute(userId, deviceId, callerSessionId, called)
					: "card",
			};
		} catch (err) {
			throw new RelayAskRefused(
				err instanceof CallError ? err.message : "Cerea could not check this request just now."
			);
		}
	}
	return serializedFor(`owner:${userId.toHexString()}`, async () => {
		await switchedOn();
		// The same card id again (a re-sent ask, or another session's): the record that exists is the
		// one the owner may have read. Identical (hash and caller session): nothing changes. Different:
		// the ticket is tombstoned (never deleted, never re-armed) and the card cannot be approved, so a
		// card can never show one thing while a ticket binds another.
		const existing = await findTicket(deviceId, request.id);
		if (existing) {
			if (
				existing.state !== "spoiled" &&
				existing.hash === hash &&
				existing.callerSessionId === callerSessionId
			) {
				// Cerea stopped while settling it: it is the user's now.
				if (existing.state === "asked" && existing.settling) {
					return { view: await toCard(userId, deviceId, existing) };
				}
				// Settled, but the computer still asks: the answer was lost, and the ticket is about to lapse.
				if (existing.state === "approved" && existing.settledBy) {
					throw new RelayAskRefused("This request can no longer be approved. Ask again.");
				}
				return { view: viewOf(existing.facts, existing.hash) };
			}
			// Never delete and never re-arm: a tombstone stays, so this id can not be approved again
			// by a card the owner may still have open from before.
			if (existing.state !== "spoiled") await spoilTicket(deviceId, request.id);
			throw new RelayAskRefused("This request changed after it was asked. Ask again.");
		}
		if (!fresh) throw new RelayAskRefused("This request can no longer be approved. Ask again.");
		const { facts } = fresh;
		const route =
			fresh.route !== "card" && (await takeSettle(userId, deviceId)) ? fresh.route : "card";
		if (route === "card") {
			const cap = await askCapReason(userId, deviceId);
			if (cap) throw new RelayAskRefused(cap);
		}
		const ticket = await recordTicket(
			{ userId, deviceId, requestId: request.id, callerSessionId, hash, facts },
			Date.now(),
			route !== "card"
		);
		const view = viewOf(facts, hash);
		if (route === "card") {
			await noteAsk(userId, deviceId);
			return { view };
		}
		return {
			view,
			settle: {
				ticket,
				computerId: m.computerId,
				called: { computerId: m.computerId, op: m.op, sessionId: m.sessionId },
			},
		};
	});
}

/** Make an ask Cerea was to settle the user's card, with the card caps. In the owner's queue. */
async function toCard(
	userId: ObjectId,
	deviceId: string,
	ticket: CodeRelayTicket
): Promise<RelayCardView> {
	const cap = await askCapReason(userId, deviceId);
	if (cap) {
		await spoilTicket(deviceId, ticket.requestId);
		return { approvable: false, reason: cap };
	}
	await collections.codeRelayTickets.updateOne({ _id: ticket._id }, { $unset: { settling: "" } });
	await noteAsk(userId, deviceId);
	return viewOf(ticket.facts, ticket.hash);
}

/** The asks this process is settling now, by computer and request id. */
const inProgress = new Set<string>();
const progressKey = (deviceId: string, requestId: string) => `${deviceId}:${requestId}`;

/**
 * Load the records of relay asks this process has no view for (a restart, an ask seen first by a
 * snapshot), so a card or an inbox row renders from the record, not as "cannot be approved".
 */
export async function primeRelayCards(
	deviceId: string,
	requests: Array<{ id: string; sessionId?: string; metadata?: Record<string, unknown> }>
): Promise<void> {
	for (const request of requests) {
		// The Mongo record is the truth, not the in-memory view and not the metadata's relay key: an
		// ask the device re-reports without the key, or after the view was evicted or lost in a
		// restart, is still a relay ask when a ticket or a tombstone exists for it.
		if (views.has(viewKey(request)) || notes.has(viewKey(request))) continue;
		const ticket = await findTicket(deviceId, request.id);
		if (!ticket || ticket.callerSessionId !== (request.sessionId ?? ticket.callerSessionId)) {
			continue;
		}
		if (ticket.settling && !inProgress.has(progressKey(deviceId, request.id))) {
			// Cerea stopped while settling it. Still asked: the user's card now. Approved: the answer
			// may not have arrived, and the ticket it left is spent or about to lapse.
			const userId = await userIdOfOwner(ticket.userId);
			const view = userId && (await asCard(userId, deviceId, request.id));
			setView(
				request,
				view || { approvable: false, reason: "This request can no longer be approved. Ask again." }
			);
			continue;
		}
		setView(
			request,
			ticket.state === "spoiled"
				? { approvable: false, reason: "This request changed after it was asked. Ask again." }
				: viewOf(ticket.facts, ticket.hash)
		);
	}
}

/** How long a read of the pending asks waits for the event of a relay ask it already lists. */
const EVENT_LAG_MS = 1_000;

/**
 * Wait until every listed relay ask is held or has a view. galopin lists an ask a moment before it
 * sends the ask's event, and Cerea's record starts with that event, so a read in between would show
 * "cannot be approved from here" for an ask that is about to be recorded. Bounded: an ask whose
 * event never comes (Cerea was down when it was sent) keeps that answer.
 */
export async function awaitRelayAsks(
	requests: Array<{ id: string; sessionId?: string; metadata?: Record<string, unknown> }>
): Promise<void> {
	const unseen = () =>
		requests.some(
			(r) => isRelayAsk(r) && !isAskHeld(r.id) && !views.has(viewKey(r)) && !notes.has(viewKey(r))
		);
	const deadline = Date.now() + EVENT_LAG_MS;
	while (unseen() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
}

// -- the observer ------------------------------------------------------------------------------

function pushBody(view: RelayCardView): string {
	if (!view.approvable) return "A coding agent's request to another computer is waiting.";
	switch (view.op) {
		case "send":
			return "A coding agent wants to send a message to a session on another computer.";
		case "read":
			return "A coding agent wants to read a session on another computer.";
		default:
			return "A coding agent wants to start a session on another computer.";
	}
}

// -- settling without a card -------------------------------------------------------------------

/** What became of an answer Cerea tried to give: sent; the ask was already answered on the
 * computer; or the ticket was not there to mint (the user answered first, the switch went off). */
type Settled = "sent" | "gone" | "taken";

/**
 * Mint the ticket and forward one "once" reply. Throws when the reply did not reach the computer,
 * after putting the ticket back to wait for the user.
 */
async function answerAsk(
	userId: ObjectId,
	deviceId: string,
	ticket: CodeRelayTicket,
	reply: () => Promise<{ alreadyResolved?: boolean }>
): Promise<Settled> {
	if (!(await relayedCoordinationOn(userId))) return "taken";
	if (!(await settleTicket(userId, ticket, "rule"))) return "taken";
	let replied: { alreadyResolved?: boolean };
	try {
		replied = await reply();
	} catch (err) {
		// Gone already means the call used it: the reply did arrive.
		if (!(await returnTicket(userId, deviceId, ticket.requestId, "rule"))) return "sent";
		throw err;
	}
	if (replied.alreadyResolved) {
		await revokeTicket(deviceId, ticket.requestId);
		return "gone";
	}
	return "sent";
}

/**
 * The ask is the user's after all: count it as a card, with the card caps, and return its view, or
 * null when there is nothing to tell them (they already answered it).
 */
function asCard(
	userId: ObjectId,
	deviceId: string,
	requestId: string
): Promise<RelayCardView | null> {
	return serializedFor(`owner:${userId.toHexString()}`, async () => {
		const ticket = await findTicket(deviceId, requestId);
		if (!ticket) {
			return { approvable: false, reason: "This request can no longer be approved. Ask again." };
		}
		if (ticket.state !== "asked") return null;
		// Another reader of the same ask made it a card first.
		if (!ticket.settling) return viewOf(ticket.facts, ticket.hash);
		return toCard(userId, deviceId, ticket);
	});
}

/**
 * Answer a held ask by the rule; `toUser()` is called instead (at most once) when it is the user's
 * to answer. Releases the ask only on the paths that do not call it.
 */
async function settleAsk(
	userId: ObjectId,
	deviceId: string,
	request: PermissionRequest & { sessionId: string },
	{ ticket, computerId, called }: Settling,
	toUser: () => void
): Promise<void> {
	const link = new MachineLink(deviceId);
	const ask = { sessionId: request.sessionId, requestId: request.id, decision: "once" as const };
	// Read again right before the answer goes out: the step or a computer may have changed.
	if (
		!bothSettleByRule(deviceId, computerId) ||
		(await relayRoute(userId, deviceId, request.sessionId, called)) !== "run"
	) {
		return toUser();
	}
	const settled = await answerAsk(userId, deviceId, ticket, () => {
		// Before the reply, so the computer's `permission.replied` finds the line to draw.
		setReviewNote(request.id, { text: relayRuleNote(), allowed: true });
		return link.permissionReply({
			...ask,
			actor: { kind: "rule", reason: "the permissions the user set for this session" },
		});
	});
	if (settled !== "sent") clearReviewNote(request.id);
	if (settled === "taken") toUser();
}

/**
 * A relay ask arrived: hold it, record it, then answer it or release it as a card and push. Called
 * by the push watcher for a paired machine's `permission.asked` with `metadata.relay`, before any
 * reviewer, push or card. The held ask is not counted or shown (its line says it is being checked);
 * on release every open stream re-sends it, now from the record. A refusal still releases it (as
 * "cannot be approved"), and an ask refused by a cap sends no push.
 */
export function observeRelayAsk(
	userId: ObjectId,
	deviceId: string,
	envelope: Envelope,
	send: (body: string) => void
): void {
	const event = envelope.event;
	if (event.kind !== "permission.asked") return;
	const request = event.request;
	const progress = progressKey(deviceId, request.id);
	// Sent again while it is being recorded or settled: the first one goes on.
	if (inProgress.has(progress)) return;
	inProgress.add(progress);
	holdAsk(request.id, [request.sessionId, envelope.sessionId, envelope.rootSessionId]);
	/** Show the card; one that cannot be approved needs no one's attention. */
	const show = (view: RelayCardView) => {
		setView(request, view);
		releaseAsk(request.id);
		if (view.approvable) send(pushBody(view));
	};
	void (async () => {
		let recorded: Awaited<ReturnType<typeof recordRelayAsk>>;
		try {
			recorded = await recordRelayAsk(userId, deviceId, request);
		} catch (err) {
			if (!(err instanceof RelayAskRefused)) {
				logger.warn({ err: String(err), requestId: request.id }, "relay: could not record an ask");
			}
			return show({
				approvable: false,
				reason:
					err instanceof RelayAskRefused
						? err.message
						: "Cerea could not record this request, so it cannot be approved from here.",
			});
		}
		const { view, settle } = recorded;
		if (!settle || !request.sessionId) return show(view);
		setView(request, view);
		let handedOver: Promise<void> | undefined;
		const toUser = () => {
			handedOver ??= asCard(userId, deviceId, request.id)
				.then((card) => (card ? show(card) : releaseAsk(request.id)))
				.catch((err) => {
					// The ticket is as it was, so the card stays answerable.
					logger.warn({ err: String(err), requestId: request.id }, "relay: could not hand over");
					show(view);
				});
		};
		try {
			await settleAsk(
				userId,
				deviceId,
				{ ...request, sessionId: request.sessionId },
				settle,
				toUser
			);
		} catch (err) {
			logger.warn({ err: String(err), requestId: request.id }, "relay: could not answer an ask");
			clearReviewNote(request.id);
			toUser();
		}
		if (handedOver) await handedOver;
		else releaseAsk(request.id);
	})().finally(() => {
		inProgress.delete(progress);
		// Held again by a repeat of the ask meanwhile.
		releaseAsk(request.id);
	});
}
