/**
 * "PowerPoint" for a Markdown deck (ADR 0136, C273): the deck's slides as an editable `.pptx`, made
 * by the document service from the deck's Markdown (`deckToPptx`, no model). `GET` says whether this
 * deployment can; `POST` converts the deck sent in the body (the user's own content, never looked up
 * by id) and answers the file, or (`check`) the slides written in HTML, which keep their text, lists,
 * pictures and tables but not their design. An HTML deck is refused (400): it is a web page, not slides in layouts.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { canCreateFormat } from "#lib/server/documents/client.ts";
import { MAX_DECK_CHARS } from "#lib/server/slides/document.ts";
import { slidesPptx, slidesPptxCheck } from "#lib/server/slides/exports.ts";

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	return json({ available: await canCreateFormat("pptx") });
};

export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	const body = (await request.json().catch(() => null)) as {
		content?: unknown;
		check?: unknown;
	} | null;
	if (!body || typeof body.content !== "string" || !body.content.trim()) {
		error(400, "Send the deck as `content`.");
	}
	if (body.content.length > MAX_DECK_CHARS) error(413, "That deck is too large.");
	if (body.check === true) return json(await slidesPptxCheck(body.content));
	return slidesPptx(body.content, request.signal);
};
