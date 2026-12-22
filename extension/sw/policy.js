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
 *
 * Each names the parameters passed on to Chrome; any other is dropped, so that a parameter with
 * more reach than the tab (a new one included) does not arrive with a method. `tabParams()` adds
 * the rules on values.
 */
const TAB_PARAMS = new Map(
	Object.entries({
		"DOM.describeNode": "objectId",
		"DOM.getBoxModel": "objectId",
		"DOM.getFrameOwner": "frameId",
		"DOM.getContentQuads": "objectId",
		"DOM.resolveNode": "backendNodeId executionContextId",
		"DOM.scrollIntoViewIfNeeded": "objectId rect",
		"Emulation.setDeviceMetricsOverride":
			"mobile width height screenWidth screenHeight deviceScaleFactor screenOrientation",
		"Emulation.setEmulatedMedia": "media features",
		"Emulation.setFocusEmulationEnabled": "enabled",
		"Inspector.enable": "",
		"Input.dispatchDragEvent": "type x y data modifiers",
		"Input.dispatchKeyEvent":
			"type key code text unmodifiedText modifiers windowsVirtualKeyCode autoRepeat location isKeypad commands",
		"Input.dispatchMouseEvent":
			"type x y button buttons clickCount modifiers force deltaX deltaY pointerType",
		"Input.insertText": "text",
		"Input.setInterceptDrags": "enabled",
		"Log.enable": "",
		"Network.enable": "",
		"Page.addScriptToEvaluateOnNewDocument": "source worldName",
		"Page.bringToFront": "",
		// Not `fromSurface`: without the surface, a capture may take what is on the screen.
		"Page.captureScreenshot": "format quality clip captureBeyondViewport",
		// Not `grantUniveralAccess`: a world needs no more than its own page.
		"Page.createIsolatedWorld": "frameId worldName",
		"Page.enable": "",
		"Page.getFrameTree": "",
		"Page.getLayoutMetrics": "",
		"Page.getNavigationHistory": "",
		"Page.handleJavaScriptDialog": "accept promptText",
		// Not `referrer`: the server could claim to come from any site.
		"Page.navigate": "url frameId referrerPolicy",
		"Page.navigateToHistoryEntry": "entryId",
		"Page.setInterceptFileChooserDialog": "enabled",
		"Page.setLifecycleEventsEnabled": "enabled",
		"Runtime.callFunctionOn":
			"functionDeclaration objectId arguments returnByValue awaitPromise userGesture",
		"Runtime.enable": "",
		// Not `includeCommandLineAPI` or `allowUnsafeEvalBlockedByCSP`.
		"Runtime.evaluate": "expression contextId returnByValue awaitPromise userGesture",
		"Runtime.getProperties": "objectId ownProperties accessorPropertiesOnly generatePreview",
		"Runtime.releaseObject": "objectId",
		"Runtime.runIfWaitingForDebugger": "",
		// Not `filter`: only what hangs under this tab is attached.
		"Target.setAutoAttach": "autoAttach waitForDebuggerOnStart flatten",
	}).map(([method, names]) => [method, names.split(" ").filter(Boolean)])
);

export const TAB_METHODS = new Set(TAB_PARAMS.keys());

/** The only script Playwright plants: an empty one, which makes its own world in each new page. */
const UTILITY_WORLD = /^__playwright_utility_world_page@[0-9a-f]+$/;

/**
 * The parameters of a tab's command, as they may be passed to Chrome. Throws a refusal.
 *
 * @param {string} method
 * @param {any} params
 * @returns {Record<string, any>}
 */
export function tabParams(method, params) {
	const names = TAB_PARAMS.get(method);
	if (!names) throw refuse(method);
	/** @type {Record<string, any>} */
	const out = {};
	for (const name of names) if (params?.[name] !== undefined) out[name] = params[name];
	// Chrome keeps only the low bits of these (86 + 65536 is V): nothing outside them may reach it.
	if (method.startsWith("Input.dispatch")) integerIn(method, out, "modifiers", 15);
	switch (method) {
		case "Input.dispatchDragEvent":
			out.data = dragData(method, params?.data);
			break;
		case "Input.dispatchKeyEvent":
			integerIn(method, out, "windowsVirtualKeyCode", 255);
			if (pastes(out)) throw refuse(method, "it would paste the user's clipboard");
			break;
		case "Input.dispatchMouseEvent":
			// The middle button pastes the selected text on Linux.
			if (out.button === "middle") throw refuse(method, "the middle button can paste");
			break;
		case "Page.addScriptToEvaluateOnNewDocument":
			// A script of the server's would also run on the pages this extension never drives.
			if (out.source !== "" || !UTILITY_WORLD.test(out.worldName)) {
				throw refuse(method, "no script may be planted in new pages");
			}
			break;
		case "Page.setInterceptFileChooserDialog":
			out.enabled = true; // never a chooser on the user's screen
			break;
		case "Target.setAutoAttach":
			out.flatten = true;
			break;
	}
	return out;
}

