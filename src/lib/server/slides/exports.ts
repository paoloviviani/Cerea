/**
 * Slides as PDF and PowerPoint, and the organisation's logo (ADR 0111, ADR 0136). Shared by
 * `/api/v2/slides/*` and `/api/v3`. The content is the caller's own, never looked up by id.
 * Failures are SvelteKit `error()`s.
 */
import { error } from "@sveltejs/kit";
import { createHash } from "node:crypto";
import { logger } from "#lib/server/logger.ts";
import { DocumentsError, canCreateFormat, createDocument } from "#lib/server/documents/client.ts";
import {
	ConversionError,
	convertDeckHtmlToPdf,
	isGotenbergEnabled,
} from "#lib/server/office/gotenberg.ts";
import { slideDefaults } from "#lib/server/slideDefaults.ts";
import { buildPrintDocument, MAX_DECK_CHARS } from "./document";
import { deckToPptx } from "./pptxSpec";
import {
	PdfBusyError,
	PdfTimeoutError,
	PdfTooLargeError,
	PdfUnavailableError,
	renderDeckPdf,
	serverPdfAvailable,
} from "./renderPdf";
import { buildStaticPrintDocument } from "./staticPrint";

const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Whether the server can make a deck's PDF. */
export const slidesPdfAvailable = async () => isGotenbergEnabled() || (await serverPdfAvailable());

export async function slidesPdf(
	input: { content: string; logo?: string; notes?: boolean },
	signal: AbortSignal
): Promise<Response> {
	const { content } = input;
	if (content.length > MAX_DECK_CHARS) error(413, "That deck is too large for a PDF.");
	if (isGotenbergEnabled()) {
		try {
			const { html, title } = await buildStaticPrintDocument({
				content,
				logo: input.logo,
				notes: input.notes === true,
			});
			const pdf = await convertDeckHtmlToPdf(html, { signal });
			return pdfResponse(pdf, title);
		} catch (err) {
			if (err instanceof ConversionError) {
				if (err.kind === "busy") error(429, "Other PDFs are being made. Try again in a moment.");
				if (err.kind === "too_large") error(413, "The PDF came out too large.");
				if (err.kind === "timeout") error(504, "The PDF took too long to make.");
				if (err.kind === "unavailable") error(501, "No page renderer is available.");
			}
			logger.warn({ err }, "slides_pdf_failed");
			error(500, "The PDF could not be made.");
		}
	}
	if (!(await serverPdfAvailable())) error(501, "No page renderer is available.");
	const { html, title } = await buildPrintDocument({
		content,
		logo: input.logo,
		print: { notes: input.notes === true },
	});
	try {
		return pdfResponse(await renderDeckPdf(html), title);
	} catch (err) {
		if (err instanceof PdfUnavailableError) error(501, "No page renderer is available.");
		if (err instanceof PdfBusyError)
			error(429, "Other PDFs are being made. Try again in a moment.");
		if (err instanceof PdfTooLargeError) error(413, "The PDF came out too large.");
		if (err instanceof PdfTimeoutError) error(504, "The PDF took too long to make.");
		logger.warn({ err }, "slides_pdf_failed");
		error(500, "The PDF could not be made.");
	}
}

function pdfResponse(pdf: Buffer, title: string): Response {
	const name = `${
		title
			.replace(/[^\p{L}\p{N} _-]+/gu, "")
			.trim()
			.replace(/\s+/g, "-") || "slides"
	}.pdf`;
	return new Response(new Uint8Array(pdf), {
		headers: {
			"Content-Type": "application/pdf",
			"Content-Disposition": `attachment; filename="slides.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

/** The deck in the layouts of a `.pptx`, or the refusal of one that cannot be made. */
async function pptxDeck(content: string) {
	if (content.length > MAX_DECK_CHARS) error(413, "That deck is too large.");
	if (!(await canCreateFormat("pptx"))) error(501, "This deployment cannot make PowerPoint files.");
	const deck = deckToPptx(content);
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
	return deck;
}

/** Which slides will come out simpler, so the user is told before the download. */
export async function slidesPptxCheck(content: string) {
	return { custom: (await pptxDeck(content)).custom };
}

export async function slidesPptx(content: string, signal: AbortSignal): Promise<Response> {
	const deck = await pptxDeck(content);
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
			{ signal }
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
}

const DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml));base64,([a-z0-9+/=]+)$/i;

/** The organisation's slide logo as the image itself, for a browser to cache. */
export function slideLogo(request: Request): Response {
	const logo = slideDefaults().logo;
	const match = logo ? DATA_URL.exec(logo) : null;
	if (!match) error(404, "No logo is set.");
	const bytes = Buffer.from(match[2], "base64");
	const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"`;
	const headers = {
		ETag: etag,
		"Cache-Control": "private, max-age=300",
		"Content-Type": match[1].toLowerCase(),
		// An SVG can carry script: it is only ever read as bytes, never navigated to
		"Content-Security-Policy": "default-src 'none'; sandbox;",
		"X-Content-Type-Options": "nosniff",
	};
	if (request.headers.get("if-none-match") === etag)
		return new Response(null, { status: 304, headers });
	return new Response(bytes, { headers });
}
