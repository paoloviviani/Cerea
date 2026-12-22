import assert from "node:assert/strict";
import { test } from "node:test";
import { TabGroup } from "../../sw/group.js";
import { Session } from "../../sw/session.js";
import { fakeChrome } from "./fake-chrome.js";

async function setup() {
	const api = fakeChrome();
	const group = new TabGroup(api);
	await group.ensure(1);
	const [tab] = await group.tabs();
	const sent = [];
	const session = new Session({
		api,
		group,
		forbidden: () => ({ origins: new Set(["https://cerea.org"]) }),
		send: (text) => sent.push(JSON.parse(text)),
	});
	await session.start();
	await session.handle(JSON.stringify({ id: 1, method: "Target.setAutoAttach" }));
	await session.outbox;
	const tabSession = sent[0].params.sessionId;
	const call = async (method, params, sessionId = tabSession) => {
		await session.handle(JSON.stringify({ id: 9, method, params, sessionId }));
		await session.outbox;
		return sent.findLast((m) => m.id === 9);
	};
	/** What Chrome reports for a page's main world; script runs only in one it reported. */
	const context = (id = 1, origin = "https://example.com") =>
		session.onEvent({ tabId: tab.id }, "Runtime.executionContextCreated", {
			context: { id, uniqueId: `u${id}`, origin, auxData: { isDefault: true } },
		});
	return { api, group, tab, sent, session, tabSession, call, context };
}

test("answers and events keep Chrome's order", async () => {
	const { api, tab, session, tabSession, sent } = await setup();
	let answer;
	api.debugger.reply = () => new Promise((resolve) => (answer = resolve));
	const done = session.handle(
		JSON.stringify({ id: 2, method: "Page.getFrameTree", sessionId: tabSession })
	);
	await new Promise((resolve) => setTimeout(resolve, 10));
	// Chrome answers, then reports: Playwright only listens once it has the answer.
	answer({ frameTree: {} });
	queueMicrotask(() => setImmediate(() => session.onEvent({ tabId: tab.id }, "Page.after", {})));
	await done;
	await new Promise((resolve) => setTimeout(resolve, 10));
	await session.outbox;
	assert.deepEqual(
		sent.slice(-2).map((m) => m.id ?? m.method),
		[2, "Page.after"]
	);
});

test("a command waiting for Chrome does not hold the next one", async () => {
	const { api, session, tabSession, sent } = await setup();
	api.debugger.reply = (_t, method) =>
		method === "Input.dispatchMouseEvent" ? new Promise(() => {}) : Promise.resolve({});
	void session.handle(
		JSON.stringify({ id: 2, method: "Input.dispatchMouseEvent", sessionId: tabSession })
	);
	await session.handle(JSON.stringify({ id: 3, method: "Page.enable", sessionId: tabSession }));
	await session.outbox;
	assert.equal(sent.at(-1).id, 3);
});

test("methods off the list, unknown sessions and browser-level commands are refused", async () => {
	const { call, api } = await setup();
	const before = api.debugger.sent.length;
	for (const method of ["Network.getAllCookies", "Page.printToPDF", "DOM.setFileInputFiles"]) {
		assert.match((await call(method, {})).error.message, /Cerea refused/);
	}
	assert.match((await call("Page.enable", {}, "pw-tab-99")).error.message, /No tab found/);
	assert.match((await call("Page.enable", {}, null)).error.message, /Cerea refused/);
	for (const url of ["file:///x", "chrome://settings", "https://cerea.org/chat"]) {
		assert.match((await call("Page.navigate", { url })).error.message, /Cerea refused/);
	}
	assert.equal(api.debugger.sent.length, before, "none of them reached Chrome");
	assert.ok((await call("Page.navigate", { url: "https://example.com" })).result);
});

test("a tab that left the group is let go: no command, event or answer passes", async () => {
	const { api, tab, session, call, sent } = await setup();
	await api.tabs.ungroup(tab.id);
	session.onEvent({ tabId: tab.id }, "Page.secret", {});
	await session.outbox;
	assert.ok(!sent.some((m) => m.method === "Page.secret"));
	const before = api.debugger.sent.length;
	assert.ok((await call("Runtime.evaluate", { expression: "1" })).error);
	assert.equal(api.debugger.sent.length, before);
	assert.ok(sent.some((m) => m.method === "Target.detachedFromTarget"));
	assert.ok(!api.attached.has(tab.id));
});

test("an answer is withheld when the tab left while Chrome was answering", async () => {
	const { api, tab, call, context } = await setup();
	context();
	api.debugger.reply = async () => {
		await api.tabs.ungroup(tab.id);
		return { result: { value: "secret" } };
	};
	const reply = await call("Runtime.evaluate", { expression: "x", contextId: 1 });
	assert.equal(reply.result, undefined);
	assert.match(reply.error.message, /left the Cerea tab group/);
});

