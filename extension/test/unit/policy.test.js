import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BROWSER_METHODS,
	TAB_METHODS,
	childUrlAllowed,
	scrubSecrets,
	scrubHistory,
	tabParams,
	tabUrlAllowed,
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

test("dragged data is rebuilt, and files of the computer are refused", () => {
	const drag = (data) => tabParams("Input.dispatchDragEvent", { type: "drop", x: 1, y: 2, data });
	for (const files of [["/etc/passwd"], "/etc/passwd", {}]) {
		assert.throws(() => drag({ items: [], dragOperationsMask: 1, files }), /Cerea refused/);
	}
	const item = { mimeType: "text/plain", data: "d", title: "t", baseURL: "b", filePath: "/x" };
	assert.deepEqual(drag({ items: [item], dragOperationsMask: -1, files: [], extra: 1 }).data, {
		items: [{ mimeType: "text/plain", data: "d", title: "t", baseURL: "b" }],
		dragOperationsMask: -1,
	});
});

test("only Playwright's empty utility script may be planted in new pages", () => {
	const method = "Page.addScriptToEvaluateOnNewDocument";
	const worldName = "__playwright_utility_world_page@0123456789abcdef";
	assert.deepEqual(tabParams(method, { source: "", worldName, runImmediately: true }), {
		source: "",
		worldName,
	});
	for (const params of [
		{ source: "alert(1)", worldName },
		{ source: " ", worldName },
		{ source: "" },
		{ source: "", worldName: "mine" },
		{ worldName },
	]) {
		assert.throws(() => tabParams(method, params), /Cerea refused/, JSON.stringify(params));
	}
});

test("parameters that reach past the tab's page are dropped", () => {
	for (const [method, params, kept] of [
		["Runtime.evaluate", { expression: "1", includeCommandLineAPI: true }, { expression: "1" }],
		["Runtime.evaluate", { allowUnsafeEvalBlockedByCSP: true, objectGroup: "g" }, {}],
		["Page.navigate", { url: "u", referrer: "https://bank.example/" }, { url: "u" }],
		["Page.captureScreenshot", { format: "png", fromSurface: false }, { format: "png" }],
		["Page.createIsolatedWorld", { frameId: "f", grantUniveralAccess: true }, { frameId: "f" }],
		["Page.setInterceptFileChooserDialog", { enabled: false }, { enabled: true }],
		["Network.enable", { maxPostDataSize: 1e9 }, {}],
		[
			"Target.setAutoAttach",
			{ autoAttach: true, flatten: false, filter: [{ type: "browser" }] },
			{ autoAttach: true, flatten: true },
		],
		["DOM.describeNode", { objectId: "o", backendNodeId: 1, pierce: true }, { objectId: "o" }],
	]) {
		assert.deepEqual(tabParams(method, params), kept, method);
	}
});

test("keys and buttons that paste are refused, typing is not", () => {
	const key = (params) => tabParams("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
	for (const params of [
		{ modifiers: 2, windowsVirtualKeyCode: 86 },
		{ modifiers: 4, code: "KeyV" },
		{ modifiers: 10, key: "V" },
		{ modifiers: 8, windowsVirtualKeyCode: 45 },
		{ type: "keyDown", modifiers: 8, key: "Insert" },
		{ commands: ["paste"] },
		{ type: "keyUp", commands: ["PasteAndMatchStyle"] },
		{ commands: "paste" },
	]) {
		assert.throws(() => key(params), /Cerea refused/, JSON.stringify(params));
	}
	for (const params of [
		{ windowsVirtualKeyCode: 86, key: "v", text: "v" },
		{ modifiers: 3, key: "v", windowsVirtualKeyCode: 86 },
		{ modifiers: 2, windowsVirtualKeyCode: 65, commands: ["selectAll"] },
		{ windowsVirtualKeyCode: 45 },
	]) {
		assert.doesNotThrow(() => key(params), JSON.stringify(params));
	}
	const mouse = (button) => tabParams("Input.dispatchMouseEvent", { type: "mousePressed", button });
	assert.throws(() => mouse("middle"), /Cerea refused/);
	assert.equal(mouse("right").button, "right");
});

test("key codes and modifiers Chrome would cut down are refused", () => {
	const key = (params) => tabParams("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
	for (const params of [
		{ modifiers: 2, windowsVirtualKeyCode: 86 + 65536 },
		{ modifiers: 2 + 16, windowsVirtualKeyCode: 86 },
		{ modifiers: 65536 + 2 },
		{ modifiers: "2" },
		{ modifiers: -1 },
		{ windowsVirtualKeyCode: -65450 },
		{ windowsVirtualKeyCode: 86.5 },
		{ windowsVirtualKeyCode: "86" },
		{ windowsVirtualKeyCode: 256 },
	]) {
		assert.throws(() => key(params), /Cerea refused/, JSON.stringify(params));
	}
	assert.doesNotThrow(() => key({ modifiers: 15, windowsVirtualKeyCode: 255 }));
	assert.doesNotThrow(() => key({ modifiers: 0, windowsVirtualKeyCode: 0 }));
	for (const method of ["Input.dispatchMouseEvent", "Input.dispatchDragEvent"]) {
		assert.throws(() => tabParams(method, { modifiers: 65536, data: {} }), /Cerea refused/);
	}
	assert.equal(
		key({ nativeVirtualKeyCode: 86 + 65536 }).nativeVirtualKeyCode,
		undefined,
		"not passed on"
	);
});

test("a tab's history does not name Cerea's or the identity provider's pages", () => {
	const history = scrubHistory(
		{
			currentIndex: 1,
			entries: [
				{ id: 1, url: "https://id.example.org/cb?code=S3CRET", userTypedURL: "x", title: "S3CRET" },
				{ id: 2, url: "https://example.com/", title: "ok" },
			],
		},
		forbidden
	);
	assert.doesNotMatch(JSON.stringify(history), /S3CRET|id\.example/);
	assert.deepEqual(
		history.entries.map((e) => [e.id, e.url]),
		[
			[1, ""],
			[2, "https://example.com/"],
		]
	);
});

test("cookies and authorization headers are cut out of network events", () => {
	const scrubbed = scrubSecrets({
		request: { headers: { Cookie: "a=1", Accept: "*" } },
		associatedCookies: [{ cookie: { value: "v" } }],
		blockedCookies: [1],
		headers: { "set-cookie": "s=2", "Set-Cookie": "t=3", server: "x" },
		headersText: "Cookie: a=1",
		nested: [{ requestHeaders: { cookie: "c=4", Authorization: "Bearer b5" } }],
		response: { headers: { "proxy-authorization": "Basic p6" } },
	});
	const text = JSON.stringify(scrubbed);
	assert.doesNotMatch(text, /a=1|s=2|t=3|c=4|b5|p6|"v"/);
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

test("an [::1] address is refused with what to type instead", () => {
	for (const input of ["[::1]:5173", "http://[::1]:5173/chat", "https://[::1]"]) {
		assert.deepEqual(parseCereaAddress(input), {
			ok: false,
			error: "Use localhost or 127.0.0.1 instead of [::1].",
		});
	}
});

test("the link address, host permission pattern and TLS rule", () => {
	assert.equal(linkUrl("https://c.org/chat"), "wss://c.org/chat/api/v2/code/browser");
	assert.equal(linkUrl("http://localhost:1"), "ws://localhost:1/api/v2/code/browser");
	assert.equal(originPattern("https://c.org:8443/chat"), "https://c.org/*");
	assert.ok(isSecureUrl(new URL("http://[::1]:1")));
	assert.ok(!isSecureUrl(new URL("http://128.0.0.1")));
});
