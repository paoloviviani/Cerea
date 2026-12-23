import { error } from "@sveltejs/kit";
import { agentsPermissionReply } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveReplyTarget } from "#lib/server/code/panel/lookup.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import {
	approveTicket,
	findTicket,
	refusePermission,
	revokeTicket,
} from "#lib/server/code/relay/tickets.ts";

// The card's own three buttons, unmediated: "once" and "always" both answer through the same call
// the agent's tool is waiting on, and only differ in whether the grant outlives this one call
// (`permission.reply`, spec §8). There is no fourth option to invent here: the machine owns the
// scoping, not this route.
//
// `childSessionId` carries a subagent's ask: the card's elicitation id is only unique per session,
// so the parent's stream labels the child's asks with the session the reply must reach. It is
// validated to live on this same machine (a `session.get` on this link, which is already scoped to
// the caller's paired device) before anything is forwarded to it.
export const POST = codeRoute(agentsPermissionReply, async (ctx) => {
	const body = await ctx.body();
	const { link, deviceId, event } = ctx;
	const parentSessionId = ctx.params.id;
	const targetSessionId = await resolveReplyTarget(link, parentSessionId, body.childSessionId);
	const requestId = ctx.params.requestId;
	const owner = event.locals.user;
	if (!owner) error(401, "Login required");
	// Relayed coordination (ADR 0121 section 5): this route, and only this one, mints the approval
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
				error(
					409,
					"This request changed after it was shown. Reload the page to see it as it is now."
				);
			}
		}
		minted =
			(await approveTicket(owner._id, deviceId, requestId, targetSessionId, body.ticket)) !== null;
		if (minted) decision = "once";
	}
	let replied;
	try {
		replied = await callOp(() =>
			decision === "reject"
				? refusePermission(link, owner._id, deviceId, { sessionId: targetSessionId, requestId })
				: link.permissionReply({
						sessionId: targetSessionId,
						requestId,
						decision,
						// This route is a human's click; the machine stores an "always" even where the class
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
			? { alreadyResolved: true }
			: {}),
	};
});

export const fallback = codeFallback;
