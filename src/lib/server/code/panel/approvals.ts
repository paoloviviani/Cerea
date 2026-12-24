/**
 * What agents on a computer wait to be allowed, and the rules they were given: shared by the code
 * panel's routes and `/api/v3/agents`.
 *
 * `replyPermission` is the only place that may mint a relay ticket (ADR 0121 section 5), in the
 * order mint, forward, revoke. Never a second path to it, and never a reviewer's or a rule's reply.
 */
import { error, type RequestEvent } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { withReviewNote } from "#lib/server/code/machineTimeline.ts";
import { awaitRelayAsks, primeRelayCards } from "#lib/server/code/relay/cards.ts";
import {
	approveTicket,
	findTicket,
	refusePermission,
	revokeTicket,
} from "#lib/server/code/relay/tickets.ts";
import { isAskHeld } from "#lib/server/review/wording.ts";
import { parsePermissionRules, type PermissionsPendingResult } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { resolveReplyTarget } from "./lookup.ts";
import { refuse } from "./refusal.ts";

export interface AskContext {
	event: RequestEvent;
	link: MachineLink;
	deviceId: string;
}

/** Every ask on the computer that is the user's to answer now. */
export async function pendingAsks(
	link: MachineLink,
	deviceId: string
): Promise<PermissionsPendingResult> {
	const pending = await callOp(() => link.permissionsPending());
	// A relay ask renders from Cerea's record: load the ones this process has not seen.
	const requests = (pending.permissions ?? []).map((p) => p.request);
	await primeRelayCards(deviceId, requests);
	await awaitRelayAsks(requests);
	return {
		// An ask the reviewer is still deciding is not the user's yet: it is not listed (and so not
		// counted, badged or notified) until it escalates or the watchdog hands it over.
		permissions: (pending.permissions ?? [])
			.filter((p) => !isAskHeld(p.request.id))
			.map((p) => ({
				...p,
				request: withReviewNote(p.request),
			})),
		questions: pending.questions ?? [],
		...(pending.complete === false ? { complete: false } : {}),
	};
}

export interface PermissionAnswer {
	/** The session the caller named; `childSessionId` is a subagent of it that asks. */
	sessionId: string;
	childSessionId?: string;
	requestId: string;
	decision: "once" | "always" | "reject";
	/** A relay card's ticket hash (ADR 0121): the answer is for the card the user saw. */
	ticket?: string;
}

/**
 * The card's own three buttons, unmediated: "once" and "always" both answer through the same call
 * the agent's tool is waiting on, and only differ in whether the grant outlives this one call
 * (`permission.reply`, spec §8). There is no fourth option to invent here: the machine owns the
 * scoping, not Cerea.
 *
 * `childSessionId` carries a subagent's ask: the card's elicitation id is only unique per session,
 * so the parent's stream labels the child's asks with the session the reply must reach. It is
 * validated to live on this same machine (a `session.get` on this link, which is already scoped to
 * the caller's paired device) before anything is forwarded to it.
 */
