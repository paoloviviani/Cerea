import { createTerminalTicketEndpoint } from "#lib/api/v3/terminals.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { requireTerminalAllowed } from "#lib/server/code/panel/gates.ts";
import { issueTerminalTicket } from "#lib/server/code/panel/terminals.ts";

export const POST = agentRoute(
	createTerminalTicketEndpoint,
	async ({ event, device, deviceId, body }) => {
		const { terminalId } = body;
		await requireTerminalAllowed(event, device, deviceId, { terminalId });
		const issued = await issueTerminalTicket(event, deviceId, terminalId);
		if (!issued) throw new ApiProblem("reauth_required", "Sign in again to open a terminal.");
		return { ticket: issued.ticket, expiresAt: issued.expiresAt.toISOString() };
	}
);

export const fallback = apiMethodNotAllowed;
