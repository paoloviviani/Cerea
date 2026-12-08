/**
 * "PowerPoint" for a Markdown deck (ADR 0136, C273): the deck's slides as an editable `.pptx`, made
 * by the document service from the deck's Markdown (`deckToPptx`, no model). `GET` says whether this
 * deployment can; `POST` converts the deck sent in the body (the user's own content, never looked up
 * by id) and answers the file, or (`check`) the slides written in HTML, which keep their text, lists,
 * pictures and tables but not their design. An HTML deck is refused (400): it is a web page, not slides in layouts.
 */
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { logger } from "$lib/server/logger";
import { DocumentsError, canCreateFormat, createDocument } from "$lib/server/documents/client";
import { deckToPptx } from "$lib/server/slides/pptxSpec";
import { MAX_DECK_CHARS } from "$lib/server/slides/document";

const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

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
	if (!(await canCreateFormat("pptx"))) error(501, "This deployment cannot make PowerPoint files.");
	const deck = deckToPptx(body.content);
	if ("error" in deck) {
		error(
			deck.error === "html" ? 400 : deck.error === "too_many" ? 413 : 400,
			deck.error === "html"
				? "This deck is a web page: ask the assistant for a PowerPoint file instead."
				: deck.error === "too_many"
					? "This deck has too many slides for a PowerPoint file."
					: "The deck has no slides."
		);
	}
	// `check`: which slides will come out simpler, so the person is told before the download
	if (body.check === true) return json({ custom: deck.custom });
	const stem =
		deck.spec.title
			.replace(/[^\p{L}\p{N} _-]+/gu, "")
			.trim()
			.replace(/\s+/g, "-")
			.slice(0, 80) || "slides";
	try {
		const made = await createDocument(
			{ format: "pptx", spec: deck.spec, file_name: `${stem}.pptx` },
			deck.images,
			undefined,
			{ signal: request.signal }
		);
		const dropped = deck.dropped.html + deck.dropped.images;
		return new Response(new Uint8Array(made.bytes), {
			headers: {
				"Content-Type": made.content_type || PPTX_TYPE,
				"Content-Disposition": `attachment; filename="slides.pptx"; filename*=UTF-8''${encodeURIComponent(`${stem}.pptx`)}`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"X-Export-Dropped": String(dropped),
			},
		});
	} catch (err) {
		if (err instanceof DocumentsError) {
			logger.warn({ err: err.message }, "slides_pptx_failed");
			error(502, "The PowerPoint file could not be made.");
		}
		throw err;
	}
};