/**
 * Refuses a parameter that is present and not a whole number from 0 to `max`.
 *
 * @param {string} method
 * @param {Record<string, any>} params
 * @param {string} name
 * @param {number} max
 */
function integerIn(method, params, name, max) {
	const value = params[name];
	if (value === undefined) return;
	if (!Number.isInteger(value) || value < 0 || value > max) {
		throw refuse(method, `${name} must be a whole number from 0 to ${max}`);
	}
}

/**
 * Dragged data rebuilt from its safe parts. `files` names files of the user's computer, which the
 * page under the pointer could then read.
 *
 * @param {string} method
 * @param {any} data
 */
function dragData(method, data) {
	if (data?.files !== undefined && !(Array.isArray(data.files) && data.files.length === 0)) {
		throw refuse(method, "files cannot be dragged into a page");
	}
	const items = Array.isArray(data?.items) ? data.items : [];
	return {
		items: items.map((/** @type {any} */ item) => {
			/** @type {Record<string, string>} */
			const out = {};
			for (const name of ["mimeType", "data", "title", "baseURL"]) {
				if (typeof item?.[name] === "string") out[name] = item[name];
			}
			return out;
		}),
		dragOperationsMask: Number(data?.dragOperationsMask) || 0,
	};
}

/**
 * Whether a key event would paste: Ctrl+V, Cmd+V, Shift+Insert, or a macOS editing command.
 * What the clipboard holds (a password, say) is not the page's, nor the server's.
 *
 * @param {Record<string, any>} event
 */
function pastes(event) {
	if (event.commands !== undefined) {
		if (!Array.isArray(event.commands)) return true;
		if (event.commands.some((c) => /paste/i.test(String(c)))) return true;
	}
	if (event.type !== "keyDown" && event.type !== "rawKeyDown") return false;
	const modifiers = Number(event.modifiers) || 0; // Alt 1, Ctrl 2, Meta 4, Shift 8
	const key = String(event.key ?? "").toLowerCase();
	const vk = Number(event.windowsVirtualKeyCode);
	// Ctrl+Alt is AltGr on many keyboards: it types a character.
	const chord = modifiers & 6 && !(modifiers & 1);
	if (chord && (vk === 86 || event.code === "KeyV" || key === "v")) return true;
	return !!(modifiers & 8) && (vk === 45 || event.code === "Insert" || key === "insert");
}

/** @param {string} method @param {string} [why] */
export function refuse(method, why = "not on the list of allowed commands") {
	return new Error(`Cerea refused ${method}: ${why}`);
}

/**
 * The history of a tab without the addresses that may not be opened: a tab the user shared may
 * have been on Cerea or the identity provider, with a sign-in code in the address.
 *
 * @param {any} history the result of Page.getNavigationHistory
 * @param {Forbidden} forbidden
 */
export function scrubHistory(history, forbidden) {
	if (!Array.isArray(history?.entries)) return history;
	return {
		...history,
		entries: history.entries.map((/** @type {any} */ entry) =>
			tabUrlAllowed(entry.url, forbidden)
				? entry
				: { ...entry, url: "", userTypedURL: "", title: "" }
		),
	};
}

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

const SECRET_HEADER = /^((set-)?cookie|(proxy-)?authorization)$/i;
const COOKIE_LISTS = new Set(["associatedCookies", "blockedCookies", "exemptedCookies", "cookies"]);

/**
 * Network events carry the request's credentials, HttpOnly cookies included. They never leave the
 * browser: cookie and authorization headers are removed and cookie lists emptied.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function scrubSecrets(value) {
	if (Array.isArray(value)) return value.map(scrubSecrets);
	if (!value || typeof value !== "object") return value;
	/** @type {Record<string, unknown>} */
	const out = {};
	for (const [key, v] of Object.entries(value)) {
		if (SECRET_HEADER.test(key) || key === "headersText" || key === "requestHeadersText") continue;
		out[key] = COOKIE_LISTS.has(key) && Array.isArray(v) ? [] : scrubSecrets(v);
	}
	return out;
}
