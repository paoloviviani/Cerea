import { fetchPage } from "#lib/server/fetching/index.ts";
import { detectGate } from "#lib/server/fetching/pageQuality.ts";
import { readablePageText } from "#lib/server/fetching/readable.ts";
import { canonicalUrl } from "./fetchUrlUtils";

export type StoredFetch = { ok: true; file: File; finalUrl: string } | { ok: false; error: string };

/** A file name from text: no path or control characters, no marks that break a list. */
function cleanName(raw: string): string {
	return (
		raw
			// eslint-disable-next-line no-control-regex
			.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 100)
	);
}

/**
 * A web page or document as a file to keep, read the way `web_fetch` reads it: the same fetch
 * (`fetchPage`: the configured backend, the SSRF guard, the size cap and the content-type
 * handling), never a second way to reach the network.
 *
 * A document (PDF, Word, Excel, PowerPoint, epub) is kept as the file itself, and the reader of
 * the destination extracts it like any upload. A page is kept as its readable text in Markdown,
 * headed by its title and its address, so the source stays with the content. A consent or
 * pay-or-accept wall is refused: it is not the page. What comes back is outside content: the
 * caller stores it and never acts on it.
 *
 * The caller has already checked that the address is one the user supplied, search returned or
 * was approved (`isAllowedUrl`), exactly as for `web_fetch`.
 */
export async function fetchForStorage(url: string): Promise<StoredFetch> {
	if (!canonicalUrl(url)) return { ok: false, error: "The URL must be a valid HTTPS URL." };
	try {
		const fetched = await fetchPage(url, {});
		const finalUrl = canonicalUrl(fetched.url) ?? url;
		const host = new URL(finalUrl).hostname.replace(/^www\./, "");
		if (fetched.document) {
			const name = cleanName(fetched.document.filename) || `${host}.pdf`;
			return {
				ok: true,
				finalUrl,
				file: new File([new Uint8Array(fetched.document.bytes)], name, {
					type: fetched.document.mime,
				}),
			};
		}
		if (fetched.picture) {
			return {
				ok: false,
				error: "That address is a picture, not a page or a document. Nothing was added.",
			};
		}
		const text = (fetched.feed ? fetched.content : readablePageText(fetched.content)).trim();
		if (!text) return { ok: false, error: "That page had no readable text." };
		if (!fetched.feed && detectGate(text, finalUrl)) {
			return {
				ok: false,
				error:
					"The page showed a consent notice or a wall that could not be passed, so its content was not read. Nothing was added.",
			};
		}
		const title = fetched.title?.trim() || host;
		const body = `# ${title}\n\nSource: ${finalUrl}\n\n${text}\n`;
		return {
			ok: true,
			finalUrl,
			file: new File([body], `${cleanName(title) || host}.md`, { type: "text/markdown" }),
		};
	} catch (error) {
		return {
			ok: false,
			error: `Could not fetch that page: ${error instanceof Error ? error.message : "unknown error"}`,
		};
	}
}
