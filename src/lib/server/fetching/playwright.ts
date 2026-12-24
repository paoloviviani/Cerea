/**
 * Fetch a URL by rendering it in a real browser.
 *
 * The renderer is a separate container on the compose network
 * (the `fetch` profile of the stack, the deploy kit's `compose.yaml`), reached over Playwright's
 * `run-server` protocol. It runs no code of ours and publishes no port; see
 * `docs/browser.md` in the gateway repository for why it can never publish one.
 *
 * **The version pin is load-bearing.** `connect()` compares client and server
 * at *minor* granularity and refuses a mismatch with `428 Precondition
 * Required` — no browser, no fallback, no useful message unless somebody put
 * one here. That is why `package.json` pins `playwright` exactly rather than
 * with a caret: a caret range against this protocol is an outage waiting for an
 * unrelated `npm install`.
 *
 * The SSRF guard still applies. A browser follows redirects, runs scripts that
 * can fetch again, and resolves DNS itself, so the URL is checked before it is
 * handed over, and the browser's own requests are checked as they happen: a
 * route handler for each request it routes, and a listener that checks every
 * redirect hop (the route handler sees only the first URL of a redirect
 * chain). The hop check is made as the hop is announced, so the request may
 * already have been sent when it fails; the page is then closed and its result
 * discarded. Service workers are blocked so no request bypasses these checks.
 * Beyond that the residual risk of rendering at all remains, which is why the
 * renderer has no credentials and sits on no network but the compose one.
 */

import { FetchStatusError } from "./status";
import { PermanentFetchError } from "./failure";
import { discoverFeeds } from "./feed";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import http from "node:http";
import { assertSafeBrowserRequest, isValidUrl } from "#lib/server/urlSafety.ts";
import { logger } from "#lib/server/logger.ts";
import type { FetchedPage } from "./index";
import {
	ACCEPT_LANGUAGE,
	fetchBytes,
	isPageContentType,
	pageFromBytes,
	probeContentType,
} from "./bytes";
import type { Page } from "playwright";
import { readablePageText } from "./readable";
import { extractMainLinks } from "./links";
import { extractMainPictures } from "./pictures";
import { handleConsent, prepareConsent } from "./consent";
import { appConfig } from "#lib/server/appConfig.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

/**
 * Where the renderer listens, inside the compose network only. Empty means no
 * renderer is deployed (the stack's `fetch` profile is off), not "try the
 * usual address": a fallback there made the admin screen report the missing
 * service as an error ("getaddrinfo ENOTFOUND playwright") instead of saying
 * it is not configured.
 */
function endpoint(): string {
	return (appConfig.PLAYWRIGHT_WS_ENDPOINT || "").trim();
}

/** The reason reported when PLAYWRIGHT_WS_ENDPOINT is empty. */
export const NOT_CONFIGURED = "not configured";

export interface PlaywrightHealth {
	reachable: boolean;
	/** Present only when unreachable — why, for the admin screen and the logs. */
	reason?: string;
}

const HEALTH_CACHE_MS = 30_000;
let cachedHealth: (PlaywrightHealth & { checkedAt: number }) | undefined;

/**
 * A plain HTTP GET expecting 200, on the renderer's own port — exactly the
 * shape of `run-server`'s own container healthcheck
 * (`require('http').get({host,port,timeout:4000}, r => r.statusCode === 200)`),
 * not a Playwright handshake and not a spawned browser. Host and port are
 * parsed from `PLAYWRIGHT_WS_ENDPOINT` rather than a second hardcoded
 * address, so the probe and the real connection can never point at
 * different places.
 */
function probeOnce(host: string, port: number): Promise<PlaywrightHealth> {
	return new Promise((resolve) => {
		const req = http.get({ host, port, path: "/", timeout: 4_000 }, (res) => {
			res.resume(); // Drain so the socket can close; the body is never read.
			resolve(
				res.statusCode === 200
					? { reachable: true }
					: { reachable: false, reason: `answered ${res.statusCode}` }
			);
		});
		req.on("timeout", () => {
			req.destroy();
			resolve({ reachable: false, reason: "timed out" });
		});
		req.on("error", (err) => resolve({ reachable: false, reason: err.message }));
	});
}