export async function replyPermission(
	{ event, link, deviceId }: AskContext,
	body: PermissionAnswer
): Promise<{ ok: true; alreadyResolved?: true }> {
	const parentSessionId = body.sessionId;
	const targetSessionId = await resolveReplyTarget(link, parentSessionId, body.childSessionId);
	const requestId = body.requestId;
	const owner = event.locals.user;
	if (!owner) error(401, "Login required");
	// Relayed coordination (ADR 0121 section 5): this function, and only this one, mints the approval
	// ticket of a relay card, for the signed-in owner answering once. The reviewer's and the rules'
	// replies go through `MachineLink.permissionReply` directly and never pass here, so they cannot
	// mint. Order matters: mint (an atomic asked to approved), forward, and revoke the ticket if
	// forwarding fails or the machine says the ask was already answered. "Always" is once for a relay
	// card: nothing is stored for it.
	let decision = body.decision;
	let minted = false;
	if (decision !== "reject") {
		// A ticket on this very ask (same computer, id AND session) binds the answer to the card the
		// user saw: no ticket hash, a stale one or a tombstone is refused and nothing is forwarded, so
		// a card changed under the user's eyes can never be approved by it. A reply for another
		// session's ask of the same id never touches this ticket.
		const held = await findTicket(deviceId, requestId);
		if (held && held.callerSessionId === targetSessionId) {
			if (held.state === "spoiled" || (held.state === "asked" && held.hash !== body.ticket)) {
				refuse(
					409,
					"approval_changed",
					"This request changed after it was shown. Reload the page to see it as it is now.",
					{ detail: "This request changed after it was shown. Read the list again." }
				);
			}
		}
		minted =
			(await approveTicket(
				owner._id,
				deviceId,
				requestId,
				targetSessionId,
				body.ticket,
				Date.now(),
				event.locals.appSignIn?.id
			)) !== null;
		if (minted) decision = "once";
	}
	let replied;
	try {
		replied = await callOp(() =>
			decision === "reject"
				? refusePermission(
						link,
						owner._id,
						deviceId,
						{ sessionId: targetSessionId, requestId },
						event.locals.appSignIn?.id
					)
				: link.permissionReply({
						sessionId: targetSessionId,
						requestId,
						decision,
						// This is a human's click; the machine stores an "always" even where the class
						// is limited to ask only for this actor.
						actor: { kind: "user" },
					})
		);
	} catch (err) {
		if (minted) await revokeTicket(deviceId, requestId);
		throw err;
	}
	if (minted && (replied as { alreadyResolved?: boolean } | undefined)?.alreadyResolved) {
		await revokeTicket(deviceId, requestId);
	}
	// The machine answers "already resolved" for an ask something else answered first: not an
	// error, and the card says so.
	return {
		ok: true,
		...((replied as { alreadyResolved?: boolean } | undefined)?.alreadyResolved
			? { alreadyResolved: true as const }
			: {}),
	};
}

/**
 * The user-question tool design: the SAME "accept"/"decline" vocabulary AskQuestion.svelte's own
 * onanswer prop already emits (chat's own ask_user_question answers through the same two actions),
 * translated here into question.reply's "answer"/"reject".
 */
export async function replyQuestion(
	link: MachineLink,
	body: {
		sessionId: string;
		childSessionId?: string;
		requestId: string;
		decision: "accept" | "decline";
		answers?: string[][];
	}
): Promise<{ ok: true }> {
	const targetSessionId = await resolveReplyTarget(link, body.sessionId, body.childSessionId);
	await callOp(() =>
		link.questionReply({
			sessionId: targetSessionId,
			requestId: body.requestId,
			decision: body.decision === "accept" ? "answer" : "reject",
			...(body.answers ? { answers: body.answers } : {}),
		})
	);
	return { ok: true };
}

/**
 * opencode's effective rules for the session's agent plus the "always" approvals it is holding.
 * A read, passed through as the machine answered (parsed leniently, never trusted as shaped).
 * opencode's rules decide and the panel shows them: the reach back into them is this read, the
 * session's blanket, and the removal of one exception. The ceiling, the machine's own rules and
 * policy have no call at all.
 */
export async function sessionRules(link: MachineLink, sessionId: string) {
	const raw = await callOp(() => link.permissionRules({ sessionId }));
	return parsePermissionRules(raw);
}

/**
 * Forget one exception (what "Always allow" left behind): a tightening, that command asks again.
 * The exception's patterns (for bash, the command text) are never read here and never audited; the
 * row says who removed which exception, where.
 */
export async function forgetApproval(
	{ event, link, deviceId }: AskContext,
	sessionId: string,
	approvalId: string
): Promise<{ ok: true }> {
	const row = {
		action: "permission.saved.remove",
		deviceId,
		sessionId,
		approvalId,
		appSignInId: event.locals.appSignIn?.id,
	};
	try {
		await callOp(() => link.permissionSavedRemove({ id: approvalId, sessionId }));
	} catch (err) {
		await recordCodeAudit(event, { ...row, outcome: "refused" });
		throw err;
	}
	await recordCodeAudit(event, { ...row, outcome: "removed" });
	return { ok: true };
}
