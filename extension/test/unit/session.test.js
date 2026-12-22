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
	return { api, group, tab, sent, session, tabSession, call };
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
	const { api, tab, call } = await setup();
	api.debugger.reply = async () => {
		await api.tabs.ungroup(tab.id);
		return { result: { value: "secret" } };
	};
	const reply = await call("Runtime.evaluate", { expression: "x" });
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