/**
 * Whether the configured renderer currently answers, cached for
 * `HEALTH_CACHE_MS` so assembling a tool list (once per turn) or loading the
 * admin screen does not probe on every call, while a renderer that came up
 * moments ago is still noticed within that window.
 *
 * **Deliberately not a one-time startup check, cached for the life of the
 * process.** That was considered and rejected: `run-server`'s own
 * healthcheck has a 60-second start period, and this chat routinely finishes
 * booting before the renderer is ready — a boot-time snapshot would report
 * "not deployed" against a stack that is about to become healthy, and stay
 * wrong until somebody restarted the chat. It fails in the other direction
 * too: the renderer can be stopped or removed after boot, and a cached
 * "available" from startup would keep advertising a tool that no longer
 * works. A short, repeatedly-refreshed cache is the only version of this
 * that stays honest for the life of the process; see `initServer` for the
 * one-off boot-time log line this does not replace.
 */
export async function probePlaywrightHealth(): Promise<PlaywrightHealth> {
	if (!endpoint()) {
		return { reachable: false, reason: NOT_CONFIGURED };
	}
	const now = Date.now();
	if (cachedHealth && now - cachedHealth.checkedAt < HEALTH_CACHE_MS) {
		return { reachable: cachedHealth.reachable, reason: cachedHealth.reason };
	}
	let host: string;
	let port: number;
	try {
		const url = new URL(endpoint());
		host = url.hostname;
		port = url.port ? Number(url.port) : 3000;
	} catch {
		const result: PlaywrightHealth = {
			reachable: false,
			reason: "PLAYWRIGHT_WS_ENDPOINT is not a valid URL",
		};
		cachedHealth = { ...result, checkedAt: now };
		return result;
	}
	const result = await probeOnce(host, port);
	cachedHealth = { ...result, checkedAt: now };
	return result;
}

export const BROWSER_EXTRA_HEADERS = {
	"Accept-Encoding": "gzip, deflate",
	"Accept-Language": ACCEPT_LANGUAGE,
};
const NAVIGATION_TIMEOUT_MS = 30_000;
// A bounded window given to client-side rendering after `domcontentloaded`,
// which fires before a React/Vue/etc. page has produced anything — the whole
// reason this renderer exists. `networkidle` is not used as the *navigation*
// condition (`goto`'s own `waitUntil`) because a page with polling or
// analytics never goes quiet and the navigation would then fail on timeout,
// reading as "the site is down". Waiting for it *after* navigation, capped and
// swallowed on timeout, gets the same settle without that failure mode: a page
// that goes idle sooner returns sooner, and one that never does still returns
// at the ceiling with whatever it has rendered by then.
const RENDER_SETTLE_TIMEOUT_MS = 4_000;
const WHOLE_PAGE_COMPARE_MAX = 3_000_000;
export const MAX_CHARS = 10 * 1024 * 1024;

let readabilityScript: string | undefined;

/**
 * The vendored Readability source (`@mozilla/readability`, Apache-2.0 —
 * `LICENSE.md` ships alongside it in the package), read once from
 * `node_modules` and injected into the page verbatim. This is script *we*
 * ship, not anything reaching this function from a model or a user: the rule
 * against server-side execution of model output is about who supplies the
 * code, not where it runs, and nothing here does either.
 */
function loadReadabilityScript(): string {
	if (readabilityScript === undefined) {
		const require = createRequire(import.meta.url);
		readabilityScript = readFileSync(
			require.resolve("@mozilla/readability/Readability.js"),
			"utf-8"
		);
	}
	return readabilityScript;
}

interface ReadabilityArticle {
	title: string | null;
	content: string;
}

interface ReadabilityCtor {
	new (doc: Document): { parse(): ReadabilityArticle | null };
}

/**
 * Runs Readability inside the page's own DOM rather than serializing the page
 * back to this process and re-parsing it with a second DOM implementation
 * (e.g. jsdom): the page already has a real, fully-scripted DOM built by the
 * browser, and that DOM is inside the isolated renderer container, not this
 * one. `null` is a normal outcome, not a failure — Readability is tuned for
 * articles, and a docs page, a forum thread, an index page or a dashboard can
 * legitimately produce nothing extractable.
 */
async function extractMainContent(pageHandle: Page): Promise<ReadabilityArticle | null> {
	await pageHandle.addScriptTag({ content: loadReadabilityScript() });
	return pageHandle.evaluate(() => {
		const ReadabilityInPage = (window as Window & { Readability?: ReadabilityCtor }).Readability;
		if (!ReadabilityInPage) throw new Error("Readability did not load in the page");
		// Readability mutates the document it is given, so hand it a clone and
		// leave the live document alone for anything else read from the page.
		const clone = document.cloneNode(true) as Document;
		return new ReadabilityInPage(clone).parse();
	});
}

