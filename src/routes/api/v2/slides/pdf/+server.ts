/**
 * The one-click vector PDF of a slides artifact (ADR 0111), made by the
 * stack's boxed Chromium: Gotenberg's where the `office` profile runs it (the
 * deck goes as a page laid out by CSS alone, `staticPrint.ts`, because that
 * Chromium runs no JavaScript), else the `fetch` profile's browser (reveal's
 * own print layout). `GET` says whether either is there; `POST` renders the
 * deck sent in the body (the user's own content, never looked up by id).
 * Without a renderer the app offers the print tab instead.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { MAX_DECK_CHARS } from "#lib/server/slides/document.ts";
import { slidesPdf, slidesPdfAvailable } from "#lib/server/slides/exports.ts";

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	return json({ available: await slidesPdfAvailable() });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	const body = (await request.json().catch(() => null)) as {
		content?: unknown;
		logo?: unknown;
		notes?: unknown;
		title?: unknown;
	} | null;
	if (!body || typeof body.content !== "string" || !body.content.trim()) {
		error(400, "Send the deck as `content`.");
	}
	if (body.content.length > MAX_DECK_CHARS) error(413, "That deck is too large for a PDF.");
	return slidesPdf(
		{
			content: body.content,
			logo: typeof body.logo === "string" ? body.logo : undefined,
			notes: body.notes === true,
		},
		request.signal
	);
};
