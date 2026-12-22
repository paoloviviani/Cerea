import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BROWSER_METHODS,
	TAB_METHODS,
	childUrlAllowed,
	scrubCookies,
	tabUrlAllowed,
	browserPage,
} from "../../sw/policy.js";
import { isSecureUrl, linkUrl, originPattern, parseCereaAddress } from "../../shared/url.js";

const forbidden = { origins: new Set(["https://cerea.example.org", "https://id.example.org"]) };

test("tabs may only be on web pages and blank pages, never Cerea or the identity provider", () => {
	for (const url of ["https://example.com/a", "http://intranet/", "about:blank", "about:blank#x"]) {
		assert.ok(tabUrlAllowed(url, forbidden), url);
	}
	for (const url of [
		"",
		undefined,
		"file:///etc/passwd",
		"chrome://settings",
		"edge://settings",
		"devtools://devtools",
		"chrome-extension://abc/x.html",
		"data:text/html,hi",
		"blob:https://example.com/1",
		"javascript:alert(1)",
		"view-source:https://example.com",
		"https://cerea.example.org/chat/",
		"https://cerea.example.org:443/x",
		"https://id.example.org/device",
		"not a url",
	]) {
		assert.ok(!tabUrlAllowed(url, forbidden), String(url));
	}
});

test("frames may use data and blob addresses, not forbidden origins or browser pages", () => {
	assert.ok(childUrlAllowed("data:text/html,x", forbidden));
	assert.ok(childUrlAllowed("blob:https://example.com/1", forbidden));
	assert.ok(childUrlAllowed("about:srcdoc", forbidden));
	assert.ok(childUrlAllowed("", forbidden));
	assert.ok(!childUrlAllowed("blob:https://cerea.example.org/1", forbidden));
	assert.ok(!childUrlAllowed("https://id.example.org/frame", forbidden));
	assert.ok(!childUrlAllowed("chrome-extension://abc/x", forbidden));
});

test("nothing browser-wide, cookie, storage, fetch, print or upload is allowed", () => {
	for (const method of TAB_METHODS) {
		assert.doesNotMatch(
			method,
			/^(Browser|Storage|DOMStorage|IndexedDB|CacheStorage|Fetch|Security|SystemInfo|Extensions)\.|Cookie|printToPDF|setFileInputFiles|^Target\.(?!setAutoAttach)|getResourceContent|loadNetworkResource/
		);
	}
	assert.equal(BROWSER_METHODS.size, 6);
});

test("cookies are cut out of network events", () => {
	const scrubbed = scrubCookies({
		request: { headers: { Cookie: "a=1", Accept: "*" } },
		associatedCookies: [{ cookie: { value: "v" } }],
		blockedCookies: [1],
		headers: { "set-cookie": "s=2", "Set-Cookie": "t=3", server: "x" },
		headersText: "Cookie: a=1",
		nested: [{ requestHeaders: { cookie: "c=4" } }],
	});
	const text = JSON.stringify(scrubbed);
	assert.doesNotMatch(text, /a=1|s=2|t=3|c=4|"v"/);
	assert.match(text, /Accept/);
	assert.match(text, /server/);
});

test("the Cerea address is accepted with or without a scheme and base path", () => {
	for (const [input, base] of [
		["cerea.example.org", "https://cerea.example.org"],
		["  https://cerea.example.org/  ", "https://cerea.example.org"],
		["cerea.example.org/chat/", "https://cerea.example.org/chat"],
		["https://cerea.example.org:8443/a/b?x=1#y", "https://cerea.example.org:8443/a/b"],
		["localhost:5173/chat", "http://localhost:5173/chat"],
		["127.0.0.1:3000", "http://127.0.0.1:3000"],
	]) {
		const parsed = parseCereaAddress(input);
		assert.ok(parsed.ok, input);
		assert.equal(parsed.base, base);
	}
	for (const input of ["", "http://cerea.example.org", "ftp://x", "https://u:p@x.org", "a b"]) {
		assert.ok(!parseCereaAddress(input).ok, input);
	}
});

test("the link address, host permission pattern and TLS rule", () => {
	assert.equal(linkUrl("https://c.org/chat"), "wss://c.org/chat/api/v2/code/browser");
	assert.equal(linkUrl("http://localhost:1"), "ws://localhost:1/api/v2/code/browser");
	assert.equal(originPattern("https://c.org:8443/chat"), "https://c.org/*");
	assert.ok(isSecureUrl(new URL("http://[::1]:1")));
	assert.ok(!isSecureUrl(new URL("http://128.0.0.1")));
});

test("the new tab page is the user's, what a page opens is not", () => {
	for (const url of ["chrome://newtab/", "chrome://new-tab-page/", "edge://newtab/"]) {
		assert.ok(browserPage(url), url);
	}
	for (const url of [undefined, "", "about:blank", "https://a.test/chrome://newtab/"]) {
		assert.ok(!browserPage(url), String(url));
	}
});
