/**
 * Fetching a URL somebody named.
 *
 * **This is not search.** Given a plain URL you do not search for it, you fetch
 * it, and the two have different costs and failure modes. Keeping them apart is
 * why this module exists rather than being a branch inside a search path.
 *
 * There is no setting (ADR 0167). A page is read directly first, through the
 * SSRF guard. When a headless renderer is deployed (`PLAYWRIGHT_WS_ENDPOINT`
 * is set: the `fetch` profile of the stack) it is the fallback for a page the
 * direct read could not turn into a real page: a growing share of the web is an
 * empty `<div>` to an HTTP client, returned with a 200 and no error to say the
 * page was never built. Without a renderer, every fetch is direct only.
 */

import { logger } from "#lib/server/logger.ts";
import { FetchStatusError, SLASH_RETRY_STATUSES, toggleTrailingSlash } from "./status";
import { isPermanentFetchFailure } from "./failure";
import { appConfig } from "#lib/server/appConfig.ts";

/** Who produced a page: a plain request, or the headless renderer. */
export type FetchBackend = "direct" | "playwright";

export interface FetchedPage {
	/** Final URL after redirects. */
	url: string;
	title: string | null;
	/** The page as text a model can read. */
	content: string;
	contentType: string;
	/** Which backend produced this, for the caller to log or show. */
	backend: FetchBackend;
	/**
	 * Whether `content` is a main-content extraction rather than the page
	 * (or response body) as delivered. `false` for every backend that does not
	 * attempt extraction — that is not a failure, just a thing that was never
	 * tried.
	 */
	extracted: boolean;
	/**
	 * Set instead of `content` when the URL is a document (PDF, Word, Excel,
	 * PowerPoint, epub) rather than a page. The caller extracts it with
	 * `extractDocument`, the reader an attached file uses.
	 */
	document?: { bytes: ArrayBuffer; mime: string; filename: string };
	/** Set instead of `content` when the URL is a picture: the caller keeps it as a file. */
	picture?: { bytes: ArrayBuffer; mime: string; ext: string };
	/** `content` is already the compact list of an RSS/Atom feed: plain text, not markup to strip. */
	feed?: boolean;
	/** The page's main links (text and absolute URL), taken from the whole page, not the extracted article. */
	links?: import("./links").PageLink[];
	/** The page's main pictures (description and absolute URL), taken from the whole page like `links`. */
	pictures?: import("./pictures").PagePicture[];
	/** Absolute URLs of feeds the page advertises in its head (at most 3). */
	feeds?: string[];
	/** Said to the model above the content: which address actually answered, after a retry. */
	note?: string;
}

/**
 * Whether a renderer is deployed: `PLAYWRIGHT_WS_ENDPOINT` is set (non-empty
 * after trimming), the same test the Mermaid and slide renderers use. Read
 * fresh on every call: the stored configuration can change at runtime.
 */
export function rendererConfigured(): boolean {
	return (appConfig.PLAYWRIGHT_WS_ENDPOINT || "").trim() !== "";
}

/**
 * Whether the retired `FETCH_BACKEND` is still set, in the environment or in
 * the stored configuration (which is left in place, so a rollback reads it
 * again). Its value is never read or reported: only that the name is there.
 */
export function retiredFetchBackendSet(): boolean {
	return (appConfig.FETCH_BACKEND || "").trim() !== "";
}

/** One warning at boot when the retired key is still set: its name, never its value. */
export function warnIfRetiredFetchBackendSet(): void {
	if (!retiredFetchBackendSet()) return;
	logger.warn(
		"FETCH_BACKEND is no longer read; the browser is used as a fallback whenever PLAYWRIGHT_WS_ENDPOINT is set"
	);
}

export interface FetchOptions {
	/**
	 * Skip the direct attempt and read the page in the browser. Means nothing
	 * without a renderer: the page is then read directly.
	 */
	render?: boolean;
	/** One plain request to this very address: no browser fallback, no other spelling of it. */
	directOnly?: boolean;
}

