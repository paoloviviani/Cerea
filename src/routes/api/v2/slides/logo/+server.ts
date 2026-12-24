/**
 * The organisation's slide logo (ADR 0111), served as the image itself so it
 * stays out of the page data that every navigation carries. Signed-in users
 * and sessions only; cacheable by the browser; 404 when none is set.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { slideLogo } from "#lib/server/slides/exports.ts";

export const GET: RequestHandler = async ({ locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	return slideLogo(request);
};
