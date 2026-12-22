import { error } from "@sveltejs/kit";
import { terminalsTicket } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { sessionAuthFresh } from "#lib/server/code/stepUp.ts";
import { mintTerminalTicket } from "#lib/server/code/terminalTickets.ts";

// The terminal connect ticket (ADR 0090 §5, PROTOCOL.md §9.6): minted only through the ordinary
// hooks (this route), never at the WebSocket upgrade itself. Step-up (D6) gates minting on the
// session's OIDC auth_time; a stale or missing one answers 401 with a reauth hint rather than the
// veto's 403, so the UI can tell "sign in again" apart from "this machine doesn't allow terminals".
export const POST = codeRoute(terminalsTicket, async (ctx) => {
	const terminalId = ctx.params.id;
	const { deviceId, event } = ctx;
	await requireTerminalAllowed(event, ctx.device, deviceId, { terminalId });
	if (!(await sessionAuthFresh(event.locals.sessionId))) {
		await recordCodeAudit(event, { action: "terminal.ticket_failed", deviceId, terminalId });
		return superjsonResponse(
			{ code: "reauth_required", message: "Sign in again to open a terminal." },
			{ status: 401 }
		);
	}
	// `locals.user` is guaranteed by requireCodeAgents; this re-check is only for the type checker.
	if (!event.locals.user) error(401, "Login required");
	const ticket = mintTerminalTicket({
		userId: event.locals.user._id.toString(),
		sessionId: event.locals.sessionId,
		deviceId,
		terminalId,
	});
	await recordCodeAudit(event, { action: "terminal.ticket_minted", deviceId, terminalId });
	return { ticket };
});

export const fallback = codeFallback;
