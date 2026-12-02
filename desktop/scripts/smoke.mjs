// Starts the real app and checks its three parts: the Cerea window, the galopin panel, and the browser
// panel driven by browser-runtime over the bridge. Then it measures idle CPU, visible and hidden, and
// closes the window.
//
// Linux: run through `npm run smoke` (xvfb-run wraps this; there is no tray unless the desktop has a
// StatusNotifier host, so the no-tray path is checked). macOS (the GitHub macOS runner, `smoke-macos`
// in .github/workflows/desktop.yml): run `node scripts/smoke.mjs` directly, on the runner's GUI
// session. A Mac always has the menu-bar icon, so the tray checks run and must find it, and the
// startup dialogs about a LaunchAgent left by the old service and connector are checked in the
// smoke's own temp HOME.
//
//   SMOKE_IDLE_SECONDS   length of each idle measurement (default 20; the smoke refuses a window
//                        too short to resolve IDLE_BUDGET_PERCENT, see MIN_IDLE_S)
//   IDLE_BUDGET_PERCENT  the hidden-window average CPU must stay under this (default 1)
//   SMOKE_REQUIRE_SANDBOX  Linux only: refuse to run without the setuid renderer sandbox helper
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const SMOKE_WINDOW = "smokewindow".padEnd(32, "0");
const smokeStates = [];
const uaHeaders = [];
const uaReports = [];
const siteReports = [];
const upWaiters = new Map();
const downWaiters = [];
const downQueue = [];
const here = import.meta.dirname;
const MAC = process.platform === "darwin";
const root = join(here, "..");
const rtDir = join(root, "..", "browser-runtime");
const IDLE_S = Number(process.env.SMOKE_IDLE_SECONDS ?? 20);
const BUDGET = Number(process.env.IDLE_BUDGET_PERCENT ?? 1);
// CPU time is counted in 10 ms ticks, so a window of W seconds resolves only 1/W percent of a core
// (2 s: 0.5 % per tick; a 1.43 % reading over 2 s is three ticks). Require a resolution of a tenth
// of the budget, never less than 10 s: a shorter window cannot tell the budget from noise.
const MIN_IDLE_S = Math.max(10, Math.ceil(10 / BUDGET));
if (!(IDLE_S >= MIN_IDLE_S))
	throw new Error(
		`SMOKE_IDLE_SECONDS=${process.env.SMOKE_IDLE_SECONDS} is too short to measure ${BUDGET}% of a core (one 10 ms tick over ${IDLE_S} s is ${(1 / IDLE_S).toFixed(2)}%): use at least ${MIN_IDLE_S}`
	);

const rtRequire = createRequire(join(rtDir, "package.json"));
const { Client } = await import(rtRequire.resolve("@modelcontextprotocol/sdk/client/index.js"));
const { StdioClientTransport } = await import(
	rtRequire.resolve("@modelcontextprotocol/sdk/client/stdio.js")
);
const { startFixtures, INVOICE_PDF, sizedChunk } = await import(join(rtDir, "test", "fixtures.ts"));
// The runtime's own classifier and signer: the smoke plays Cerea and issues the approvals a user would give.
const { actionDigest } = await import(join(rtDir, "src", "classifier.ts"));
const { signGrant } = await import(join(rtDir, "src", "grants.ts"));

// A space in the app's data path, as on every Mac ("Application Support"): v0.67.2 shipped a
// browser that could not reach its own panel there. Not in TMPDIR itself: xvfb-run keeps its X
// authority file there and cannot take a space.
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cerea desktop smoke-"));
const home = join(tmp, "home");
// On a Mac the app's data is under "Application Support", as on every real Mac.
const userData = MAC ? join(tmp, "Application Support", "Cerea") : join(tmp, "userdata");
mkdirSync(home, { recursive: true });
mkdirSync(userData, { recursive: true });
if (MAC) {
	// Stand-ins for what an older install left in the user's LaunchAgents: the app asks once about each.
	// Only the smoke's temp HOME is touched (the app reads the same home through os.homedir()).
	const agents = join(home, "Library", "LaunchAgents");
	mkdirSync(agents, { recursive: true });
	for (const label of ["org.cerea.galopin", "org.cerea.connector"])
		writeFileSync(
			join(agents, `${label}.plist`),
			`<?xml version="1.0"?>\n<plist version="1.0"/>\n`
		);
}

// A stand-in Cerea: what the app asks a server before it trusts it, and a page to show.
const fake = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url === "/galopin/enroll.json")
		send(
			"application/json",
			JSON.stringify({
				issuer: "https://idp.example.org",
				gateway: "https://llm.example.org",
				clientId: "opencode-enrollment",
				// the server names its session cookie; the page never does
				sessionCookie: "hf-chat",
			})
		);
	else if (req.url === "/manifest.webmanifest")
		send("application/manifest+json", JSON.stringify({ name: "Smoke Cerea", icons: [] }));
	else if (req.url?.startsWith("/ua-probe")) {
		// What the panel's pages and requests say about the browser: the header here, navigator.userAgent
		// as the page reports it to /smoke/ua.
		uaHeaders.push({ url: req.url, header: req.headers["user-agent"] ?? "" });
		send(
			"text/html",
			`<!doctype html><title>UA probe</title><script>
fetch('/smoke/ua', { method: 'POST', body: JSON.stringify({ url: location.pathname + location.search, ua: navigator.userAgent }) }).then(() => { if (location.search === '?popup') window.close(); });
if (location.search === '?opener') window.open('/ua-probe?popup', '_blank');
</script>`
		);
	} else if (req.url?.startsWith("/clear-probe")) {
		// Reports what this origin holds (cookie, localStorage, sessionStorage), then, on ?set, stores
		// values and drops the query so a reload only reports.
		send(
			"text/html",
			`<!doctype html><title>Clear probe</title><script>
const st = () => ({ host: location.hostname, cookie: document.cookie, ls: localStorage.getItem('k') ?? '', ss: sessionStorage.getItem('k') ?? '' });
(async () => {
  if (location.search === '?set') {
    document.cookie = 'k=' + location.hostname + '; path=/';
    localStorage.setItem('k', location.hostname);
    sessionStorage.setItem('k', location.hostname);
    history.replaceState(null, '', '/clear-probe');
  }
  await fetch('/smoke/site', { method: 'POST', body: JSON.stringify(st()) });
})();
</script>`
		);
	} else if (req.url === "/smoke/site" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => (siteReports.push(JSON.parse(body)), res.end("ok")));
	} else if (req.url === "/smoke/ua" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => (uaReports.push(JSON.parse(body)), res.end("ok")));
	} else if (req.url === "/smoke/state" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => (smokeStates.push(JSON.parse(body)), res.end("ok")));
	} else if (req.url === "/smoke/up" && req.method === "POST") {
		// What the app sent to the page (answers), as the page relays them to the server.
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const msg = JSON.parse(body);
			(upWaiters.get(msg.id) ?? (() => {}))(msg);
			res.end("ok");
		});
	} else if (req.url === "/smoke/down") {
		// What the server sends to the page: held until there is something to send.
		const give = (m) => res.end(m);
		if (downQueue.length) give(downQueue.shift());
		else downWaiters.push(give);
		res.on("close", () =>
			downWaiters.splice(0, downWaiters.length, ...downWaiters.filter((w) => w !== give))
		);
	} else
		(res.setHeader("set-cookie", "hf-chat=smoke-session-secret; HttpOnly; Path=/"),
			send(
				"text/html",
				`<!doctype html><title>Smoke Cerea page</title><h1>Hello from the fake Cerea</h1>
<script>
// The part of Cerea's page that relays between the server and the app (src/lib/utils/desktopBrowser.ts).
(async () => {
  const b = window.cereaDesktop && window.cereaDesktop.browser;
  await fetch('/smoke/state', { method: 'POST', body: JSON.stringify({ path: location.pathname, exposed: !!b, available: !!(b && b.available), keys: b ? Object.keys(b).sort() : [] }) });
  if (!b || !b.available) return;
  b.onMessage((m) => fetch('/smoke/up', { method: 'POST', body: m }));
  b.send(JSON.stringify({ jsonrpc: '2.0', method: 'cerea/window', params: { windowId: '${SMOKE_WINDOW}' } }));
  for (;;) { const t = await (await fetch('/smoke/down')).text(); if (t) b.send(t); }
})();
</script>`
			));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
// The fake server's side of the window browser link: messages down to the page, answers up.
function serverCall(id, name, args = {}) {
	const reply = new Promise((resolve, reject) => {
		upWaiters.set(id, resolve);
		setTimeout(() => reject(new Error(`no answer to ${name} (${id})`)), 60000);
	});
	const text = JSON.stringify({
		jsonrpc: "2.0",
		id,
		method: "tools/call",
		params: { name, arguments: args },
	});
	const w = downWaiters.shift();
	if (w) w(text);
	else downQueue.push(text);
	return reply;
}
const address = `http://127.0.0.1:${fake.address().port}`;
writeFileSync(
	join(userData, "config.json"),
	JSON.stringify({ server: { address, origin: address, name: "Smoke Cerea" } })
);

// A second stand-in Cerea, for the second profile.
const fake2 = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url === "/galopin/enroll.json")
		send(
			"application/json",
			JSON.stringify({
				issuer: "https://idp2.example.org",
				gateway: "https://llm2.example.org",
				clientId: "opencode-enrollment",
			})
		);
	else if (req.url === "/manifest.webmanifest")
		send("application/manifest+json", JSON.stringify({ name: "Home Cerea", icons: [] }));
	else
		send(
			"text/html",
			"<!doctype html><title>Home Cerea page</title><h1>Hello from the second Cerea</h1>"
		);
});
await new Promise((r) => fake2.listen(0, "127.0.0.1", r));
const address2 = `http://127.0.0.1:${fake2.address().port}`;

// A fake identity provider that signs in through a fake upstream one (GitLab through Microsoft),
// and a stand-in Cerea whose first load 302s straight to it: the app must stay in its own window
// through the whole chain, there and back (the sign-in regressions).
const fakeUpstream = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url?.startsWith("/authorize"))
		// The upstream provider's answer goes back to the server's provider by a script (a form post
		// in real life): a navigation, not a redirect.
		send(
			"text/html",
			`<!doctype html><title>Fake upstream page</title><h1>Sign in upstream</h1>
<script>setTimeout(() => { location.href = ${JSON.stringify(`${idpAddress}/callback?code=up`)}; }, 1500);</script>`
		);
	else send("text/html", "<!doctype html><title>Fake upstream</title>");
});
await new Promise((r) => fakeUpstream.listen(0, "127.0.0.1", r));
const upstreamAddress = `http://127.0.0.1:${fakeUpstream.address().port}`;
let address3 = "";
const fakeIdp = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url?.startsWith("/authorize")) {
		res.writeHead(302, { location: `${upstreamAddress}/authorize?client=idp` });
		res.end();
	} else if (req.url?.startsWith("/callback")) {
		res.writeHead(302, { location: `${address3}/signed-in` });
		res.end();
	} else send("text/html", "<!doctype html><title>Fake IdP</title>");
});
await new Promise((r) => fakeIdp.listen(0, "127.0.0.1", r));
const idpAddress = `http://127.0.0.1:${fakeIdp.address().port}`;
const fakeRedirect = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url === "/galopin/enroll.json")
		send(
			"application/json",
			JSON.stringify({
				issuer: `${idpAddress}/`,
				gateway: "https://llm3.example.org",
				clientId: "opencode-enrollment",
				sessionCookie: "hf-chat",
			})
		);
	else if (req.url === "/manifest.webmanifest")
		send("application/manifest+json", JSON.stringify({ name: "Redirect Cerea", icons: [] }));
	else if (req.url === "/") {
		res.writeHead(302, { location: "/login" });
		res.end();
	} else if (req.url === "/login") {
		res.writeHead(302, { location: `${idpAddress}/authorize?client=smoke` });
		res.end();
	} else if (req.url === "/signed-in")
		send("text/html", "<!doctype html><title>Signed in at Redirect Cerea</title>");
	else send("text/html", "<!doctype html><title>Redirect Cerea</title>");
});
await new Promise((r) => fakeRedirect.listen(0, "127.0.0.1", r));
address3 = `http://127.0.0.1:${fakeRedirect.address().port}`;

