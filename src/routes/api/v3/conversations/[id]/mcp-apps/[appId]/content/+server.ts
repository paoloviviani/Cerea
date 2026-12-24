import { Readable } from "node:stream";
import { getMcpAppContentEndpoint } from "#lib/api/v3/artifacts.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { SHA256_HEX } from "#lib/server/blobs/contentAddressed.ts";
import { openCardPage } from "#lib/server/mcp/apps/cardRoutes.ts";

export const GET = apiRoute(getMcpAppContentEndpoint, async ({ locals, params }) => {
	const conversationId = await ownedConversationId(locals, params.id);
	const page = SHA256_HEX.test(params.appId)
		? await openCardPage(conversationId, params.appId, locals.user?._id)
		: "missing";
	if (page === "missing") throw new ApiProblem("not_found", "No such page.");
	if (page === "not_allowed") throw new ApiProblem("forbidden", "Apps are not allowed here.");
	return new Response(Readable.toWeb(page.stream) as ReadableStream, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Security-Policy": "default-src 'none'; sandbox;",
			"X-Content-Type-Options": "nosniff",
			"Content-Disposition": "attachment",
			"Cache-Control": "private, max-age=3600",
			"Content-Length": String(page.size),
		},
	});
});

export const fallback = apiMethodNotAllowed;