/**
 * Check every redirect hop the page makes against the same host check as the
 * route handler. Playwright's route handler sees only the first URL of a
 * redirect chain, so each hop is checked as its request is announced. A hop
 * that fails closes the page; `assertClean` then throws, so the result of a
 * page that followed one is never returned. The request itself may already be
 * on the wire when its check fails: this limits what the fetch returns, it does
 * not undo the request.
 */
export function guardRedirectHops(page: Page): { assertClean: () => Promise<void> } {
	const checks: Promise<void>[] = [];
	let blocked: string | null = null;
	page.on("request", (request) => {
		if (!request.redirectedFrom()) return;
		const hop = request.url();
		checks.push(
			assertSafeBrowserRequest(hop).catch((err) => {
				blocked ??= hop;
				logger.warn({ err: String(err) }, "playwright_redirect_blocked");
				return page.close().catch(() => {});
			})
		);
	});
	return {
		async assertClean() {
			await Promise.all(checks);
			if (blocked !== null) {
				throw new PermanentFetchError(
					"Blocked: the page redirected to an address that is not allowed."
				);
			}
		},
	};
}

/**
 * Connect, navigate one page to `url`, run `render` against it, and always
 * tear down — the one isolation recipe every capture in this file shares: a
 * fresh context per call (no cookies, no storage, no state carried from
 * whatever the last caller asked for), and `finally` blocks that close the
 * context and the browser regardless of how `render` ends. A leaked
 * connection holds a browser context in the other container for as long as
 * this process runs, and its memory grows with whatever page was open.
 *
 * Navigation itself is shared too: `domcontentloaded` fires before
 * client-side rendering has produced anything, then a bounded, swallowed wait
 * for `networkidle` gives a React/Vue/etc. page room to finish without
 * letting a page with polling or analytics (which never goes idle) fail the
 * whole call the way using `networkidle` as `goto`'s own wait condition
 * would. A response that answered with a non-2xx status still throws before
 * `render` ever runs, for every caller.
 */
async function withRenderedPage<T>(url: string, render: (page: Page) => Promise<T>): Promise<T> {
	if (!isValidUrl(url, { blockInternalNetworks: true })) {
		throw new PermanentFetchError("Invalid or unsafe URL (only HTTPS is supported).");
	}

	// Imported here rather than at module scope: a deployment that never selects
	// this backend should not pay for loading the driver, and a missing package
	// should fail when somebody chooses the feature rather than at boot.
	const { chromium } = await import("playwright");

	if (!endpoint()) {
		throw new Error(
			"No page renderer is configured (PLAYWRIGHT_WS_ENDPOINT is empty): the stack's " +
				"fetch profile is off."
		);
	}
	let browser;
	try {
		browser = await chromium.connect(endpoint(), { timeout: 15_000 });
	} catch (err) {
		logger.warn({ err, endpoint: endpoint() }, "playwright_connect_failed");
		throw new Error(
			"Could not reach the page renderer. It may not be deployed — the playwright " +
				"compose overlay is opt-in — or its version may not match this app's."
		);
	}

	try {
		const context = await browser.newContext({
			userAgent: "Cerea-Chat-Fetcher/1.0",
			javaScriptEnabled: true,
			// CVE-2026-111497 (Brotli decoder out-of-bounds write): the remote Chromium's
			// Brotli is unverified, so never advertise `br`. Chromium offers it on its own
			// over HTTPS; a well-behaved server then answers gzip or deflate instead.
			extraHTTPHeaders: BROWSER_EXTRA_HEADERS,
			// A service worker's requests are not seen by the route handler below.
			serviceWorkers: "block",
		});
		// The initial URL was validated above, but the browser loads subresources on its own.
		// Each request the route handler sees goes through the same host check (redirect hops
		// are checked separately, see `guardRedirectHops`). The route runs in this process
		// (Playwright's client side), so the name resolution is the chat container's, the one
		// that sees the compose hosts.
		await context.route("**/*", async (route) => {
			try {
				await assertSafeBrowserRequest(route.request().url());
			} catch (err) {
				logger.warn({ err: String(err) }, "playwright_request_blocked");
				await route.abort("blockedbyclient").catch(() => {});
				return;
			}
			await route.continue().catch(() => {});
		});
		// Cookies and autoconsent go on the context before the first navigation.
		const consent = await prepareConsent(context, url);
		const pageHandle = await context.newPage();
		const hops = guardRedirectHops(pageHandle);
		try {
			const response = await pageHandle.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: NAVIGATION_TIMEOUT_MS,
			});
			await hops.assertClean();
			if (response && !response.ok()) {
				throw new FetchStatusError(response.status());
			}

			await pageHandle
				.waitForLoadState("networkidle", { timeout: RENDER_SETTLE_TIMEOUT_MS })
				.catch(() => {});

			await handleConsent(pageHandle, consent);

			const result = await render(pageHandle);
			await hops.assertClean();
			return result;
		} catch (err) {
			// Closing the page on a refused hop makes the navigation itself fail; say why.
			await hops.assertClean();
			throw err;
		} finally {
			await context.close().catch(() => {});
		}
	} finally {
		await browser.close().catch(() => {});
	}
}