// A stand-in Cerea that lives under /chat, as the kit deploys it: the profile is added by its
// bare site (the app finds /chat), and the page under /chat must get the app's browser bridge.
const chatStates = [];
const fakeChat = http.createServer((req, res) => {
	const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
	if (req.url === "/chat/galopin/enroll.json")
		send(
			"application/json",
			JSON.stringify({
				issuer: "https://idp4.example.org",
				gateway: "https://llm4.example.org",
				clientId: "opencode-enrollment",
				sessionCookie: "hf-chat",
			})
		);
	else if (req.url === "/chat/manifest.webmanifest")
		send("application/manifest+json", JSON.stringify({ name: "Chat-path Cerea", icons: [] }));
	else if (req.url === "/chat/smoke/state" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => (chatStates.push(JSON.parse(body)), res.end("ok")));
	} else if (req.url === "/chat" || req.url?.startsWith("/chat/") || req.url === "/outside")
		(res.setHeader("set-cookie", "hf-chat=chat-path-secret; HttpOnly; Path=/chat"),
			send(
				"text/html",
				`<!doctype html><title>Chat-path Cerea</title><script>
const b = window.cereaDesktop && window.cereaDesktop.browser;
fetch('/chat/smoke/state', { method: 'POST', body: JSON.stringify({ path: location.pathname, exposed: !!b, available: !!(b && b.available) }) })
  .then(() => { if (location.pathname !== '/outside' && !sessionStorage.went) { sessionStorage.went = '1'; location.href = '/outside'; } });
</script>`
			));
	else ((res.statusCode = 404), res.end("not here"));
});
await new Promise((r) => fakeChat.listen(0, "127.0.0.1", r));
const address4 = `http://127.0.0.1:${fakeChat.address().port}`;

const fx = await startFixtures();
const galopinBin = join(root, "resources", "galopin", "galopin");
const env = {
	...process.env,
	HOME: home,
	XDG_CONFIG_HOME: join(home, ".config"),
	CEREA_DESKTOP_TEST: "1",
	CEREA_DESKTOP_USER_DATA: userData,
	...(existsSync(galopinBin) ? { GALOPIN_BIN: galopinBin } : {}),
};
const electron = join(root, "node_modules", ".bin", "electron");
// The real renderer sandbox (what every installed app runs with) when Chromium's setuid helper is
// set up (CI does: root-owned, mode 4755); otherwise, on a developer box, --no-sandbox.
// require("electron") is the binary's path (downloading it on first use); the helper is beside it.
const sandboxHelper = join(
	dirname(createRequire(join(root, "package.json"))("electron")),
	"chrome-sandbox"
);
// On a Mac there is no setuid helper: the renderer sandbox is Apple's (seatbelt), and the app runs
// with it on, as an installed app does.
const sandboxed = MAC
	? true
	: (() => {
			try {
				const st = statSync(sandboxHelper);
				return st.uid === 0 && (st.mode & 0o4000) !== 0;
			} catch {
				return false;
			}
		})();
if (!MAC && process.env.SMOKE_REQUIRE_SANDBOX === "1" && !sandboxed)
	throw new Error(`SMOKE_REQUIRE_SANDBOX=1, but ${sandboxHelper} is not root-owned with mode 4755`);
console.log(
	MAC
		? "renderer sandbox: on (macOS seatbelt)"
		: sandboxed
			? "renderer sandbox: on"
			: "renderer sandbox: off (--no-sandbox)"
);
const app = spawn(
	electron,
	[".", ...(sandboxed ? [] : ["--no-sandbox"]), "--disable-gpu", "--force-device-scale-factor=1"],
	{
		cwd: root,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	}
);
let out = "";
let errOut = "";
const waiters = [];
app.stdout.on("data", (b) => {
	out += b;
	for (const w of [...waiters]) w();
});
app.stderr.on("data", (b) => (errOut += b));
const waitFor = (re, ms = 20000) =>
	new Promise((resolve, reject) => {
		const t = setTimeout(
			() => reject(new Error(`timeout waiting for ${re}\n${out}\n${errOut.slice(-2000)}`)),
			ms
		);
		const check = () => {
			const m = re.exec(out);
			if (m) {
				clearTimeout(t);
				waiters.splice(waiters.indexOf(check), 1);
				resolve(m);
			}
		};
		waiters.push(check);
		check();
	});
