/**
 * What the old terminal routes and `/api/v3/terminals` share beyond the gate
 * (`requireTerminalAllowed`): the calls that leave an audit row, and the connect ticket.
 */
import { error, type RequestEvent } from "@sveltejs/kit";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { sessionAuthFresh } from "#lib/server/code/stepUp.ts";
import { mintTerminalTicket, TICKET_TTL_MS } from "#lib/server/code/terminalTickets.ts";
import { callOp } from "./errors.ts";

type Link = InstanceType<typeof MachineLink>;

export async function openTerminal(
	event: RequestEvent,
	deviceId: string,
	link: Link,
	args: Parameters<Link["terminalOpen"]>[0]
) {
	const { terminal } = await callOp(() => link.terminalOpen(args));
	await recordCodeAudit(event, {
		action: "terminal.open",
		deviceId,
		workspaceId: args.workspaceId,
		terminalId: terminal.id,
	});
	return terminal;
}

export async function closeTerminal(
	event: RequestEvent,
	deviceId: string,
	link: Link,
	terminalId: string,
	force?: boolean
): Promise<void> {
	await callOp(() => link.terminalClose({ terminalId, ...(force ? { force: true } : {}) }));
	await recordCodeAudit(event, { action: "terminal.close", deviceId, terminalId });
}

/**
 * A ticket for one terminal, bound to the caller's sign-in. Null when that sign-in is too old
 * (ADR 0090, D6), which each route words its own way.
 */
export async function issueTerminalTicket(
	event: RequestEvent,
	deviceId: string,
	terminalId: string
): Promise<{ ticket: string; expiresAt: Date } | null> {
	if (!(await sessionAuthFresh(event.locals.sessionId))) {
		await recordCodeAudit(event, { action: "terminal.ticket_failed", deviceId, terminalId });
		return null;
	}
	// `locals.user` is guaranteed by the right to agents; this is for the type checker.
	if (!event.locals.user) error(401, "Login required");
	// Read before minting, so that it is never later than the ticket's own end.
	const expiresAt = new Date(Date.now() + TICKET_TTL_MS);
	const ticket = mintTerminalTicket({
		userId: event.locals.user._id.toString(),
		sessionId: event.locals.sessionId,
		deviceId,
		terminalId,
	});
	await recordCodeAudit(event, { action: "terminal.ticket_minted", deviceId, terminalId });
	return { ticket, expiresAt };
}
