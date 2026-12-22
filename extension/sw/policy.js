/**
 * What this extension lets Cerea's Playwright do (ADR 0149 decision 12, PROTOCOL.md §10.9).
 * A compromised server is held to the tab group and to these lists.
 */

/** Browser-level commands (no sessionId) that the extension answers itself. */
export const BROWSER_METHODS = new Set([
	"Browser.getVersion",
	"Browser.setDownloadBehavior",
	"Target.setAutoAttach",
	"Target.getTargetInfo",
	"Target.createTarget",
	"Target.closeTarget",
]);

/**
 * Per-tab (and per-frame) debugger methods: what the pinned Playwright MCP (0.0.87) sends for
 * the tools Cerea offers. The end-to-end test runs those tools and fails on any refusal.
 */
export const TAB_METHODS = new Set([
	"DOM.describeNode",
	"DOM.getBoxModel",
	"DOM.getFrameOwner",
	"DOM.getContentQuads",
	"DOM.resolveNode",
	"DOM.scrollIntoViewIfNeeded",
	"Emulation.setDeviceMetricsOverride",
	"Emulation.setEmulatedMedia",
	"Emulation.setFocusEmulationEnabled",
	"Inspector.enable",
	"Input.dispatchDragEvent",
	"Input.dispatchKeyEvent",
	"Input.dispatchMouseEvent",
	"Input.insertText",
	"Input.setInterceptDrags",
	"Log.enable",
	"Network.enable",
	"Page.addScriptToEvaluateOnNewDocument",
	"Page.bringToFront",
	"Page.captureScreenshot",
	"Page.createIsolatedWorld",
	"Page.enable",
	"Page.getFrameTree",
	"Page.getLayoutMetrics",
	"Page.getNavigationHistory",
	"Page.handleJavaScriptDialog",
	"Page.navigate",
	"Page.navigateToHistoryEntry",
	"Page.setInterceptFileChooserDialog",
	"Page.setLifecycleEventsEnabled",
	"Runtime.callFunctionOn",
	"Runtime.enable",
	"Runtime.evaluate",
	"Runtime.getProperties",
	"Runtime.releaseObject",
	"Runtime.runIfWaitingForDebugger",
	"Target.setAutoAttach",
]);

/** Commands whose `url` parameter is a navigation. */
export const NAVIGATION_METHODS = new Set(["Page.navigate"]);

/**
 * Events never passed on. Refusing the file chooser keeps the page from being stuck in a
 * chooser Cerea cannot serve (uploads are not offered, ADR 0149 decision 6).
 */
export const DROPPED_EVENTS = new Set(["Page.fileChooserOpened"]);

/**
 * @typedef {object} Forbidden
 * @property {Set<string>} origins Cerea's own and the identity provider's origins
 */

/**
 * A page a tab may be on: http, https or a blank page, and never Cerea or the identity provider
 * (a page action there could click Cerea's own approval cards).
 *
 * @param {string | undefined} url
 * @param {Forbidden} forbidden
 */
export function tabUrlAllowed(url, forbidden) {
	if (!url) return false;
	if (/^about:blank(#.*)?$/.test(url)) return true;
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	return !forbidden.origins.has(parsed.origin);
}

/**
 * A page of the browser itself, the new tab page above all. A tab that starts there was opened by
 * the user, not by a page, even though the browser names the tab they were on as its opener.
 *
 * @param {string | undefined} url
 */
export function browserPage(url) {
	return /^(chrome|chrome-search|edge|brave|opera|vivaldi):/i.test(url ?? "");
}

/**
 * A frame or worker under a tab: pages may build those from blob: and data: URLs, but never from
 * a forbidden origin or the browser's own pages.
 *
 * @param {string | undefined} url
 * @param {Forbidden} forbidden
 */
export function childUrlAllowed(url, forbidden) {
	if (!url || url.startsWith("about:") || url.startsWith("data:")) return true;
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol === "blob:") return !forbidden.origins.has(parsed.origin);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	return !forbidden.origins.has(parsed.origin);
}

/** @param {string | undefined} origin */
export function originForbidden(origin, /** @type {Forbidden} */ forbidden) {
	return !!origin && forbidden.origins.has(origin);
}

const COOKIE_HEADER = /^(set-)?cookie$/i;
const COOKIE_LISTS = new Set(["associatedCookies", "blockedCookies", "exemptedCookies", "cookies"]);

/**
 * Network events carry the request's cookies, HttpOnly ones included. They never leave the browser:
 * cookie headers are removed and cookie lists emptied.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function scrubCookies(value) {
	if (Array.isArray(value)) return value.map(scrubCookies);
	if (!value || typeof value !== "object") return value;
	/** @type {Record<string, unknown>} */
	const out = {};
	for (const [key, v] of Object.entries(value)) {
		if (COOKIE_HEADER.test(key) || key === "headersText" || key === "requestHeadersText") continue;
		out[key] = COOKIE_LISTS.has(key) && Array.isArray(v) ? [] : scrubCookies(v);
	}
	return out;
}