/**
 * A page is read directly first, through the SSRF guard and document handling,
 * and the browser is the fallback: it costs a browser context and seconds, and
 * most pages do not need it. The direct result is used
 * when it is a real page (`looksLikeRealPage`: enough readable text, not a
 * consent notice, not an empty JavaScript shell); otherwise, and when the
 * direct fetch fails outright (a 403 bot wall, a timeout), the page is rendered,
 * unless the renderer's cached probe says it is down: the direct result or
 * error is then returned at once, not after a connect timeout.
 * `FetchedPage.backend` says which produced the result.
 */
async function fetchDirectFirst(url: string): Promise<FetchedPage> {
	const { fetchDirectDetailed } = await import("./direct");
	const { renderWithPlaywright } = await import("./playwright");
	const { looksLikeRealPage } = await import("./pageQuality");
	const { readablePageText } = await import("./readable");
	let direct: FetchedPage | null = null;
	let directError: unknown = null;
	try {
		const { page, raw } = await fetchDirectDetailed(url);
		direct = page;
		const isHtml = !page.document && !page.picture && /html/i.test(page.contentType);
		// A document, a picture, or text that is not a page (JSON, plain text), has nothing a browser would add.
		if (!isHtml) return page;
		// Judge the whole page's readable text, not only Readability's article: a
		// homepage is a list of headlines, yet is a real page.
		const full = readablePageText(raw.content);
		if (looksLikeRealPage(full, raw.url, raw.content)) {
			// Readability keeping only a fragment of a text-rich page (a list of
			// headlines has no article) would hand the model a fragment of it.
			if (page.extracted && readablePageText(page.content).length < full.length * 0.3) {
				return raw;
			}
			return page;
		}
		logger.debug({ url }, "fetch_direct_thin_rendering");
	} catch (err) {
		directError = err;
		logger.debug({ url, err: String(err) }, "fetch_direct_failed_rendering");
	}
	const { probePlaywrightHealth } = await import("./playwright");
	if (!(await probePlaywrightHealth()).reachable) {
		logger.debug({ url }, "fetch_render_skipped_renderer_down");
		if (direct) return direct;
		throw directError;
	}
	try {
		return await renderWithPlaywright(url);
	} catch (err) {
		// A thin direct page beats no answer when the renderer is down.
		if (direct) {
			logger.warn({ url, err: String(err) }, "fetch_render_failed_using_direct");
			return direct;
		}
		// The site's own answer (a 403) says more than a renderer that is down, and so does a
		// refused address, which the browser only reports as a failed navigation.
		if (
			!(err instanceof FetchStatusError) &&
			(directError instanceof FetchStatusError || isPermanentFetchFailure(directError))
		) {
			throw directError;
		}
		throw err;
	}
}

/**
 * A fetch that, on a 403, 404 or 410, tries once more with the path's trailing
 * slash toggled (`/feed/` and `/feed`). One extra request at most; the toggled
 * address goes through the same guard and checks as any other. When it
 * answers, the page says which address did.
 */
export async function fetchPage(url: string, options: FetchOptions = {}): Promise<FetchedPage> {
	try {
		return await fetchPageOnce(url, options);
	} catch (err) {
		if (options.directOnly) throw err;
		if (!(err instanceof FetchStatusError) || !SLASH_RETRY_STATUSES.has(err.status)) throw err;
		const toggled = toggleTrailingSlash(url);
		if (!toggled) throw err;
		logger.debug({ url, toggled, status: err.status }, "fetch_retry_slash_toggled");
		try {
			const page = await fetchPageOnce(toggled, options);
			return { ...page, note: `Fetched ${toggled} \u2014 ${url} answered ${err.status}.` };
		} catch {
			throw new FetchStatusError(err.status, true);
		}
	}
}

async function fetchPageOnce(url: string, options: FetchOptions = {}): Promise<FetchedPage> {
	if (options.directOnly || !rendererConfigured()) {
		const { fetchDirect } = await import("./direct");
		return fetchDirect(url);
	}
	if (options.render) {
		const { renderWithPlaywright } = await import("./playwright");
		return renderWithPlaywright(url);
	}
	return fetchDirectFirst(url);
}