export async function renderWithPlaywright(url: string): Promise<FetchedPage> {
	// A browser navigated to a PDF starts a download or opens a viewer, neither
	// of which is text. Anything that does not say it is a page is fetched
	// directly (through the SSRF guard) and handled as bytes instead.
	const contentType = await probeContentType(url);
	if (contentType !== null && !isPageContentType(contentType)) {
		return pageFromBytes(await fetchBytes(url), "playwright");
	}
	try {
		return await renderPage(url);
	} catch (err) {
		// The probe cannot see a download that only starts on navigation (a
		// server that refuses HEAD, a redirect to a file). Fetch it as bytes.
		if (err instanceof Error && /download is starting/i.test(err.message)) {
			return pageFromBytes(await fetchBytes(url), "playwright");
		}
		throw err;
	}
}

async function renderPage(url: string): Promise<FetchedPage> {
	return withRenderedPage(url, async (pageHandle) => {
		const title = await pageHandle.title();

		let content: string;
		let extracted: boolean;
		try {
			const article = await extractMainContent(pageHandle);
			if (article && article.content.trim()) {
				content = article.content;
				extracted = true;
				// Readability is tuned for articles: on a homepage (a list of headlines)
				// it keeps one fragment. When the article is a small part of the page's
				// readable text, the page is the better answer.
				const whole = await pageHandle.content();
				// A very large page is not text-scanned twice for this: the article stands.
				if (
					whole.length <= WHOLE_PAGE_COMPARE_MAX &&
					readablePageText(article.content).length < readablePageText(whole).length * 0.3
				) {
					content = whole;
					extracted = false;
				}
			} else {
				content = await pageHandle.content();
				extracted = false;
			}
		} catch (err) {
			// A page whose CSP refuses the injected script, for instance. Falling
			// back to the raw page keeps the fetch itself from failing over an
			// extraction that was always a bonus on top of it.
			logger.warn({ err, url }, "playwright_extraction_failed");
			content = await pageHandle.content();
			extracted = false;
		}

		// Feed links live in the head, which an extracted article has dropped.
		const whole = extracted ? await pageHandle.content().catch(() => "") : content;
		const feeds = discoverFeeds(whole, pageHandle.url());
		const links = extractMainLinks(whole, pageHandle.url());
		return {
			url: pageHandle.url(),
			title: title.trim() || null,
			...(feeds.length > 0 ? { feeds } : {}),
			links,
			pictures: extractMainPictures(whole, pageHandle.url()),
			// Truncated after extraction, not before: truncating the raw page
			// first can cut the content off before the article even begins, and
			// extraction is what makes the truncation land somewhere useful.
			content: content.length > MAX_CHARS ? safeSlice(content, 0, MAX_CHARS) : content,
			contentType: "text/html",
			backend: "playwright",
			extracted,
		};
	});
}

export interface PlaywrightAccessibilitySnapshot {
	url: string;
	title: string | null;
	snapshot: string;
}

/**
 * `page.accessibility` (the old `AccessibilitySnapshot` API) is gone from
 * this Playwright version's types entirely — checked in
 * `node_modules/playwright-core/types/types.d.ts` for 1.65.0 rather than
 * assumed from memory. `page.ariaSnapshot()` is its replacement, and
 * `mode: "ai"` is Playwright's own purpose-built shape for handing a page's
 * structure to a model: element roles, names and a stable `[ref=eN]` per
 * node, without the prose extraction `renderWithPlaywright` does.
 */
export async function accessibilitySnapshotWithPlaywright(
	url: string
): Promise<PlaywrightAccessibilitySnapshot> {
	return withRenderedPage(url, async (pageHandle) => {
		const title = await pageHandle.title();
		const snapshot = await pageHandle.ariaSnapshot({ mode: "ai" });
		return { url: pageHandle.url(), title: title.trim() || null, snapshot };
	});
}
