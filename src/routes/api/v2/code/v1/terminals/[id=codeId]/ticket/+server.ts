import { terminalsTicket } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { issueTerminalTicket } from "#lib/server/code/panel/terminals.ts";

// The terminal connect ticket (ADR 0090 §5, PROTOCOL.md §9.6): minted only through the ordinary
// hooks (this route), never at the WebSocket upgrade itself. Step-up (D6) gates minting on the
// session's OIDC auth_time; a stale or missing one answers 401 with a reauth hint rather than the
// veto's 403, so the UI can tell "sign in again" apart from "this machine doesn't allow terminals".
export const POST = codeRoute(terminalsTicket, async (ctx) => {
	const terminalId = ctx.params.id;
	const { deviceId, event } = ctx;
	await requireTerminalAllowed(event, ctx.device, deviceId, { terminalId });
	const issued = await issueTerminalTicket(event, deviceId, terminalId);
	if (!issued) {
		return superjsonResponse(
			{ code: "reauth_required", message: "Sign in again to open a terminal." },
			{ status: 401 }
		);
	}
	return { ticket: issued.ticket };
});

export const fallback = codeFallback;
