import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { App, STOPPED_DETAIL } from "../../sw/app.js";
import { fakeChrome } from "./fake-chrome.js";

const BASE = "https://cerea.example.org";
const settle = () => new Promise((r) => setImmediate(r));

const event = () => {
	const listeners = [];
	return {
		addListener: (fn) => listeners.push(fn),
		fire: (...args) => listeners.forEach((fn) => fn(...args)),
	};
};

/** The fake browser with what `App.listen` also needs. */
function browser() {
	const api = fakeChrome();
	const events = (target, ...names) => names.forEach((name) => (target[name] = event()));
	api.runtime = {
		id: "ext",
		getURL: (path) => `chrome-extension://ext/${path}`,
		getManifest: () => ({ version: "0.0.0" }),
		getPlatformInfo: async () => ({ os: "linux", arch: "x86-64" }),
	};
	events(api.runtime, "onConnect", "onInstalled", "onStartup");
	api.alarms = { create: async () => {} };
	events(api.alarms, "onAlarm");
	events(api.storage, "onChanged");
	events(api.debugger, "onEvent", "onDetach");
	api.debugger.getTargets = async () => [];
	events(api.tabs, "onRemoved", "onReplaced", "onCreated", "onUpdated", "onAttached");
	events(api.tabGroups, "onRemoved", "onCreated", "onMoved");
	api.webNavigation = {};
	events(api.webNavigation, "onCreatedNavigationTarget");
	api.declarativeNetRequest = { updateSessionRules: async () => {} };
	return api;
}

/** Every app a test made: its timers would keep the test run alive. */
const apps = [];
afterEach(() => {
	for (const app of apps.splice(0)) {
		app.link?.stop();
		clearTimeout(app.refreshTimer);
	}
});

/** A signed-in extension, linked to a Cerea that the test plays. */
async function start(api = browser(), { credential = {}, welcome = true } = {}) {
	await api.storage.local.set({
		cerea: { base: BASE, origin: BASE, issuer: "https://id.example.org", clientId: "c" },
		auth: {
			accessToken: "a",
			refreshToken: "r",
			issuedAt: Date.now(),
			expiresAt: Date.now() + 3_600_000,
			machineId: "m",
			...credential,
		},
	});
	const sockets = [];
	class Socket {
		constructor() {
			this.readyState = 1;
			this.sent = [];
			sockets.push(this);
		}
		send(text) {
			this.sent.push(JSON.parse(text));
		}
		close() {}
		receive(frame) {
			this.onmessage({ data: JSON.stringify(frame) });
		}
	}
	const app = new App(api, { WebSocket: Socket });
	apps.push(app);
	await app.listen();
	await settle();
	/** Cerea's side of the handshake on the latest socket. */
	const greet = async (welcomed = true) => {
		const latest = sockets.at(-1);
		latest.onopen();
		latest.receive({ type: "connected" });
		if (welcomed) latest.receive({ type: "welcome", features: { browserPipe: 1 } });
		await settle();
	};
	const [socket] = sockets;
	await greet(welcome);
	let state;
	const port = {
		name: "panel",
		sender: { id: "ext", url: api.runtime.getURL("panel.html") },
		onDisconnect: event(),
		onMessage: event(),
		postMessage: (message) => (state = message.state),
		disconnect() {},
	};
	api.runtime.onConnect.fire(port);
	const open = async (sessionId) => {
		socket.receive({ type: "browser", sessionId, open: { protocolVersion: 3 } });
		for (let i = 0; i < 20; i++) await settle();
		return socket.sent.filter((f) => f.sessionId === sessionId);
	};
	const view = async () => {
		app.broadcast();
		for (let i = 0; i < 5; i++) await settle();
		return state;
	};
	const cancel = (tabId) => api.debugger.onDetach.fire({ tabId }, "canceled_by_user");
	return { app, api, socket, sockets, greet, port, open, view, cancel };
}

const refused = (sessionId) => [
	{ type: "browser", sessionId, closed: { reason: "error", detail: STOPPED_DETAIL } },
];

test("Cancel on the debugging bar sticks until Resume", async () => {
	const { api, socket, port, open, view, cancel } = await start();
	assert.equal((await open("s1"))[0].ready, true);
	cancel(1);
	// Once per attached tab: the session is ended once.
	cancel(2);
	// Before anything was written: the refusal does not wait for storage.
	socket.receive({ type: "browser", sessionId: "s2", open: { protocolVersion: 3 } });
	assert.deepEqual(
		socket.sent.filter((f) => f.sessionId === "s2"),
		refused("s2")
	);
	assert.equal(socket.sent.filter((f) => f.sessionId === "s1" && f.closed).length, 1);
	assert.equal((await view()).stopped, true);
	assert.deepEqual(await api.storage.session.get("stopped"), { stopped: true });
	assert.equal(api.attached.size, 0);

	port.onMessage.fire({ type: "resume" });
	for (let i = 0; i < 5; i++) await settle();
	assert.equal((await view()).stopped, false);
	assert.deepEqual(await api.storage.session.get("stopped"), {});
	assert.equal((await open("s3"))[0].ready, true);
});

test("a restarted service worker is still stopped, and signing out keeps it so", async () => {
	const first = await start();
	// No session: the worker was restarted, or nothing was open.
	first.cancel(1);
	await settle();
	const second = await start(Object.assign(browser(), { storage: first.api.storage }));
	assert.deepEqual(await second.open("s1"), refused("s1"));
	await second.app.signOut();
	assert.equal(second.app.stopped, true, "only Resume or a new sign-in clears it");
});

test("a browser removed while signed out connects with a new id; a later removal signs out", async () => {
	const api = browser();
	await api.storage.local.set({ machines: { key: "m" } });
	const { app, sockets, greet } = await start(api, {
		credential: { machineKey: "key", reusedMachine: true },
		welcome: false,
	});
	const refuse = async () => {
		sockets.at(-1).onclose({ code: 4403, reason: "revoked" });
		for (let i = 0; i < 20; i++) await settle();
	};
	await refuse();
	assert.equal(sockets.length, 2);
	await greet();
	const { machineId } = await app.auth.credential();
	assert.notEqual(machineId, "m");
	assert.equal(sockets[1].sent[0].machineId, machineId);

	await refuse();
	assert.equal(await app.auth.credential(), null);
	assert.deepEqual((await api.storage.local.get("machines")).machines, {});
	assert.equal(sockets.length, 2);
});

test("a tab a group page opened joins; one the user opened from the address bar does not", async () => {
	const { api, open } = await start();
	await open("s1");
	const [member] = await api.tabs.query({
		groupId: (await api.storage.session.get("group")).group,
	});
	const wait = async () => {
		for (let i = 0; i < 20; i++) await settle();
	};
	// Alt+Enter: a new tab whose opener is the group tab in front, and no page behind it.
	const typed = await api.tabs.create({ url: "https://bank.example/" });
	api.tabs.onCreated.fire({ ...typed, openerTabId: member.id });
	await wait();
	assert.equal((await api.tabs.get(typed.id)).groupId, -1);

	const opened = await api.tabs.create({ url: "https://a.example/" });
	api.webNavigation.onCreatedNavigationTarget.fire({ tabId: opened.id, sourceTabId: member.id });
	await wait();
	assert.equal((await api.tabs.get(opened.id)).groupId, member.groupId);

	const elsewhere = await api.tabs.create({ url: "https://b.example/" });
	api.webNavigation.onCreatedNavigationTarget.fire({ tabId: elsewhere.id, sourceTabId: typed.id });
	await wait();
	assert.equal((await api.tabs.get(elsewhere.id)).groupId, -1);
});
