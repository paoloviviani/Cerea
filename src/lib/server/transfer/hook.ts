import type { RequestEvent } from "@sveltejs/kit";

/**
 * The transfer endpoint's routes (ADR 0152). Like the Office editor server's, they are answered
 * before any session is looked up or created and before the login wall: the caller (a machine)
 * has no session, and the ticket header is the only credential. Nothing here reads or sets a cookie.
 */
export const TRANSFER_ROUTES: ReadonlySet<string> = new Set([
	"/api/v2/transfer/files/[[id]]",
	"/api/v2/transfer/blob",
]);

export function isTransferRoute(routeId: string | null | undefined): boolean {
	return !!routeId && TRANSFER_ROUTES.has(routeId);
}

type Resolve = (event: RequestEvent) => Response | Promise<Response>;

export async function handleTransfer(event: RequestEvent, resolve: Resolve): Promise<Response> {
	event.locals.sessionId = "";
	event.locals.isAdmin = false;
	event.locals.locale = "en";
	const response = await resolve(event);
	response.headers.delete("set-cookie");
	response.headers.set("Cache-Control", "no-store");
	return response;
}