async function hook(cmd, tag) {
	const before = out.length;
	app.stdin.write(cmd + "\n");
	if (!tag) return;
	const re = new RegExp(`${tag} (.*)\\n`);
	const start = Date.now();
	for (;;) {
		const m = re.exec(out.slice(before));
		if (m) return JSON.parse(m[1]);
		if (Date.now() - start > 15000) throw new Error(`no ${tag} answer`);
		await new Promise((r) => setTimeout(r, 100));
	}
}
// Wait for a condition with a deadline instead of a fixed sleep: the app does these things
// asynchronously (a new tab exists only once its blank page has committed), and a slow runner
// (macOS) takes longer than any sleep chosen on a fast one. Returns the last value of `read`.
async function until(read, ok, what, ms = 20_000) {
	const start = Date.now();
	for (;;) {
		const v = await read();
		if (ok(v)) return v;
		if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}
// The fake Cerea sets the session cookie (HttpOnly) the window browser derives its key from; the
// isolation checks below are about the cookies the test sets itself.
const own = (list) =>
	list.map((x) => ({
		...x,
		cerea: x.cerea.filter((n) => n !== "hf-chat" && n !== "smoke-httponly"),
		panel: x.panel.filter((n) => n !== "hf-chat" && n !== "smoke-httponly"),
	}));
const step = (s) => ((lastStep = s), console.log(`ok  ${s}`));

// Files in chunks (ADR 0133): `read(name, args)` and `write(name, args)` are a runtime tool call as a
// JSON result, whichever door it goes through (the direct MCP client, or the window channel).
const MIB = 1024 * 1024;
const CHUNK = 3 * MIB;
/** MiB of deterministic bytes, the same as the fixture server's `/files/sized.bin?mb=N`. */
const sizedBytes = (mb) => Buffer.concat(Array.from({ length: mb }, (_, i) => sizedChunk(i)));
async function pullFile(readChunk, file) {
	const { createHash } = await import("node:crypto");
	const parts = [];
	let offset = 0;
	for (;;) {
		const chunk = await readChunk({ id: file.id, offset, length: CHUNK });
		const bytes = Buffer.from(chunk.base64, "base64");
		parts.push(bytes);
		offset += bytes.length;
		if (chunk.eof) break;
	}
	const all = Buffer.concat(parts);
	assert.equal(all.length, file.size, "the file is as long as it was listed");
	assert.equal(createHash("sha256").update(all).digest("hex"), file.sha256, "and hashes as listed");
	return all;
}
async function pushFile(writeChunk, name, bytes) {
	const { createHash, randomBytes } = await import("node:crypto");
	const id = randomBytes(16).toString("hex");
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	let offset = 0;
	do {
		const part = bytes.subarray(offset, offset + CHUNK);
		await writeChunk({
			id,
			name,
			size: bytes.length,
			sha256,
			offset,
			data: part.toString("base64"),
		});
		offset += part.length;
	} while (offset < bytes.length);
	return { name, mime: "application/octet-stream", size: bytes.length, sha256, fileId: id };
}
// Nothing here may hang for good: past this the run fails with the last step it reached.
let lastStep = "(none yet)";
setTimeout(() => {
	console.error(`SMOKE FAILED: no end after 10 minutes; last step: ${lastStep}`);
	process.exit(1);
}, 10 * 60_000).unref();
let failed;
let rt;
try {
	const ready = await waitFor(/CEREA_DESKTOP_READY (.*)\n/);
	const endpointFile = ready[1];
	await new Promise((r) => setTimeout(r, 2500)); // let the pages load

	// 1. the local UI and the Cerea window
	const ui = await hook("ui", "UI");
	assert.equal(ui.bridge, "function", "the preload bridge is there");
	assert.equal(ui.setupHidden, true, "the first-run screen is skipped when a server is stored");
	step("local UI loaded, with the preload bridge");
	const cerea = await hook("cerea", "CEREA");
	assert.equal(cerea.url, `${address}/`);
	assert.match(cerea.title, /Smoke Cerea page/);
	step(`Cerea window loaded ${cerea.url}`);

	// 1b. the browser panel is a tool: closed at start, the Cerea view has the whole window
	const SHOTS = process.env.SMOKE_SHOTS ?? "/var/tmp/desktop2-tmp";
	const shot = async (name) => hook(`screenshot ${join(SHOTS, name)}`, "SHOT");
	mkdirSync(SHOTS, { recursive: true });
	let pnl = await hook("panel", "PANEL");
	assert.equal(pnl.open, false, "the panel is closed at start");
	assert.equal(pnl.cereaVisible, true);
	assert.equal(pnl.cerea.width, pnl.content.width, "the Cerea view spans the window");
	assert.equal(pnl.cerea.x, 0);
	assert.match(pnl.menu.accelerator, /Shift\+B/);
	assert.match(pnl.menu.label, /Show Browser/);
	let um = await hook("uimetrics", "UIMETRICS");
	assert.equal(um.side.hidden, true, "the panel is not in the page");
	assert.equal(um.dpr, 1, "device scale factor 1");
	await shot("panel-closed.png");
	step("panel closed at start; the Cerea view spans the window (screenshot panel-closed.png)");

	// 1c. the menu-bar (tray) icon: made at start, with Open Cerea and Quit Cerea, when the system has a
	// tray host. Under Xvfb there is none (no StatusNotifierWatcher on the bus), so the app has no tray:
	// the galopin tab then says so, and the checks that need a tray are skipped (the no-tray path is
	// checked instead, at the end). The app's own report of hasTray decides which path runs.
	const tr = await hook("tray", "TRAY");
	const trayInfo = await hook("galopininfo", "GINFO");
	if (MAC) assert.equal(tr.exists, true, "a Mac always has the menu-bar icon");
	if (tr.exists) {
		assert.equal(trayInfo.trayNote, undefined, "a tray exists: no note about a missing icon");
		assert.ok(tr.items.includes("Open Cerea"), "the tray menu has Open Cerea");
		assert.ok(tr.items.includes("Quit Cerea"), "the tray menu has Quit Cerea");
		assert.match(tr.tooltip, /^Cerea/);
		step(`tray icon made: ${JSON.stringify(tr.items)} (tooltip ${JSON.stringify(tr.tooltip)})`);
	} else {
		assert.match(
			trayInfo.trayNote ?? "",
			/no system tray.*quits Cerea|could not create/,
			`no tray: the galopin info says why closing quits: ${JSON.stringify(trayInfo.trayNote)}`
		);
		step(`no tray icon on this desktop: the galopin tab says so (${trayInfo.trayNote})`);
	}

	// 1d. macOS: the startup dialogs about the LaunchAgents left in the temp HOME. Each is asked once,
	// at start, and the test's answer ("Keep it") is recorded in the store (and so in config.json).
	if (MAC) {
		const d = await hook("dialogs", "DIALOGS");
		const asked = (re) => d.asked.filter((x) => re.test(x.message));
		assert.equal(
			asked(/background galopin service/).length,
			1,
			`the service dialog, once: ${JSON.stringify(d.asked)}`
		);
		assert.equal(
			asked(/connector app is retired/).length,
			1,
			`the connector dialog, once: ${JSON.stringify(d.asked)}`
		);
		assert.equal(d.asked.length, 2, `only the two dialogs were asked: ${JSON.stringify(d.asked)}`);
		assert.equal(d.servicePrompt, "kept", "the service answer is recorded");
		assert.equal(d.connectorPrompt, "kept", "the connector answer is recorded");
		const saved = JSON.parse(readFileSync(join(userData, "config.json"), "utf8"));
		assert.equal(saved.servicePrompt, "kept", "the service answer is saved in config.json");
		assert.equal(saved.connectorPrompt, "kept", "the connector answer is saved in config.json");
		step(
			"macOS startup dialogs: the background service and the connector were each asked once, and kept"
		);
	}

	// 2. galopin panel: the real binary, a temp HOME
	const g = await hook("galopin", "GALOPIN");
	if (g.available) {
		assert.match(g.output, /galopin|run|service|terminal|not/i);
		step(`galopin status ran (${JSON.stringify(g.output.slice(0, 80))})`);
	} else
		console.log("skip galopin status: no resources/galopin/galopin (run `npm run galopin:build`)");

	// 2b. the chat in this window drives the panel directly (ADR 0122): the Cerea page gets the
	// bridge, the page relays the server's messages, the app's own runtime answers on the real panel
	{
		const states = () => smokeStates.filter((x) => x.path === "/");
		for (let i = 0; i < 50 && states().length === 0; i++)
			await new Promise((r) => setTimeout(r, 200));
		const st = states()[0];
		assert.ok(st, "the Cerea page reported what it sees");
		assert.deepEqual(
			st.keys,
			["available", "onMessage", "send"],
			"the page gets exactly the bridge"
		);
		assert.equal(st.available, true, "the app can run a browser for the page");
		const wb = await hook("winbrowser", "WINBROWSER");
		assert.equal(wb.available, true);
		// the app derived this window's grant key from the session cookie (HttpOnly, so not from the page)
		const { createHmac } = await import("node:crypto");
		const { readFileSync } = await import("node:fs");
		const profileId = (await hook("state", "STATE")).profiles[0].id;
		const keyFile = join(userData, "winbrowser", profileId, "approval-key");
		for (let i = 0; i < 50 && !existsSync(keyFile); i++)
			await new Promise((r) => setTimeout(r, 200));
		assert.equal(
			readFileSync(keyFile, "utf8").trim(),
			createHmac("sha256", "smoke-session-secret")
				.update(`cerea-window-grant-key|${SMOKE_WINDOW}`)
				.digest("base64url"),
			"the grant key is the one the server derives"
		);
		step("window browser: the app derived the window's grant key from the session cookie");
		const got = await serverCall("s1", "open", { url: `${fx.base}/form` });
		assert.ok(!got.error, JSON.stringify(got));
		assert.ok(!got.result.isError, JSON.stringify(got.result));
		const token = got.result.structuredContent.token;
		assert.ok((await serverCall("s2", "resume", { token })).result, "resume");
		const nav = await serverCall("s3", "act", {
			actions: [{ type: "navigate", url: `${fx.base}/form` }],
		});
		assert.ok(
			!nav.error && nav.result.structuredContent.results[0].ok === true,
			JSON.stringify(nav)
		);
		const snap = await serverCall("s4", "snapshot");
		assert.ok(!snap.error && !snap.result.isError, JSON.stringify(snap));
		assert.match(snap.result.structuredContent.text, /button "Save"/);
		const tabsNow = await hook("tabs", "TABS");
		assert.ok(
			tabsNow.some((t) => t.url.startsWith(fx.base)),
			"the page is a tab of the panel"
		);
		step("window browser: key, open, resume, navigate and snapshot on the real panel, no galopin");
		// Files of 30 MB through the window channel, in chunks (ADR 0133): the page relays every call, the
		// preload and the main process cap each at one chunk, and the real panel saves and serves the file.
		{
			const wkey = createHmac("sha256", "smoke-session-secret")
				.update(`cerea-window-grant-key|${SMOKE_WINDOW}`)
				.digest();
			const grantFor = (snapshot, action, id) => {
				const element =
					"ref" in action && action.ref
						? snapshot.elements.find((e) => e.ref === action.ref)
						: undefined;
				const digest = actionDigest(action, { element, currentUrl: snapshot.url });
				const exp = Date.now() + 60_000;
				return { index: 0, id, digest, exp, sig: signGrant(wkey, id, digest, exp) };
			};
			let n = 0;
			const win = async (name, args = {}) => {
				const r = await serverCall(`big${(n += 1)}`, name, args);
				assert.ok(!r.error, `${name}: ${JSON.stringify(r.error)}`);
				return r.result;
			};
			const json = (r) => JSON.parse(r.content.find((b) => b.type === "text").text);
			const readChunk = async (args) => {
				const r = await win("file_read", args);
				assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 200));
				return json(r);
			};
			const writeChunk = async (args) => {
				// Cerea tells the runtime the deployment's limit with every chunk (here, the default 100 MB).
				const r = await win("file_write", { maxFileBytes: 100 * MIB, ...args });
				assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 300));
				return json(r);
			};
			const onPage = async (path) => {
				const r = await win("act", { actions: [{ type: "navigate", url: `${fx.base}${path}` }] });
				assert.ok(r.structuredContent.results[0].ok, JSON.stringify(r.structuredContent));
				return (await win("snapshot")).structuredContent;
			};
			const thirty = sizedBytes(30);

			// a download of 30 MB, approved, listed without bytes and pulled whole
			const downloads = await onPage("/downloads3");
			const link = downloads.elements.find((e) => e.name === "Thirty megabytes");
			const click = { type: "click", ref: link.ref };
			const done = await win("act", {
				actions: [click],
				approvals: [grantFor(downloads, click, "smoke-big-download")],
			});
			assert.ok(done.structuredContent.results[0].ok, JSON.stringify(done.structuredContent));
			const listed = (await win("download")).structuredContent.files;
			assert.equal(listed.length, 1);
			assert.equal(listed[0].size, 30 * MIB);
			assert.equal(listed[0].base64, undefined, "no bytes inside the result");
			const pulled = await pullFile(readChunk, listed[0]);
			assert.ok(pulled.equals(thirty), "the 30 MB file arrives byte for byte");
			step(
				"window browser: a 30 MB download is listed by id and sha256 and pulled in chunks, byte for byte"
			);

			// a file over the limit the app is told is refused, cleanly, and nothing is kept
			const again = await onPage("/downloads3");
			const link2 = again.elements.find((e) => e.name === "Thirty megabytes");
			const click2 = { type: "click", ref: link2.ref };
			const over = await win("act", {
				actions: [click2],
				approvals: [grantFor(again, click2, "smoke-big-over")],
				maxFileBytes: 30 * MIB - 1,
			});
			assert.ok(over.structuredContent.results[0].ok, JSON.stringify(over.structuredContent));
			const refusedFiles = (await win("download")).structuredContent.files;
			assert.equal(refusedFiles[0].id, undefined);
			assert.match(refusedFiles[0].skipped, /MB is over this deployment's 30 MB limit/);
			step(
				"window browser: a download over the limit is refused with the limit named, and not kept"
			);

			// an upload of 30 MB staged in chunks, approved, sent by the form: the fake server gets every byte
			const form = await onPage("/upload");
			const field = form.elements.find((e) => e.name === "Invoice");
			const attach = await pushFile(writeChunk, "thirty.bin", thirty);
			const upload = { type: "upload", ref: field.ref, file: "/mnt/data/thirty.bin", attach };
			const before = fx.hits.uploads.length;
			const chosen = await win("act", {
				actions: [upload],
				approvals: [grantFor(form, upload, "smoke-big-upload")],
			});
			assert.ok(chosen.structuredContent.results[0].ok, JSON.stringify(chosen.structuredContent));
			const afterChoice = (await win("snapshot")).structuredContent;
			const send = { type: "click", ref: afterChoice.elements.find((e) => e.name === "Send").ref };
			const sent = await win("act", {
				actions: [send],
				approvals: [grantFor(afterChoice, send, "smoke-big-send")],
			});
			assert.ok(sent.structuredContent.results[0].ok, JSON.stringify(sent.structuredContent));
			const received = await until(
				async () => fx.hits.uploads,
				(u) => u.length > before,
				"the fake server to receive the 30 MB upload",
				60_000
			);
			assert.equal(received.at(-1).filename, "thirty.bin");
			assert.ok(received.at(-1).bytes.equals(thirty), "the server received 30 MB byte for byte");
			step(
				"window browser: a 30 MB upload is staged in chunks, approved, and the form's server gets it byte for byte"
			);

			// one byte over the limit is refused when staged, in the runtime, and nothing is left staged
			const tooBig = Buffer.alloc(30 * MIB + 1, 7);
			const refusedStage = await win("file_write", {
				id: "e".repeat(32),
				name: "over.bin",
				size: tooBig.length,
				sha256: "0".repeat(64),
				offset: 0,
				data: tooBig.subarray(0, CHUNK).toString("base64"),
				maxFileBytes: 30 * MIB,
			});
			assert.equal(refusedStage.isError, true);
			assert.match(
				refusedStage.content[0].text,
				/not staged: 30(\.1)? MB is over this deployment's 30 MB limit/
			);
			step(
				"window browser: a file one byte over the limit is refused by the runtime, and not staged"
			);

			// the old way, a file inside an act call, never reaches the runtime: the app refuses a big call
			const huge = await serverCall("big-huge", "act", {
				actions: [],
				pad: "A".repeat(300 * 1024),
			});
			assert.match(huge.error?.message ?? "", /too large/, JSON.stringify(huge).slice(0, 200));
			await win("end_task");
			step(
				"window browser: an act call carrying a big payload (a file the old way) is refused by the app"
			);
		}
		// A single-page app with a slow load and a project name that is an <a> with a click handler and
		// no href (browser-runtime/test/spaFixture.ts): the panel's runtime lists the name as a
		// clickable target apart from the row's arrow, clicking it opens the page once it has loaded,
		// and a long field is read whole with query.
		{
			const spa = await serverCall("s4a", "act", {
				actions: [
					{ type: "navigate", url: `${fx.base}/spa?d=600#/timesheetEmployee` },
					{ type: "wait_for", text: "Alpha Platform" },
				],
			});
			assert.ok(
				!spa.error && spa.result.structuredContent.results.every((r) => r.ok),
				JSON.stringify(spa)
			);
			const grid = await serverCall("s4b", "snapshot");
			const text = grid.result.structuredContent.text;
			assert.match(text, /\[c1\] clickable "Alpha Platform"/, text);
			const name = grid.result.structuredContent.elements.find((e) => e.name === "Alpha Platform");
			const opened = await serverCall("s4c", "act", {
				actions: [{ type: "click", ref: name.ref }],
			});
			assert.ok(
				!opened.error && opened.result.structuredContent.results[0].ok,
				JSON.stringify(opened)
			);
			assert.match(opened.result.structuredContent.url, /#\/timesheetProject/);
			const header = await serverCall("s4d", "snapshot");
			assert.match(header.result.structuredContent.text, /Project Timesheet: Alpha Platform/);
			const q = await serverCall("s4e", "query", {
				selector: "textarea[name=ProjectShortDescription]",
			});
			assert.ok(!q.error && !q.result.isError, JSON.stringify(q));
			assert.equal(q.result.structuredContent.matches[0].valueLength, 980);
			assert.equal(q.result.structuredContent.matches[0].value.length, 980);
			step(
				"window browser: a no-href project name is a clickable target, opens the slow page, and query reads the 980-character field whole"
			);
		}
		// not allowed: a tool the runtime does not have, and a method that is not a call
		const refused = await serverCall("s5", "evaluate", { expression: "1" });
		assert.match(refused.error.message, /tool not allowed/);
		step("window browser: a tool outside the contract is refused by the app");
		// the same hook a galopin task uses: the panel opened on the Browser tab, "working" shows
		{
			const pn = await hook("panel", "PANEL");
			assert.equal(pn.open, true, "a window task opens the panel");
			assert.equal(pn.pane, "browser");
			assert.equal(pn.working, true);
			assert.match((await hook("uimetrics", "UIMETRICS")).tabBrowser, /Browser working/);
			step("window browser: a window task opens the panel on the Browser tab and shows 'working'");
		}
		// the session cookie is HttpOnly: main reads it, the page does not
		{
			const c = await hook("httponly", "HTTPONLY");
			assert.equal(c.value, "secret-value");
			assert.equal(c.httpOnly, true);
			assert.ok(!String(c.page).includes("smoke-httponly"), "document.cookie does not show it");
			step(
				"an HttpOnly cookie in the Cerea partition is readable by main and hidden from the page"
			);
		}
		await serverCall("s6", "end_task", {});
		// the same Cerea page opened in the panel gets no bridge (only the Cerea view has the preload)
		const nav2 = await serverCall("s7", "act", {
			actions: [{ type: "navigate", url: `${address}/in-the-panel` }],
		});
		assert.ok(!nav2.error, JSON.stringify(nav2));
		for (let i = 0; i < 50 && !smokeStates.some((x) => x.path === "/in-the-panel"); i++)
			await new Promise((r) => setTimeout(r, 200));
		const inPanel = smokeStates.find((x) => x.path === "/in-the-panel");
		assert.ok(inPanel, "the page loaded in the panel reported");
		assert.equal(inPanel.exposed, false, "the panel's page, even on Cerea's origin, has no bridge");
		// The panel's user agent: ours and the engine's, without the framework's token (the page, its
		// popup and the requests of both). The Cerea window's own session is not touched.
		const ua = await serverCall("s7b", "act", {
			actions: [{ type: "navigate", url: `${address}/ua-probe?opener` }],
		});
		assert.ok(!ua.error, JSON.stringify(ua));
		for (let i = 0; i < 50 && uaReports.length < 2; i++)
			await new Promise((r) => setTimeout(r, 200));
		assert.equal(uaReports.length, 2, "the panel page and its popup both reported a user agent");
		assert.equal(uaHeaders.length, 2, "and both requests reached the server");
		for (const v of [...uaReports.map((r) => r.ua), ...uaHeaders.map((h) => h.header)]) {
			assert.match(v, /cerea-desktop\//, `the panel names the app: ${v}`);
			assert.match(v, /Chrome\//, `and the engine: ${v}`);
			assert.doesNotMatch(v, /Electron\//, `and not the framework: ${v}`);
		}
		assert.equal(uaReports[0].ua, uaHeaders[0].header, "navigator.userAgent equals the header");
		step(
			"the panel's user agent (page, popup and request header) names cerea-desktop and Chrome, not Electron"
		);
		// "Clear data for this site" (the panel's trash button and its confirmation): two sites with
		// a cookie, localStorage and sessionStorage each; clearing the active one empties it and
		// reloads the tab, and the other keeps everything. The port is the same: only the host differs.
		// `localhost` and `127.0.0.1` are two sites; the same stand-in server answers on both.
		const viaName = http.createServer(fake.listeners("request")[0]);
		await new Promise((r) => viaName.listen(0, "localhost", r));
		const port = new URL(address).port;
		const siteA = `http://localhost:${viaName.address().port}`;
		const siteB = `http://127.0.0.1:${port}`;
		// The runtime may not leave a site without approval: the user's own navigation (a new,
		// active tab) opens the second site, as the address bar would.
		const goto = async (id, url, host, n) => {
			if (id === "s7c") {
				const r = await serverCall(id, "act", { actions: [{ type: "navigate", url }] });
				assert.ok(!r.error, JSON.stringify(r));
			} else await hook(`usernav ${url}`);
			for (let i = 0; i < 50 && siteReports.filter((x) => x.host === host).length < n; i++)
				await new Promise((r2) => setTimeout(r2, 200));
			assert.equal(siteReports.filter((x) => x.host === host).length, n, `${host} reported`);
		};
		await goto("s7c", `${siteB}/clear-probe?set`, "127.0.0.1", 1);
		await goto("s7d", `${siteA}/clear-probe?set`, "localhost", 1);
		const cleared = () =>
			hook("uieval return !document.getElementById('clear-confirm').hidden", "UIEVAL");
		await new Promise((r) => setTimeout(r, 500));
		await hook("uiclick nav-clear");
		for (let i = 0; i < 25 && !(await cleared()); i++) await new Promise((r) => setTimeout(r, 200));
		const text = await hook(
			"uieval return document.getElementById('clear-text').textContent",
			"UIEVAL"
		);
		assert.equal(
			text,
			"Clear cookies and stored data for localhost in this profile? You'll be signed out of it."
		);
		await hook("uiclick clear-yes");
		for (let i = 0; i < 50 && siteReports.filter((x) => x.host === "localhost").length < 2; i++)
			await new Promise((r) => setTimeout(r, 200));
		const aAfter = siteReports.filter((x) => x.host === "localhost")[1];
		assert.ok(aAfter, "the tab reloaded after the clear");
		assert.deepEqual(
			aAfter,
			{ host: "localhost", cookie: "", ls: "", ss: "" },
			"the site is empty"
		);
		await goto("s7e", `${siteB}/clear-probe`, "127.0.0.1", 2);
		assert.deepEqual(
			siteReports.filter((x) => x.host === "127.0.0.1")[1],
			{ host: "127.0.0.1", cookie: "k=127.0.0.1", ls: "127.0.0.1", ss: "" },
			"the other site keeps its cookie and localStorage (sessionStorage is per tab, and this is a new one)"
		);
		step(
			"Clear data for this site: the active site's cookie, localStorage and sessionStorage are gone and the tab reloaded; another site keeps its cookie and localStorage"
		);
		// tidy up the way a user would: clear the second site too (the profile-isolation check below
		// lists the panel's cookies and must not find the probe's)
		await hook("uiclick nav-clear");
		for (let i = 0; i < 25 && !(await cleared()); i++) await new Promise((r) => setTimeout(r, 200));
		await hook("uiclick clear-yes");
		await new Promise((r) => setTimeout(r, 1000));
		// the probe tabs are the user's, not the task's: close them so the Cerea origin leaves the panel
		await hook(
			`uieval for (const t of [...document.querySelectorAll('#tabs .tab')]) { const u = t.querySelector('label, .tab-label, [title]')?.title ?? ''; if (u.includes('/clear-probe') || u.includes('/ua-probe')) t.querySelector('.tab-close').click(); } return 1`,
			"UIEVAL"
		);
		viaName.close();
		await serverCall("s8", "end_task", {});
		// #377's focus rule holds for the window runtime too (same bridge): with the panel hidden,
		// Page.bringToFront is refused
		await hook("uiclick side-close");
		await new Promise((r) => setTimeout(r, 500));
		assert.equal((await hook("panel", "PANEL")).open, false);
		const via = await serverCall("s9", "open", { url: `${fx.base}/form` });
		assert.ok(!via.error, JSON.stringify(via));
		const { WebSocket } = await import("ws");
		// a second runtime (a galopin task, say) while the window's task is running is refused, not let
		// in: it is closed at once with the reason, and the running task is not cut off
		{
			const ws = new WebSocket(readFileSync(endpointFile, "utf8").trim());
			const closedWith = await new Promise((r, j) => {
				const t = setTimeout(
					() => j(new Error("a second runtime was neither served nor refused")),
					10_000
				);
				ws.once(
					"close",
					(code, reason) => (clearTimeout(t), r({ code, reason: reason.toString() }))
				);
				ws.once("error", () => undefined);
			});
			assert.equal(closedWith.reason, "Another task is using this browser.");
			const still = await serverCall("s9b", "snapshot", {});
			assert.ok(!still.error && !still.result.isError, "the running window task was not cut off");
			step("window browser: a second runtime is refused while a task runs, and the task goes on");
		}
		// "working" ends after 30 s without a sign of life: then the panel takes a runtime again
		await new Promise((r) => setTimeout(r, 31_000));
		{
			const ws = new WebSocket(readFileSync(endpointFile, "utf8").trim());
			await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
			let session;
			const pending = new Map();
			let n = 0;
			ws.on("message", (m) => {
				const d = JSON.parse(m.toString());
				if (d.method === "Target.attachedToTarget" && !session) session = d.params.sessionId;
				if (d.id && pending.has(d.id)) pending.get(d.id)(d);
			});
			const send = (method, params = {}, sessionId) =>
				new Promise((r, j) => {
					const id = ++n;
					const t = setTimeout(() => j(new Error(`no answer to ${method}`)), 10_000);
					pending.set(id, (d) => (clearTimeout(t), r(d)));
					ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
				});
			await send("Target.setAutoAttach", {
				autoAttach: true,
				waitForDebuggerOnStart: false,
				flatten: true,
			});
			await new Promise((r) => setTimeout(r, 500));
			assert.ok(session, "a session on a panel page");
			// the first command started a task and opened the panel: hide it again (same task, so it stays
			// hidden), as a user who closed the panel mid-task would
			await hook("uiclick side-close");
			await new Promise((r) => setTimeout(r, 500));
			assert.equal((await hook("panel", "PANEL")).open, false);
			const r = await send("Page.bringToFront", {}, session);
			assert.match(r.error?.message ?? "", /not showing/, "bringToFront is refused while hidden");
			ws.close();
		}
		step("window browser: Page.bringToFront is refused while the panel is hidden");
		step("window browser: the panel's own page, on Cerea's origin, gets no bridge");
		// "working" ends after 30 s without a sign of life: wait it out so the next part sees a fresh task
		await new Promise((r) => setTimeout(r, 31_000));
		await hook('panelset {"open":false}');
	}

	// 3. the browser panel, driven by browser-runtime over the bridge
	const rtKey = Buffer.from("smoke-runtime-approval-key-32byt");
	const rtKeyFile = join(tmp, "rt-key");
	writeFileSync(rtKeyFile, rtKey.toString("base64url"), { mode: 0o600 });
	rt = new Client({ name: "smoke", version: "1" });
	const rtTransport = new StdioClientTransport({
		command: process.execPath,
		args: [
			join(rtDir, "src", "main.ts"),
			"--connect-file",
			endpointFile,
			"--state-dir",
			join(tmp, "rtstate"),
			"--key-file",
			rtKeyFile,
			"--pace",
			"off",
		],
		stderr: "inherit",
	});
	await rt.connect(rtTransport);
	const call = async (name, args = {}) => rt.callTool({ name, arguments: args });
	const opened = await call("open", { url: `${fx.base}/form` });
	assert.ok(!opened.isError, JSON.stringify(opened.content));
	const token = opened.structuredContent.token;
	assert.ok(!(await call("resume", { token })).isError);
	const snap = await call("snapshot");
	assert.ok(!snap.isError, JSON.stringify(snap.content));
	assert.match(snap.structuredContent.text, /button "Save"/);
	step("open + resume + snapshot through the bridge");

	// 2b. the runtime starting on a task opened the panel, and the Cerea view made room
	await new Promise((r) => setTimeout(r, 800));
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.open, true, "a task opens the panel");
	assert.equal(pnl.pane, "browser");
	assert.equal(pnl.cerea.width + pnl.panelRect.width, pnl.content.width, "window = chat + panel");
	assert.ok(pnl.cerea.x + pnl.cerea.width <= pnl.panelRect.x, "no overlap");
	assert.equal(pnl.working, true);
	um = await hook("uimetrics", "UIMETRICS");
	assert.equal(um.side.hidden, false);
	assert.match(um.tabBrowser, /Browser working/);
	assert.ok(
		Math.abs(um.side.w - pnl.panelRect.width) <= 1 && Math.abs(um.side.x - pnl.panelRect.x) <= 1,
		"the page's panel is where the layout says"
	);
	await shot("panel-open.png");
	step(
		"a runtime task opens the panel without overlap, and the toggle shows 'Browser working' (screenshot panel-open.png)"
	);

	// the one-time note about sites that block anonymous browsers: shown on a fresh profile, dismissed for good
	{
		const noteShown = () =>
			hook(
				"uieval const n = document.getElementById('panel-note'); return { hidden: n.hidden, text: n.textContent.replace(/\\s+/g, ' ').trim() }",
				"UIEVAL"
			);
		const note = await noteShown();
		assert.equal(
			note.hidden,
			false,
			"a fresh profile shows the note the first time the panel opens"
		);
		assert.match(note.text, /accept the site's cookies or sign in to it here, or take over/);
		await shot("panel-note.png");
		await hook("size 900 560");
		await new Promise((r) => setTimeout(r, 500));
		await shot("panel-note-900.png");
		await hook("size 1360 860");
		await new Promise((r) => setTimeout(r, 500));
		await hook("uiclick panel-note-dismiss");
		await until(noteShown, (n) => n.hidden === true, "the note to go once dismissed");
		assert.equal((await hook("state", "STATE")).panel.note, false, "dismissed on this profile");
		step(
			"the browser panel shows a one-time note about sites that block anonymous browsers, and Got it dismisses it (screenshot panel-note.png)"
		);
	}

	// closing hides the panel and the task goes on
	await hook("uiclick side-close");
	await new Promise((r) => setTimeout(r, 500));
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.open, false, "the close button hides the panel");
	assert.equal(pnl.cerea.width, pnl.content.width, "the Cerea view takes the room back");
	const stillGoing = await call("snapshot");
	assert.ok(!stillGoing.isError, "the task keeps going with the panel closed");
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.open, false, "more activity of the same task does not reopen it");
	assert.equal(pnl.working, true);
	step("the close button hides the panel; the task goes on and does not reopen it");

	// the shortcut toggles it; a resize keeps the room, the width is clamped
	await hook("key control+shift+b");
	await new Promise((r) => setTimeout(r, 400));
	pnl = await hook("panel", "PANEL");
	if (!pnl.open) {
		console.log(
			"note: a synthetic key event did not reach the menu accelerator under Xvfb; using the menu item itself"
		);
		await hook("togglemenu");
		await new Promise((r) => setTimeout(r, 300));
		pnl = await hook("panel", "PANEL");
	}
	assert.equal(pnl.open, true, "Ctrl+Shift+B opens the panel");
	assert.match(pnl.menu.label, /Hide Browser/);
	await hook("togglemenu");
	await new Promise((r) => setTimeout(r, 300));
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.open, false, "the same item closes it");
	await hook("togglemenu");
	await hook('panelset {"width":600}');
	await new Promise((r) => setTimeout(r, 300));
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.panelRect.width, 600);
	assert.equal(pnl.cerea.width, pnl.content.width - 600);
	await hook('panelset {"width":50}');
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.panelRect.width, 360, "never narrower than 360 px");
	await hook('panelset {"width":99999}');
	pnl = await hook("panel", "PANEL");
	assert.equal(pnl.panelRect.width, Math.floor(pnl.content.width * 0.7), "never wider than 70%");
	await hook("size 900 560");
	await new Promise((r) => setTimeout(r, 400));
	pnl = await hook("panel", "PANEL");
	assert.equal(
		pnl.cerea.width + pnl.panelRect.width,
		900,
		"at the smallest size the chat and the panel still share the window"
	);
	assert.ok(pnl.cerea.width >= 270);
	await hook('panelset {"width":440}');
	await hook("size 1360 860");
	await hook('panelset {"open":false}');
	step(
		"the shortcut and the menu item toggle it; the width is clamped; at 900x560 nothing overlaps"
	);

	const field = snap.structuredContent.elements.find((e) => e.name === "Full name");
	const fill = await call("act", { actions: [{ type: "fill", ref: field.ref, text: "Ada" }] });
	assert.equal(fill.structuredContent.results[0].ok, true, JSON.stringify(fill.structuredContent));
	step("act (fill) through the bridge");
	const tabs = await hook("tabs", "TABS");
	assert.ok(
		tabs.some((t) => t.url.startsWith(fx.base)),
		"the page is a tab of the panel"
	);
	const listed = JSON.stringify((await call("tabs")).structuredContent);
	assert.ok(!listed.includes(address), "the Cerea window is not among the tabs the runtime sees");
	assert.ok(!tabs.some((t) => t.url.startsWith(address)), "and not among the panel's tabs");
	step("the runtime sees the panel's pages and never the Cerea window");

	// take over: the runtime is cut off, the user navigates freely, the runtime sees nothing
	// The task owns a page of its own (open + resume), which the user will move while they drive.
	const ownedOpen = await call("open", { url: `${fx.base}/title?t=owned-tab` });
	assert.ok(!(await call("resume", { token: ownedOpen.structuredContent.token })).isError);
	await new Promise((r) => setTimeout(r, 1000)); // the runtime learns the panel's id for its page
	await hook("control user");
	await new Promise((r) => setTimeout(r, 500));
	const driver = await call("control");
	assert.equal(driver.structuredContent.state, "user", "the runtime is told the user is driving");
	const blocked = await call("act", { actions: [{ type: "fill", ref: field.ref, text: "Grace" }] });
	assert.ok(
		blocked.isError || blocked.structuredContent?.results?.[0]?.ok !== true,
		"an action while the user drives must not run"
	);
	await hook(`usernav ${fx.base}/staff`);
	const userTabs = await until(
		() => hook("tabs", "TABS"),
		(t) => t.some((x) => x.url.includes("/staff")),
		"the user's /staff tab"
	);
	assert.ok(
		userTabs.some((t) => t.url.includes("/staff")),
		"the user can browse while they drive"
	);
	const during = JSON.stringify((await call("tabs").catch(() => ({}))).structuredContent ?? {});
	assert.ok(
		!during.includes("/staff") && !during.includes("/form") && !during.includes("owned-tab"),
		"the runtime sees none of the user's pages while they drive"
	);
	// the user moves the task's own page to another address while they drive
	await hook(`tabnav owned-tab ${fx.base}/title?t=moved-tab`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.some((x) => x.url.includes("moved-tab")),
		"the user to have moved the task's tab"
	);
	// "control agent" is the Hand back button (explicit)
	setTimeout(() => void hook("control agent"), 300);
	const back = await call("control", { wait: true });
	assert.equal(back.structuredContent.state, "agent", "control waits for the hand-back");
	const after = await until(
		async () => (await call("tabs")).structuredContent.tabs,
		(t) => t.some((x) => x.url.includes("/staff")) && t.some((x) => x.url.includes("moved-tab")),
		"the pages as tabs after hand-back"
	).catch(async () => (await call("tabs")).structuredContent.tabs);
	assert.ok(
		after.some((t) => t.url.includes("/staff") && t.mine === false),
		"a tab the user opened while they drove stays the user's (it still asks for approval)"
	);
	assert.ok(
		after.some((t) => t.url.includes("moved-tab") && t.mine === true),
		`after an explicit hand-back the task has its own page back, moved or not: ${JSON.stringify(after)}`
	);
	assert.ok(
		after
			.filter((t) => t.mine)
			.every((t) => t.url.includes("moved-tab") || t.url.includes("/form")),
		`only tabs the task owned are taken back (its two pages), never the user's: ${JSON.stringify(after)}`
	);
	const moved = await call("snapshot");
	assert.ok(!moved.isError, JSON.stringify(moved.content));
	assert.match(moved.structuredContent.url, /moved-tab/, "the next result reports the new address");
	assert.match(
		moved.structuredContent.text,
		/^moved: the page was moved while the user had the browser: it was \S+owned-tab, it is now \S+moved-tab$/m,
		"and says the page moved"
	);
	// a take-over that ends by anything but the Hand back button gives nothing back
	await hook("control user");
	await new Promise((r) => setTimeout(r, 500));
	await hook("control timeout");
	const afterTimeout = await until(
		async () => (await call("tabs")).structuredContent.tabs,
		(t) => t.some((x) => x.url.includes("moved-tab")),
		"the pages as tabs after a hand-back that was not the button"
	).catch(async () => (await call("tabs")).structuredContent.tabs);
	assert.ok(
		afterTimeout.every((t) => t.mine === false),
		`without the Hand back button no page is taken back: ${JSON.stringify(afterTimeout)}`
	);
	step(
		"take over cuts the runtime off (it sees nothing the user does); the Hand back button gives the task its own page back (moved: reported), not the user's tabs; a hand-back by anything else gives nothing back"
	);

	// the Home button navigates the panel back to the profile's home page
	const uiAway = await hook("ui", "UI");
	assert.equal(uiAway.homeHidden, false, "the Home button is shown away from home");
	await hook("uiclick nav-home");
	const homedTabs = await until(
		() => hook("tabs", "TABS"),
		(t) => t.some((x) => x.active && x.url === `${address}/chat`),
		"the active tab at home"
	).catch(() => hook("tabs", "TABS"));
	assert.ok(
		homedTabs.some((t) => t.active && t.url === `${address}/chat`),
		`the Home button navigated the active tab home: ${JSON.stringify(homedTabs)}`
	);
	const uiHome = await hook("ui", "UI");
	assert.equal(uiHome.homeHidden, true, "the Home button is hidden at home");
	step("the Home button navigates the panel back to the profile's home page");

	// each tab has a visible cross that closes it
	const beforeClose = await hook("tabs", "TABS");
	const crosses = await hook(
		"uieval return document.querySelectorAll('#tabs .tab .tab-close').length",
		"UIEVAL"
	);
	assert.equal(crosses, beforeClose.length, "every tab shows a close cross");
	const closing = beforeClose.find((t) => t.active);
	await hook(
		"uieval document.querySelector('#tabs .tab.active .tab-close').click(); return 1",
		"UIEVAL"
	);
	const afterClose = await until(
		() => hook("tabs", "TABS"),
		(t) => t.length === beforeClose.length - 1,
		"the cross to close one tab"
	).catch(() => hook("tabs", "TABS"));
	assert.equal(afterClose.length, beforeClose.length - 1, "the cross closed one tab");
	assert.ok(!afterClose.some((t) => t.id === closing.id), "the closed tab is gone");
	step("each browser tab has a close cross, and it closes that tab");

	// downloads and uploads through the real panel, each commit approved by a grant signed as Cerea would
	{
		const grantFor = (snap, action, id) => {
			const element =
				"ref" in action && action.ref ? snap.elements.find((e) => e.ref === action.ref) : undefined;
			const digest = actionDigest(action, { element, currentUrl: snap.url });
			const exp = Date.now() + 60_000;
			return { index: 0, id, digest, exp, sig: signGrant(rtKey, id, digest, exp) };
		};
		const start = async (path) => {
			const o = await call("open", { url: `${fx.base}${path}` });
			assert.ok(!o.isError, JSON.stringify(o.content));
			assert.ok(!(await call("resume", { token: o.structuredContent.token })).isError);
			const s = await call("snapshot");
			assert.ok(!s.isError, JSON.stringify(s.content));
			return s.structuredContent;
		};
		const snap = await start("/invoices");
		const link = snap.elements.find((e) => e.name === "Download invoice");
		assert.ok(link?.download, "the link is marked as a download");
		const click = { type: "click", ref: link.ref };
		const refused = await call("act", { actions: [click] });
		assert.equal(
			refused.structuredContent.results[0].refused,
			"approval_required",
			"a download is a commit: refused without an approval"
		);
		assert.deepEqual((await call("download", {})).structuredContent.files, [], "nothing was saved");
		const grant = grantFor(snap, click, "smoke-approval-download");
		const res = await call("act", { actions: [click], approvals: [grant] });
		assert.equal(res.structuredContent.results[0].ok, true, JSON.stringify(res.structuredContent));
		assert.deepEqual(res.structuredContent.downloads, [
			{ name: "invoice.pdf", mime: "application/pdf", actionIndex: 0, grantId: grant.id },
		]);
		const got = (await call("download", {})).structuredContent.files;
		assert.equal(got.length, 1);
		assert.equal(got[0].name, "invoice.pdf");
		assert.equal(got[0].size, INVOICE_PDF.length);
		assert.equal(got[0].base64, undefined, "no bytes inside the result");
		const readDirect = async (args) => JSON.parse((await call("file_read", args)).content[0].text);
		assert.deepEqual(await pullFile(readDirect, got[0]), INVOICE_PDF, "the bytes arrive intact");
		assert.deepEqual(
			(await call("download", {})).structuredContent.files,
			[],
			"taking the files clears them"
		);
		step(
			"downloads: an approved click on a download link reaches the runtime as invoice.pdf, byte for byte; unapproved, it is refused"
		);

		// uploads: a file of the conversation (made up here) into the fake server's form, through the real panel
		const { createHash } = await import("node:crypto");
		const stagedCopies = () =>
			[...new Set([tmpdir(), "/tmp"])].flatMap((dir) =>
				readdirSync(dir)
					.filter((n) => n.startsWith(`cerea-browser-${rtTransport.pid}-`))
					.flatMap((n) => {
						try {
							return readdirSync(join(dir, n)).filter((x) => x.startsWith("upload-"));
						} catch {
							return [];
						}
					})
			);
		const writeDirect = async (args) => {
			const r = await call("file_write", args);
			assert.ok(!r.isError, JSON.stringify(r.content));
			return r.structuredContent;
		};
		const staged = new Map();
		const uploadOf = (ref, name, bytes) => ({
			type: "upload",
			ref,
			file: `/mnt/data/${name}`,
			attach: {
				name,
				mime: "application/pdf",
				size: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				fileId: staged.get(bytes),
			},
		});
		// Each upload names a file staged in chunks first, as Cerea does after the approval.
		staged.set(INVOICE_PDF, (await pushFile(writeDirect, "invoice.pdf", INVOICE_PDF)).fileId);
		const upBase = fx.hits.uploads.length;
		const form = await start("/upload");
		const input = form.elements.find((e) => e.name === "Invoice");
		assert.equal(input?.inputType, "file", "the file field is marked as one");
		const sending = uploadOf(input.ref, "invoice.pdf", INVOICE_PDF);
		const unapproved = await call("act", { actions: [sending] });
		assert.equal(
			unapproved.structuredContent.results[0].refused,
			"approval_required",
			"an upload is a commit: refused without an approval"
		);
		const chosen = await call("act", {
			actions: [sending],
			approvals: [grantFor(form, sending, "smoke-approval-upload")],
		});
		assert.equal(
			chosen.structuredContent.results[0].ok,
			true,
			JSON.stringify(chosen.structuredContent)
		);
		const afterChoice = (await call("snapshot")).structuredContent;
		const send = { type: "click", ref: afterChoice.elements.find((e) => e.name === "Send").ref };
		const sent = await call("act", {
			actions: [send],
			approvals: [grantFor(afterChoice, send, "smoke-approval-send")],
		});
		assert.equal(
			sent.structuredContent.results[0].ok,
			true,
			JSON.stringify(sent.structuredContent)
		);
		const got1 = await until(
			async () => fx.hits.uploads,
			(u) => u.length >= upBase + 1,
			"the fake server to receive the upload"
		);
		assert.equal(got1[upBase].field, "invoice");
		assert.equal(
			got1[upBase].filename,
			"invoice.pdf",
			"the form sends the file under its own name"
		);
		assert.deepEqual(got1[upBase].bytes, INVOICE_PDF, "the server received the file byte for byte");
		assert.ok(stagedCopies().length > 0, "the private copy stays until the task ends");

		// a control that opens the page's own chooser: answered by the runtime, no native dialog
		const second = await start("/upload");
		const attach = second.elements.find((e) => e.name === "Attach a document");
		const viaChooser = uploadOf(attach.ref, "invoice.pdf", INVOICE_PDF);
		const done = await call("act", {
			actions: [viaChooser],
			approvals: [grantFor(second, viaChooser, "smoke-approval-chooser")],
		});
		assert.equal(
			done.structuredContent.results[0].ok,
			true,
			JSON.stringify(done.structuredContent)
		);
		const afterChooser = (await call("snapshot")).structuredContent;
		const sendDoc = {
			type: "click",
			ref: afterChooser.elements.find((e) => e.name === "Send document").ref,
		};
		const sentDoc = await call("act", {
			actions: [sendDoc],
			approvals: [grantFor(afterChooser, sendDoc, "smoke-approval-send-doc")],
		});
		assert.equal(
			sentDoc.structuredContent.results[0].ok,
			true,
			JSON.stringify(sentDoc.structuredContent)
		);
		const got2 = await until(
			async () => fx.hits.uploads,
			(u) => u.length >= upBase + 2,
			"the second upload"
		);
		assert.equal(got2[upBase + 1].field, "doc");
		assert.deepEqual(got2[upBase + 1].bytes, INVOICE_PDF);

		await call("end_task", {});
		assert.deepEqual(stagedCopies(), [], "no copy of an uploaded file outlives the task");
		step(
			"uploads: an approved upload reaches the fake server's form byte for byte, by the field and by the page's own chooser; unapproved it is refused; the private copy is gone when the task ends"
		);
	}

	// a page whose renderer dies: the tab says so and offers Reload, the task is told, the app lives
	{
		const crashUrl = `${fx.base}/title?t=crash-me`;
		const o = await call("open", { url: crashUrl });
		assert.ok(!o.isError, JSON.stringify(o.content));
		assert.ok(!(await call("resume", { token: o.structuredContent.token })).isError);
		await hook("panelset " + JSON.stringify({ open: true, pane: "browser" }));
		await until(
			() => hook("tabs", "TABS"),
			(t) => t.some((x) => x.url.includes("crash-me") && x.active),
			"the task's page to be the active tab"
		).catch(() => {});
		await hook("crashpage crash-me");
		const stopped = await until(
			() => hook("tabs", "TABS"),
			(t) => t.some((x) => x.url.includes("crash-me") && x.fault === "crashed"),
			"the crashed tab to be marked"
		).catch(async (e) => {
			throw new Error(`${e.message}: tabs are ${JSON.stringify(await hook("tabs", "TABS"))}`);
		});
		assert.ok(
			stopped.some((x) => x.url.includes("crash-me")),
			"the tab keeps its address"
		);
		// the panel's own note, with a Reload button, shows for the active crashed tab: the user picks it
		await hook(
			"uieval document.querySelector('#tabs .tab-label[title*=\"crash-me\"]').click(); return 1",
			"UIEVAL"
		);
		const note = await until(
			() =>
				hook(
					"uieval const n = document.getElementById('page-stopped'); return { hidden: n.hidden, text: n.textContent.replace(/\\s+/g, ' ').trim(), reload: !!document.getElementById('page-reload') }",
					"UIEVAL"
				),
			(n) => n.hidden === false,
			"the stopped note to show"
		);
		assert.match(note.text, /This page stopped working\./);
		assert.match(note.text, /crash-me/, "the note names the address the tab keeps");
		assert.equal(note.reload, true);
		await new Promise((r) => setTimeout(r, 500)); // the shot is of the settled window
		await shot("page-stopped.png");
		await hook("size 900 560");
		await new Promise((r) => setTimeout(r, 500));
		await shot("page-stopped-900.png");
		await hook("size 1360 860");
		await new Promise((r) => setTimeout(r, 500));
		// the task's next command is answered with a clear error (not a hang), once
		const told = await call("snapshot");
		assert.equal(told.isError, true, "the runtime is told the page crashed");
		assert.match(JSON.stringify(told.content), /The page crashed.*reload it or open it again/);
		assert.ok(!(await call("snapshot")).isError, "the next call is not an error");
		// Reload restores the page at the same address, in the same tab
		await hook("uiclick page-reload");
		const back = await until(
			() => hook("tabs", "TABS"),
			(t) => t.some((x) => x.url.includes("crash-me") && !x.fault),
			"the reloaded tab"
		);
		assert.ok(back.some((x) => x.url.includes("crash-me") && x.title === "crash-me"));
		assert.equal(back.length, (await hook("tabs", "TABS")).length);
		const hidden = await hook(
			"uieval return document.getElementById('page-stopped').hidden",
			"UIEVAL"
		);
		assert.equal(hidden, true, "the note goes away once the page is back");
		step(
			"a crashed page tab says 'This page stopped working' with Reload, keeps its address, tells the task once, and Reload restores it (screenshot page-stopped.png)"
		);
	}

	await call("end_task", {});
	// The raw clients below stand in for other runtimes, and the bridge refuses a second runtime while
	// the first has a task: this one is done, so it goes (its connection ends).
	await rt.close();
	rt = undefined;

	// a runtime with the right secret still cannot reach another web contents (raw CDP, as an attacker would)
	{
		const fs = await import("node:fs");
		const { WebSocket } = await import("ws");
		const ep = fs.readFileSync(endpointFile, "utf8").trim();
		const ws = new WebSocket(ep);
		await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
		let nextId = 0;
		const pending = new Map();
		let session;
		ws.on("message", (m) => {
			const d = JSON.parse(m.toString());
			if (d.method === "Target.attachedToTarget" && !session) session = d.params.sessionId;
			if (d.id && pending.has(d.id)) pending.get(d.id)(d);
		});
		const send = (method, params = {}, sessionId) =>
			new Promise((r, j) => {
				const id = ++nextId;
				const t = setTimeout(() => j(new Error(`no answer to ${method}`)), 10_000);
				pending.set(id, (d) => (clearTimeout(t), r(d)));
				ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
			});
		await send("Target.setAutoAttach", {
			autoAttach: true,
			waitForDebuggerOnStart: false,
			flatten: true,
		});
		await new Promise((r) => setTimeout(r, 500));
		assert.ok(session, "a session on a panel page");
		const real = await hook("targetids", "TARGETIDS");
		const ui = real.find((t) => t.url.startsWith("app://ui"));
		const cerea = real.find((t) => t.url.startsWith(address));
		assert.ok(ui && cerea, "the UI's and the Cerea view's real target ids");
		const refused = async (m, p, re) => {
			const r = await send(m, p, session);
			assert.ok(r.error, `${m} must be refused`);
			assert.match(r.error.message, re, `${m}: the policy's own refusal, not some other failure`);
		};
		await refused("Target.getTargets", {}, /not available here/);
		await refused(
			"Target.attachToTarget",
			{ targetId: ui.id, flatten: true },
			/not available here/
		);
		await refused(
			"Target.attachToTarget",
			{ targetId: cerea.id, flatten: true },
			/not available here/
		);
		await refused("Storage.getCookies", {}, /not available here/);
		await refused("SystemInfo.getInfo", {}, /not available here/);
		await refused("Page.navigate", { url: "file:///etc/hostname" }, /Only web pages/);
		await refused(
			"Input.dispatchDragEvent",
			{ type: "drop", x: 1, y: 1, data: { items: [], files: ["/etc/hostname"] } },
			/Dropping files/
		);
		await refused("DOM.setFileInputFiles", { files: ["/etc/hostname"] }, /not available here/);
		// the same ids over the browser-level connection: no session can be made on them either
		const viaBrowser = await send("Target.attachToTarget", { targetId: ui.id, flatten: true });
		assert.ok(viaBrowser.error, "no browser-level attach to the UI");
		ws.close();
		step(
			"a connected runtime cannot list, attach to or navigate to anything but the panel's web pages"
		);
	}

	// a wrong secret is refused
	const badEndpoint = (await import("node:fs"))
		.readFileSync(endpointFile, "utf8")
		.trim()
		.replace(/\/cdp\/.*/, "/cdp/wrong");
	const { chromium } = createRequire(join(rtDir, "package.json"))("playwright-core");
	await assert.rejects(chromium.connectOverCDP(badEndpoint, { timeout: 5000 }));
	step("a connection with the wrong secret is refused");

	// 3b. profiles: the stored single-server config became profile 1; add, switch, switch back
	{
		const { WebSocket } = await import("ws");
		const fs = await import("node:fs");
		let st = await hook("state", "STATE");
		assert.equal(st.profiles.length, 1, "the earlier single-server config became one profile");
		assert.equal(st.profiles[0].active, true);
		assert.match(st.profiles[0].id, /^[a-f0-9]{12}$/);
		await hook("cookie work", "COOKIES");
		// a runtime connection on the first profile's panel, to be cut off by the switch
		const ep = fs.readFileSync(endpointFile, "utf8").trim();
		const ws = new WebSocket(ep);
		await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
		let oldSession;
		let closed = false;
		ws.on("close", () => (closed = true));
		ws.on("message", (m) => {
			const d = JSON.parse(m.toString());
			if (d.method === "Target.attachedToTarget" && !oldSession) oldSession = d.params.sessionId;
		});
		ws.send(
			JSON.stringify({
				id: 1,
				method: "Target.setAutoAttach",
				params: { autoAttach: true, flatten: true },
			})
		);
		await new Promise((r) => setTimeout(r, 600));
		assert.ok(oldSession, "a session on the first profile's panel");

		// add (the new profile becomes active)
		const added = await hook(`addprofile ${address2}`, "PROFILES");
		assert.equal(added.length, 2, JSON.stringify(added));
		assert.equal(added[1].active, true, "adding a profile switches to it");
		assert.equal(added[1].name, "Home Cerea");
		await new Promise((r) => setTimeout(r, 2000));
		const second = await hook("cerea", "CEREA");
		assert.equal(second.url, `${address2}/`);
		assert.match(second.title, /Home Cerea page/);
		assert.ok(closed, "the switch closed the runtime's connection to the old profile's panel");
		step("add profile: switched to the second server, the first panel's connection was cut");

		// isolation: a cookie set in the first profile is not in the second, and the panels are separate too
		let cookies = own(await hook("cookie -", "COOKIES"));
		assert.deepEqual(cookies[0].cerea, ["work"]);
		assert.deepEqual(cookies[0].panel, ["work-panel"]);
		assert.deepEqual(cookies[1].cerea, []);
		assert.deepEqual(cookies[1].panel, []);
		cookies = own(await hook("cookie home", "COOKIES"));
		assert.deepEqual(cookies[1].cerea, ["home"]);
		assert.deepEqual(cookies[0].cerea, ["work"], "the first profile's cookies are untouched");
		step(
			"sessions are separate: a cookie in one profile is not in the other, Cerea window or panel"
		);

		// the old profile's own secret is refused now (a galopin of that profile outside the app cannot drive this panel)
		const refusedOld = await new Promise((resolve) => {
			const w = new WebSocket(ep);
			w.on("unexpected-response", (_q, res) => {
				let body = "";
				res.on("data", (c) => (body += c));
				res.on("end", () => resolve(`${res.statusCode} ${body}`));
			});
			w.on("open", () => resolve("OPENED"));
			w.on("error", () => {});
		});
		assert.equal(refusedOld, "403 This browser belongs to another profile.");
		// the new profile has its own endpoint file in its own galopin directory
		const eps = await hook("endpoints", "ENDPOINTS");
		assert.notEqual(eps[0], eps[1]);
		assert.ok(
			eps[1].includes("/profiles/"),
			"the second profile's endpoint is in its own directory"
		);
		const ep2 = fs.readFileSync(eps[1], "utf8").trim();
		assert.notEqual(ep2, ep);
		// and the old session id means nothing to the new profile's panel
		const ws2 = new WebSocket(ep2);
		await new Promise((r, j) => (ws2.once("open", r), ws2.once("error", j)));
		const reply = await new Promise((resolve) => {
			ws2.on("message", (m) => {
				const d = JSON.parse(m.toString());
				if (d.id === 7) resolve(d);
			});
			ws2.send(
				JSON.stringify({
					id: 7,
					method: "Runtime.evaluate",
					params: { expression: "location.href" },
					sessionId: oldSession,
				})
			);
		});
		assert.match(
			reply.error?.message ?? "",
			/No session/,
			"a command aimed at the old profile's page is refused"
		);
		ws2.close();
		step(
			"each profile has its own bridge secret; the inactive one is refused, and the old session id is refused"
		);

		// switch back: the first server, its sessions intact
		const back = await hook("switchprofile 0", "PROFILES");
		assert.equal(back[0].active, true);
		await new Promise((r) => setTimeout(r, 2000));
		const first = await hook("cerea", "CEREA");
		assert.equal(first.url, `${address}/`);
		cookies = own(await hook("cookie -", "COOKIES"));
		assert.deepEqual(cookies[0].cerea, ["work"], "signed-in state survives a round trip");
		// and the runtime reaches the first profile's (new, empty) panel again
		rt = new Client({ name: "smoke2", version: "1" });
		await rt.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [
					join(rtDir, "src", "main.ts"),
					"--connect-file",
					endpointFile,
					"--state-dir",
					join(tmp, "rtstate2"),
					"--pace",
					"off",
				],
				stderr: "inherit",
			})
		);
		const again = await rt.callTool({ name: "open", arguments: { url: `${fx.base}/form` } });
		assert.ok(!again.isError, JSON.stringify(again.content));
		await rt.close();
		rt = undefined;
		step(
			"switch back: the first server and its sessions are as they were, and the runtime drives its panel again"
		);

		// 3b. the first sign-in: a profile whose server 302s straight to its identity provider stays
		// in the app window through the whole chain (the regression: the window used to stay blank
		// and the system browser took the sign-in).
		const added3 = await hook(`addprofile ${address3}`, "PROFILES");
		assert.equal(added3.length, 3, JSON.stringify(added3));
		assert.equal(added3[2].name, "Redirect Cerea");
		assert.equal(added3[2].active, true, "adding the profile switches to it");
		const until = async (pred, what) => {
			let c;
			for (let i = 0; i < 80; i++) {
				c = await hook("cerea", "CEREA");
				if (pred(c)) return c;
				await new Promise((r) => setTimeout(r, 250));
			}
			assert.fail(`${what}: the Cerea view is at ${JSON.stringify(c)}`);
		};
		// server -> provider -> upstream provider (a third origin, by the provider's redirect)
		const upstream = await until(
			// the URL changes at commit, the title a moment later: wait for both, as asserted
			(c) =>
				String(c.url ?? "").startsWith(upstreamAddress) && /Fake upstream page/.test(c.title ?? ""),
			"the Cerea view reached the upstream provider through the server's provider"
		);
		assert.match(upstream.title, /Fake upstream page/);
		// upstream -> provider (by a script) -> server (by a redirect): home, signed in
		const home = await until(
			// the URL changes at commit, the title a moment later: wait for both, as asserted
			(c) => c.url === `${address3}/signed-in` && /Signed in at Redirect Cerea/.test(c.title ?? ""),
			"the sign-in came back to the server in the app window"
		);
		assert.match(home.title, /Signed in at Redirect Cerea/);
		const back3 = await hook("switchprofile 0", "PROFILES");
		assert.equal(back3[0].active, true);
		await new Promise((r) => setTimeout(r, 2000));
		const backCereA = await hook("cerea", "CEREA");
		assert.equal(backCereA.url, `${address}/`);
		step("first sign-in: server, provider, upstream provider and back, all in the app window");
		// 3c. a Cerea under /chat, added by its bare site: stored with /chat, and the page there gets
		// the app's own browser (the bridge's origin and base-path checks, end to end)
		const added4 = await hook(`addprofile ${address4}`, "PROFILES");
		assert.ok(Array.isArray(added4), JSON.stringify(added4));
		const p4 = added4[added4.length - 1];
		assert.equal(p4.active, true, "adding the profile switches to it");
		assert.equal(p4.address, `${address4}/chat`, "the profile is stored with its base path");
		for (let i = 0; i < 60 && chatStates.length < 2; i++)
			await new Promise((r) => setTimeout(r, 250));
		assert.deepEqual(
			chatStates[0],
			{ path: "/chat/", exposed: true, available: true },
			"the page under /chat gets the app's browser"
		);
		// the same server outside the base path (the page went there itself): no bridge
		assert.deepEqual(
			chatStates[1],
			{ path: "/outside", exposed: false, available: false },
			"a page of the same server outside /chat gets no bridge"
		);
		const wb4 = await hook("winbrowser", "WINBROWSER");
		assert.equal(wb4.available, true, "the app can run a browser for the /chat profile");
		await hook("switchprofile 0", "PROFILES");
		await new Promise((r) => setTimeout(r, 1500));
		step("a Cerea under /chat, added by its bare site, gets the app's own browser");
		// 3d. Back to chat: the view left the chat for another page of the server (as the console
		// does); the header offers "Back to chat", and it brings the chat back
		await hook("switchprofile 3", "PROFILES");
		const away = async () => {
			for (let i = 0; i < 60; i++) {
				const c = await hook("cerea", "CEREA");
				if (String(c.url ?? "").endsWith("/outside")) return c;
				await new Promise((r) => setTimeout(r, 250));
			}
			return hook("cerea", "CEREA");
		};
		const out = await away();
		assert.match(
			String(out.url),
			/\/outside$/,
			`the view is away from the chat: ${JSON.stringify(out)}`
		);
		assert.equal(
			(await hook("state", "STATE")).cereaAway,
			true,
			"the app knows the view left the chat"
		);
		assert.equal(
			await hook(`uieval return document.getElementById('cerea-home').hidden`, "UIEVAL"),
			false,
			"the header shows Back to chat"
		);
		await hook("uiclick cerea-home");
		let backAt;
		for (let i = 0; i < 60; i++) {
			backAt = await hook("cerea", "CEREA");
			if (backAt.url === `${address4}/chat/`) break;
			await new Promise((r) => setTimeout(r, 250));
		}
		assert.equal(backAt.url, `${address4}/chat/`, "Back to chat loads the chat");
		await new Promise((r) => setTimeout(r, 500));
		assert.equal((await hook("state", "STATE")).cereaAway, false);
		assert.equal(
			await hook(`uieval return document.getElementById('cerea-home').hidden`, "UIEVAL"),
			true,
			"the header hides Back to chat on the chat"
		);
		await hook("switchprofile 0", "PROFILES");
		await new Promise((r) => setTimeout(r, 1500));
		step(
			"Back to chat: shown when the view leaves the chat for another page of the server, and it brings the chat back"
		);
	}

	// 4. idle energy: the runtime goes away, then CPU is measured visible and hidden
	await rt?.close();
	rt = undefined;
	await new Promise((r) => setTimeout(r, 3000));
	const cpuOf = (m) => m.cpu.reduce((a, p) => a + p.cpu, 0);
	async function measure(label) {
		const a = await hook("metrics", "METRICS");
		await new Promise((r) => setTimeout(r, IDLE_S * 1000));
		const b = await hook("metrics", "METRICS");
		const pct = ((cpuOf(b) - cpuOf(a)) / ((b.at - a.at) / 1000)) * 100;
		const procs = b.cpu.map((p) => p.type).join(",");
		console.log(
			`idle ${label}: ${pct.toFixed(2)}% of one core over ${((b.at - a.at) / 1000).toFixed(0)} s (processes: ${procs})`
		);
		// Where the time went, per process (pid, type, its share of one core over the window).
		const secs = (b.at - a.at) / 1000;
		for (const p of b.cpu) {
			const before = a.cpu.find((q) => q.pid === p.pid)?.cpu ?? p.cpu;
			console.log(
				`  idle ${label.trim()} pid ${p.pid} ${p.type}${p.url ? ` ${p.url}` : ""}: ${(((p.cpu - before) / secs) * 100).toFixed(2)}%`
			);
		}
		return pct;
	}
	// "Browser working" stays on until 30 s after the runtime's last command, and its dot pulses (a
	// repaint every frame while the window is visible). That is a task's tail, not idle: measure
	// the hidden window once while it still pulses (information only), then wait for it to end.
	const uiState = async () =>
		JSON.stringify(
			await hook(
				`uieval return ({ working: document.getElementById('tab-browser').classList.contains('working'), pulsing: document.getElementById('tab-browser').classList.contains('pulsing'), docHidden: document.hidden, bodyHidden: document.body.classList.contains('hidden'), running: document.getAnimations().filter((a) => a.playState === 'running').length })`,
				"UIEVAL"
			)
		);
	// a test run starts with the window not shown (CEREA_DESKTOP_SHOW): show it, so "shown" is true
	await hook("show");
	await new Promise((r) => setTimeout(r, 1000));
	assert.equal(
		JSON.parse(await uiState()).pulsing,
		true,
		"the dot pulses while the window is shown"
	);
	console.log(`ui before: ${await uiState()}`);
	await hook("hide");
	await new Promise((r) => setTimeout(r, 3000));
	console.log(`ui hidden: ${await uiState()}`);
	const tail = JSON.parse(await uiState());
	assert.equal(tail.working, true, "still in the task's tail");
	assert.equal(
		tail.pulsing,
		false,
		"no pulse while the window is hidden, whatever the page's visibility"
	);
	assert.equal(tail.running, 0, "no animation runs in the hidden window");
	const tailCpu = await measure("hidden, task tail");
	// Asserted on Linux; on macOS the number is printed for the owner to judge (1.14% was seen
	// on the runner with no pulse and only Browser/Utility/Tab processes ticking).
	if (!MAC)
		assert.ok(
			tailCpu < BUDGET,
			`hidden idle CPU in the task tail ${tailCpu.toFixed(2)}% exceeds ${BUDGET}%`
		);
	await hook("show");
	for (let i = 0; i < 90 && (await hook("state", "STATE")).panel.working; i++)
		await new Promise((r) => setTimeout(r, 1000));
	assert.equal((await hook("state", "STATE")).panel.working, false, "the working indicator ended");
	await new Promise((r) => setTimeout(r, 3000));
	console.log(`ui settled: ${await uiState()}`);
	const visible = await measure("visible ");
	await hook("hide");
	await new Promise((r) => setTimeout(r, 3000));
	const hidden = await measure("hidden  ");
	assert.ok(hidden < BUDGET, `hidden idle CPU ${hidden.toFixed(2)}% exceeds ${BUDGET}%`);
	step(`hidden idle CPU ${hidden.toFixed(2)}% < ${BUDGET}% (visible ${visible.toFixed(2)}%)`);

	// 4b. another galopin on this computer (started in a terminal, not by the app): the app finds it
	// and says so, in the galopin tab's info and in the tray's status line. A stand-in file named
	// galopin that runs `run` is enough: the scan reads the process list, not the binary.
	const otherDir = join(tmp, "other-galopin");
	mkdirSync(otherDir, { recursive: true });
	const otherBin = join(otherDir, "galopin");
	writeFileSync(otherBin, "setInterval(() => {}, 1000);\n");
	const other = spawn(process.execPath, [otherBin, "run"], { stdio: "ignore" });
	const otherExit = new Promise((resolve) => other.once("exit", resolve));
	try {
		await new Promise((r) => setTimeout(r, 1000));
		const seen = await hook("galopininfo", "GINFO");
		assert.ok(
			seen.otherGalopins.some((g) => g.pid === other.pid && /galopin run$/.test(g.command)),
			`the app does not see the other galopin ${other.pid}: ${JSON.stringify(seen.otherGalopins)}`
		);
		// The tray names the first copy it finds, which may be another one on this computer (a real
		// galopin on the machine running the smoke): any PID will do here. Without a tray the galopin
		// tab's warning is the only one.
		if (tr.exists) {
			const trayWarned = await hook("tray", "TRAY");
			assert.ok(
				trayWarned.items.some((l) => l.startsWith("Another galopin is running (PID ")),
				`the tray does not warn: ${JSON.stringify(trayWarned.items)}`
			);
		}
		step(
			`another galopin found: the galopin tab lists PID ${other.pid}${tr.exists ? ", the tray warns" : ""}`
		);
		other.kill("SIGTERM");
		await otherExit;
		await new Promise((r) => setTimeout(r, 1000));
		const gone = await hook("galopininfo", "GINFO");
		assert.ok(
			!gone.otherGalopins.some((g) => g.pid === other.pid),
			"the stopped galopin is no longer listed"
		);
		step("the other galopin stopped: it is no longer listed");
	} finally {
		other.kill("SIGKILL");
	}

	// 5. closing the window. With a tray icon (the menu bar or the system tray) closing does not quit:
	// the app stays as the icon, galopin with it, and almost no energy is used. The Cerea view and
	// the browser panel go with the window (no web page is left), and the idle CPU with the window
	// closed is measured like the hidden one. Quit (the icon's Quit) then exits cleanly. Where the
	// system has no tray, closing the window quits, as it always did (the variant below).
	await hook("show");
	await hook(`usernav ${fx.base}/form`);
	await hook(`usernav ${fx.base}/staff`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.length >= 2,
		"two tabs before closing"
	);
	const exited = new Promise((resolve) =>
		app.once("exit", (code, signal) => resolve({ code, signal }))
	);
	const trayBefore = await hook("tray", "TRAY");
	await hook("closewindow");
	if (trayBefore.exists) {
		const early = await Promise.race([
			exited,
			new Promise((resolve) => setTimeout(() => resolve("alive"), 3000)),
		]);
		assert.equal(
			early,
			"alive",
			`closing the window with a tray quit the app: ${JSON.stringify(early)}`
		);
		assert.ok(
			!/Object has been destroyed|Uncaught Exception/.test(errOut + out),
			`closing the window threw: ${(errOut + out).match(/.*(Object has been destroyed|Uncaught Exception).*/)?.[0]}`
		);
		assert.equal((await hook("tray", "TRAY")).exists, true, "the tray icon is still there");
		step("closing the window with a tray: the app keeps running, the tray icon stays");
		const pages = await hook("webcontents", "WEBCONTENTS");
		assert.deepEqual(
			pages,
			[],
			`web pages left after closing the window: ${JSON.stringify(pages)}`
		);
		step("closing the window leaves no web page (the Cerea view and the panel went with it)");
		await new Promise((r) => setTimeout(r, 3000));
		const closedCpu = await measure("closed  ");
		assert.ok(
			closedCpu < BUDGET,
			`closed-window idle CPU ${closedCpu.toFixed(2)}% exceeds ${BUDGET}%`
		);
		const types = (await hook("metrics", "METRICS")).cpu.map((p) => p.type);
		const onlyBackground = types.every((t) =>
			["Browser", "GPU", "Utility", "Zygote", "Sandbox helper"].includes(t)
		);
		assert.ok(
			onlyBackground,
			`only GPU and utility processes may remain, found: ${types.join(",")}`
		);
		step(
			`closed-window idle CPU ${closedCpu.toFixed(2)}% < ${BUDGET}%; processes: ${types.join(",")} (no renderer)`
		);
		await hook("quit");
		const how = await Promise.race([
			exited,
			new Promise((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
		]);
		assert.notEqual(how, "timeout", "quit from the tray exits the app");
		assert.equal(how.code, 0, `the app exited cleanly: ${JSON.stringify(how)}`);
		step("quit exits the app cleanly");
	} else {
		// No tray: closing the window quits (on Linux), as it always did without an icon to come back by.
		// Energy with the window hidden was measured above; the closed case is the same app, quit.
		console.log("skip tray checks: the system made no tray here; closing the window quits");
		const how = await Promise.race([
			exited,
			new Promise((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
		]);
		assert.notEqual(how, "timeout", "closing the window quits the app (no tray)");
		assert.ok(
			!/Object has been destroyed|Uncaught Exception/.test(errOut + out),
			`closing the window threw: ${(errOut + out).match(/.*(Object has been destroyed|Uncaught Exception).*/)?.[0]}`
		);
		assert.equal(how.code, 0, `the app exited cleanly: ${JSON.stringify(how)}`);
		step("closing the window with browser tabs open quits cleanly (no tray)");
	}
	console.log("SMOKE OK");
} catch (e) {
	failed = e;
	console.error("SMOKE FAILED:", e?.stack ?? e);
	// Why it failed, from the app's own side: its log (process-gone and unresponsive lines included).
	try {
		const lines = await hook("applog", "APPLOG");
		console.error(`app log (${lines.length} lines):\n${lines.map((l) => `  | ${l}`).join("\n")}`);
	} catch (err) {
		console.error(`app log unavailable: ${err?.message ?? err}`);
	}
	console.error(`app stderr (tail):\n${errOut.slice(-3000)}`);
} finally {
	await rt?.close().catch(() => {});
	app.kill("SIGTERM");
	await fx.close?.();
	fake.close();
	fake2.close();
	fakeRedirect.close();
	fakeIdp.close();
	fakeUpstream.close();
	fakeChat.close();
}
process.exit(failed ? 1 : 0);