test("tabs on Cerea are never attached, and one that goes there is let go", async () => {
	const { api, group, tab, session } = await setup();
	const cerea = await api.tabs.create({ url: "https://cerea.org/chat/" });
	await group.add(cerea.id);
	await session.claim(await api.tabs.get(cerea.id));
	assert.ok(!api.attached.has(cerea.id));
	await assert.rejects(session.attach(cerea.id), /Cerea refused/);

	api.state.tabs.get(tab.id).url = "https://cerea.org/";
	await session.update(await api.tabs.get(tab.id), { url: "https://cerea.org/" });
	assert.ok(!api.attached.has(tab.id));
});

test("a frame of a forbidden origin is cut off and never announced", async () => {
	const { api, tab, session, sent } = await setup();
	session.onEvent({ tabId: tab.id }, "Target.attachedToTarget", {
		sessionId: "child",
		targetInfo: { url: "https://cerea.org/frame" },
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	await session.outbox;
	assert.ok(!sent.some((m) => m.params?.sessionId === "child"));
	assert.deepEqual(
		api.debugger.sent.slice(-2).map(([, method]) => method),
		["Runtime.runIfWaitingForDebugger", "Target.detachFromTarget"]
	);
	session.onEvent({ tabId: tab.id, sessionId: "child" }, "Page.secret", {});
	await session.outbox;
	assert.ok(!sent.some((m) => m.method === "Page.secret"));
});

test("an in-process frame or context of a forbidden origin takes the whole tab out", async () => {
	const { api, tab, session } = await setup();
	session.onEvent({ tabId: tab.id }, "Runtime.executionContextCreated", {
		context: { origin: "https://cerea.org", auxData: { isDefault: true } },
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(!api.attached.has(tab.id));
});

test("script runs only in a context of the page Chrome reported, by its unique id", async () => {
	const { api, tab, session, call, context } = await setup();
	const refused = async (method, params) => {
		const before = api.debugger.sent.length;
		assert.match((await call(method, params)).error.message, /Cannot find context/, method);
		assert.equal(api.debugger.sent.length, before, `${method} reached Chrome`);
	};
	await refused("Runtime.evaluate", { expression: "1" });
	await refused("Runtime.evaluate", { expression: "1", contextId: 7 });
	await refused("Runtime.callFunctionOn", { functionDeclaration: "f", executionContextId: 7 });
	await refused("DOM.resolveNode", { backendNodeId: 1 });
	context(7);
	await call("Runtime.evaluate", { expression: "1", contextId: 7 });
	assert.deepEqual(api.debugger.sent.at(-1).slice(1), [
		"Runtime.evaluate",
		{ expression: "1", uniqueContextId: "u7" },
	]);
	session.onEvent({ tabId: tab.id }, "Runtime.executionContextsCleared", {});
	await refused("Runtime.evaluate", { expression: "1", contextId: 7 });
	context(8);
	session.onEvent({ tabId: tab.id }, "Runtime.executionContextDestroyed", {
		executionContextId: 8,
	});
	await refused("DOM.resolveNode", { backendNodeId: 1, executionContextId: 8 });
});

test("an answer that arrives after the tab was let go is withheld", async () => {
	const { api, tab, session, call } = await setup();
	api.debugger.reply = async (_target, method) => {
		if (method !== "Page.captureScreenshot") return {};
		// The page went to Cerea while Chrome was taking the picture.
		session.onEvent({ tabId: tab.id }, "Page.frameNavigated", {
			frame: { url: "https://cerea.org/" },
		});
		return { data: "PICTURE" };
	};
	const reply = await call("Page.captureScreenshot", {});
	assert.equal(reply.result, undefined);
	assert.match(reply.error.message, /may not be used/);
});

test("a tab that cannot be put in the group is closed again", async () => {
	const { api, group, session, sent } = await setup();
	group.add = async () => false;
	const before = (await api.tabs.query({})).length;
	await session.handle(JSON.stringify({ id: 4, method: "Target.createTarget", params: {} }));
	await session.outbox;
	assert.match(sent.at(-1).error.message, /could not put a new tab/);
	assert.equal((await api.tabs.query({})).length, before);
});

test("a dragged file's path is not passed on", async () => {
	const { tab, session, sent } = await setup();
	session.onEvent({ tabId: tab.id }, "Input.dragIntercepted", {
		data: { items: [], dragOperationsMask: 1, files: ["/home/someone/secret.txt"] },
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	await session.outbox;
	assert.doesNotMatch(JSON.stringify(sent), /secret\.txt/);
});

test("closing detaches everything and sends nothing more", async () => {
	const { api, tab, session, sent } = await setup();
	await session.close();
	const count = sent.length;
	session.onEvent({ tabId: tab.id }, "Page.x", {});
	await session.handle(JSON.stringify({ id: 5, method: "Browser.getVersion" }));
	await session.outbox;
	assert.equal(sent.length, count);
	assert.equal(api.attached.size, 0);
});
