import type { RequestEvent } from "@sveltejs/kit";

/**
 * The run tool endpoint (ADR 0166 step 4) is answered before any session is looked up and before
 * the login wall, like the transfer endpoint: the caller (a machine) has no session, and the run
 * token in the header is the only credential. Nothing here reads or sets a cookie.
 */
export const RUN_TOOL_ROUTE = "/api/v2/runs/[id]/mcp";

export async function handleRunTools(
	event: RequestEvent,
	resolve: (event: RequestEvent) => Response | Promise<Response>
): Promise<Response> {
	event.locals.sessionId = "";
	event.locals.isAdmin = false;
	event.locals.locale = "en";
	const response = await resolve(event);
	response.headers.delete("set-cookie");
	response.headers.set("Cache-Control", "no-store");
	return response;
}
