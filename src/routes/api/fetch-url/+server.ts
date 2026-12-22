import { error } from "@sveltejs/kit";
import { MAX_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { logger } from "#lib/server/logger.ts";
import { contentFetch, isValidUrl } from "#lib/server/urlSafety.ts";
import { fetchPage, rendererConfigured } from "#lib/server/fetching/index.ts";

// The attachment limit: this endpoint fetches a URL into the composer as an attachment.
const MAX_FILE_SIZE = MAX_ATTACHMENT_BYTES;
const MAX_FILE_MB = MAX_ATTACHMENT_BYTES / 1024 / 1024;
const FETCH_TIMEOUT = 30000; // 30 seconds
const MAX_REDIRECTS = 5;
const SECURITY_HEADERS: HeadersInit = {
	// Prevent any active content from executing if someone navigates directly to this endpoint.
	"Content-Security-Policy":
		"default-src 'none'; frame-ancestors 'none'; sandbox; script-src 'none'; img-src 'none'; style-src 'none'; connect-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
};

export async function GET({ url }) {
	const targetUrl = url.searchParams.get("url");

	if (!targetUrl) {
		logger.warn("Missing 'url' parameter");
		throw error(400, "Missing 'url' parameter");
	}

	if (!isValidUrl(targetUrl, { blockInternalNetworks: true })) {
		logger.warn({ targetUrl }, "Enter a web address that starts with https://.");
		throw error(400, "Enter a web address that starts with https://.");
	}

	// Fetch with timeout, following redirects manually to validate each hop
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

	let currentUrl = targetUrl;
	let response: Response;
	let redirectCount = 0;

	try {
		// eslint-disable-next-line no-constant-condition
		while (true) {
			response = await contentFetch(currentUrl, {
				signal: controller.signal,
				redirect: "manual",
				headers: {
					"User-Agent": "Cerea-Attachment-Fetcher/1.0",
				},
			});

			if (response.status >= 300 && response.status < 400) {
				redirectCount++;
				if (redirectCount > MAX_REDIRECTS) {
					throw error(502, "That address redirects too many times.");
				}

				const location = response.headers.get("location");
				if (!location) {
					throw error(502, "That address redirects to a place that cannot be followed.");
				}

				// Resolve relative redirects against the current URL
				const redirectUrl = new URL(location, currentUrl).toString();

				if (!isValidUrl(redirectUrl, { blockInternalNetworks: true })) {
					logger.warn(
						{ redirectUrl, originalUrl: targetUrl },
						"Redirect to unsafe URL blocked (SSRF)"
					);
					throw error(403, "That address redirects to a place that is not allowed.");
				}

				currentUrl = redirectUrl;
				continue;
			}

			break;
		}
	} finally {
		clearTimeout(timeoutId);
	}

	if (!response.ok) {
		logger.error({ targetUrl, response }, "Error fetching URL. Response not ok.");
		throw error(response.status, `Could not get that web address: ${response.statusText}`);
	}

	// Check content length if available
	const contentLength = response.headers.get("content-length");
	if (contentLength && parseInt(contentLength) > MAX_FILE_SIZE) {
		throw error(413, `That file is too large (up to ${MAX_FILE_MB} MB).`);
	}

	// Stream the response back
	const originalContentType = response.headers.get("content-type") || "application/octet-stream";

	// With a renderer deployed (ADR 0167) HTML goes through `fetchPage`, the same
	// direct-first rule `web_fetch` follows — but **only HTML**.
	// This endpoint fetches attachments of every kind, and a PDF or a .docx put
	// through a browser is at best a waste and at worst a different file. The
	// byte-streaming path below is therefore untouched; the renderer is an
	// alternative for the one content type where "what the server sent" and
	// "what a person would see" differ.
	if (originalContentType.includes("text/html") && rendererConfigured()) {
		try {
			const rendered = await fetchPage(currentUrl);
			logger.info({ url: currentUrl, backend: rendered.backend }, "fetch_url_rendered");
			// The first response is not used: release its connection.
			await response.body?.cancel().catch(() => {});
			return new Response(rendered.content, {
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"X-Forwarded-Content-Type": originalContentType,
					"X-Fetch-Backend": rendered.backend,
					"Cache-Control": "public, max-age=3600",
					...SECURITY_HEADERS,
				},
			});
		} catch (err) {
			// Logged, then fall through to the bytes already in hand. Failing the
			// attachment instead would make a renderer outage look like a broken
			// link, and an unrendered page is a worse answer rather than none.
			logger.warn({ err, url: currentUrl }, "fetch_url_render_failed_using_raw");
		}
	}

	// Send as text/plain for safety; expose the original type via secondary header
	const safeContentType = "text/plain; charset=utf-8";
	const contentDisposition = response.headers.get("content-disposition");

	const headers: HeadersInit = {
		"Content-Type": safeContentType,
		"X-Forwarded-Content-Type": originalContentType,
		"Cache-Control": "public, max-age=3600",
		...(contentDisposition ? { "Content-Disposition": contentDisposition } : {}),
		...SECURITY_HEADERS,
	};

	// Get the body as array buffer to check size
	const arrayBuffer = await response.arrayBuffer();

	if (arrayBuffer.byteLength > MAX_FILE_SIZE) {
		throw error(413, `That file is too large (up to ${MAX_FILE_MB} MB).`);
	}

	return new Response(arrayBuffer, { headers });
}
