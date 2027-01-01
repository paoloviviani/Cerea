import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { App, STOPPED_DETAIL } from "../../sw/app.js";
import { event, fakeChrome } from "./fake-chrome.js";

const BASE = "https://cerea.example.org";
const settle = () => new Promise((r) => setImmediate(r));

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
async function start(api = browser(), { credential = {}, welcome = true, fetch } = {}) {
	await api.storage.local.set({
		cerea: { base: BASE, origin: BASE, issuer: "https://id.example.org", clientId: "c" },
		auth: {
			tokenEndpoint: "https://id.example.org/token",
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
	const app = new App(api, { WebSocket: Socket, fetch });
	apps.push(app);
	await app.listen();
	await settle();
	/** Cerea's side of the handshake on the latest socket. */
	const greet = async (welcomed = true) => {
		const latest = sockets.at(-1);
		if (!latest) return;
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

/** A site that answers `pages` (path to JSON, or a status), and 404 elsewhere. */
async function setUp(typed, pages) {
	const api = browser();
	api.permissions = { contains: async () => true };
	const asked = [];
	const app = new App(api, {
		fetch: async (url, init) => {
			assert.equal(init.redirect, "manual");
			asked.push(url.replace("https://site.example.org", ""));
			const page = pages[new URL(url).pathname] ?? 404;
			if (page === "down") throw new TypeError("Failed to fetch");
			const status = typeof page === "number" ? page : 200;
			return { status, ok: status === 200, json: async () => page };
		},
	});
	apps.push(app);
	await app.setAddress(typed);
	return { app, asked, base: app.config?.base };
}
const CONFIG = "/api/v2/browser-extension/config";
const ANSWER = { available: true, issuer: "https://id.example.org", clientId: "c", flow: "device" };

test("a Cerea under /chat is found from the site's address alone", async () => {
	// 404: another service at the root. 0: a redirect to /chat/. {}: a site that answers everything.
	for (const root of [404, 0, 502, {}, "down"]) {
		const { app, base } = await setUp("site.example.org", {
			[CONFIG]: root,
			[`/chat${CONFIG}`]: ANSWER,
		});
		assert.equal(base, "https://site.example.org/chat", JSON.stringify(root));
		assert.equal(app.notice, null);
	}
});

test("a Cerea at the root is used as typed, and nothing else is asked", async () => {
	const { base, asked } = await setUp("site.example.org/", { [CONFIG]: ANSWER });
	assert.equal(base, "https://site.example.org");
	assert.deepEqual(asked, [CONFIG]);
});

test("the site's web app manifest says where another path is, on the same site only", async () => {
	const pages = { [`/assistant${CONFIG}`]: ANSWER };
	const at = (start_url) =>
		setUp("site.example.org", { ...pages, "/manifest.webmanifest": { start_url } });
	assert.equal((await at("/assistant/")).base, "https://site.example.org/assistant");
	assert.equal((await at("https://other.example.org/assistant/")).base, undefined);
});

test("a typed path is the only one tried", async () => {
	const { app, base, asked } = await setUp("site.example.org/other", {
		[`/chat${CONFIG}`]: ANSWER,
	});
	assert.equal(base, undefined);
	assert.deepEqual(asked, [`/other${CONFIG}`]);
	assert.match(app.notice, /does not offer the browser extension/);
});

test("without a Cerea the notice says whether the site answered", async () => {
	assert.match((await setUp("site.example.org", {})).app.notice, /does not offer/);
	const down = await setUp("site.example.org", { [`/chat${CONFIG}`]: 502 });
	assert.match(down.app.notice, /Could not reach Cerea/);
	const off = await setUp("site.example.org", { [`/chat${CONFIG}`]: { available: false } });
	assert.match(off.app.notice, /does not let you connect a browser/);
});

test("missing access is reported to the panel; when it is back the sign-in is renewed", async () => {
	const ID = "https://id.example.org/*";
	const CEREA = "https://cerea.example.org/*";
	const api = browser();
	api.permissions.take(ID);
	api.permissions.take(CEREA);
	const posted = [];
	const fetch = async (url, init) => {
		if (init?.method !== "POST") return new Response(JSON.stringify({ json: { id: "u" } }));
		posted.push(new URLSearchParams(init.body).get("refresh_token"));
		return new Response(
			JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 1000 })
		);
	};
	const expired = { issuedAt: Date.now() - 2000, expiresAt: Date.now() - 1000 };
	const { app, sockets, port, view } = await start(api, { credential: expired, fetch });
	const wait = async () => {
		for (let i = 0; i < 20; i++) await settle();
	};
	const missing = await view();
	assert.equal(missing.phase, "ready");
	assert.deepEqual(missing.needsAccess, [ID, CEREA]);
	assert.equal(missing.link.state, "waiting");
	assert.deepEqual(posted, []);
	assert.equal(sockets.length, 0);
	assert.equal((await app.auth.credential()).refreshToken, "r");

	api.permissions.give(ID);
	api.permissions.give(CEREA);
	await wait();
	assert.deepEqual(posted, ["r"]);
	// At once, not at the end of the retry's wait.
	assert.equal(sockets.length, 1);
	const back = await view();
	assert.deepEqual(back.needsAccess, []);
	assert.equal(back.cereaSession, true);
	assert.equal(back.link.detail, undefined);

	// Not through view(), which broadcasts by itself: the panel is told without being asked.
	const received = [];
	port.postMessage = (message) => received.push(message.state);
	api.permissions.take(CEREA);
	await wait();
	assert.deepEqual(received.at(-1)?.needsAccess, [CEREA]);
});

test("access given back keeps the reason a stopped link shows", async () => {
	const ID = "https://id.example.org/*";
	const { api, socket, view } = await start();
	socket.onclose({ code: 4409, reason: "" });
	const before = (await view()).link;
	assert.equal(before.state, "replaced");
	assert.ok(before.detail);
	api.permissions.take(ID);
	api.permissions.give(ID);
	for (let i = 0; i < 20; i++) await settle();
	assert.deepEqual((await view()).link, before);
});

test("the periodic wake-up during a sign-out does not bring the link back", async () => {
	const { app, api } = await start();
	const leaving = app.signOut();
	api.alarms.onAlarm.fire({ name: "cerea-wake" });
	await leaving;
	for (let i = 0; i < 20; i++) await settle();
	assert.equal(await app.auth.credential(), null);
	assert.equal(app.link.stopped, true);
	assert.equal(app.link.socket, null);
	assert.equal(app.linkState.state, "off");
});

test("a sign-out does not wait for the provider to revoke the token", async () => {
	const { app } = await start(browser(), {
		credential: { revocationEndpoint: "https://id.example.org/revoke" },
		fetch: () => new Promise(() => {}),
	});
	await app.signOut();
	assert.equal(await app.auth.credential(), null);
	assert.equal(app.linkState.state, "off");
});

test("the periodic wake-up during a sign-in leaves one link, the one signing out closes", async () => {
	const { app, api } = await start();
	const held = await api.storage.local.get("auth");
	await app.signOut();
	const before = app.link;
	app.auth.pending = async () => ({});
	app.auth.pollDeviceFlow = async () => {
		await api.storage.local.set(held);
		api.alarms.onAlarm.fire({ name: "cerea-wake" });
		await settle();
	};
	await app.listen();
	for (let i = 0; i < 20; i++) await settle();
	assert.notEqual(app.link, before);
	assert.equal(before.socket, null, "the earlier link is closed");
	assert.ok(app.link.socket);
});
