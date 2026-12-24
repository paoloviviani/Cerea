/**
 * The browser extension as a zip (ADR 0149), for a signed-in user: Resources, Connectors links
 * here. The login wall refuses a signed-out request before it arrives.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { extensionAvailable } from "#lib/server/browser/extensionAvailable.ts";
import { extensionZip } from "#lib/server/browser/extensionZip.ts";

export const GET: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	if (!extensionAvailable()) error(404, "Not found");
	const { bytes, etag } = extensionZip();
	const headers = {
		etag,
		"cache-control": "private, no-cache",
		"x-content-type-options": "nosniff",
	};
	if (request.headers.get("if-none-match") === etag) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(bytes, {
		headers: {
			...headers,
			"content-type": "application/zip",
			"content-disposition": 'attachment; filename="cerea-browser-extension.zip"',
		},
	});
};
