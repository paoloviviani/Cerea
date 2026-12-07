import type { RequestEvent } from "@sveltejs/kit";

/**
 * The two routes the Office editor server calls. They are answered before any session is looked up
 * or created and before the login wall: the server has no session, and nothing it receives may
 * carry one (no cookie is read, none is set). Each route checks a link Cerea signed for one file
 * version and the server's own JWT (`callback.ts`, the file route).
 */
export const DOCUMENT_SERVER_ROUTES: ReadonlySet<string> = new Set([
	"/euro-office/file/[token]",
	"/euro-office/callback/[token]",
]);

export function isDocumentServerRoute(routeId: string | null | undefined): boolean {
	return !!routeId && DOCUMENT_SERVER_ROUTES.has(routeId);
}

type Resolve = (event: RequestEvent) => Response | Promise<Response>;

export async function handleDocumentServer(
	event: RequestEvent,
	resolve: Resolve
): Promise<Response> {
	event.locals.sessionId = "";
	event.locals.isAdmin = false;
	event.locals.locale = "en";
	const response = await resolve(event);
	response.headers.delete("set-cookie");
	response.headers.set("Cache-Control", "no-store");
	return response;
}

/** The path as it may be logged: these routes carry a signed link in the path, so the route is logged instead. */
export function loggablePath(event: Pick<RequestEvent, "route" | "url">): string {
	return isDocumentServerRoute(event.route?.id) ? (event.route.id as string) : event.url.pathname;
}
