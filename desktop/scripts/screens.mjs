// Captures every screen and state of the desktop app's own UI (the header, first run, the side
// area with the browser, galopin and Profiles tabs) into PNG files, for a design review and for a
// before/after comparison. A dev tool, not a test: it asserts nothing about behaviour.
//
//   cd desktop && npm run build && xvfb-run -a node scripts/screens.mjs <outdir>
//
//   SCREENS_SCALE   device scale factor (default 2: sharp screenshots; 1 gives small files)
//   SCREENS_ONLY    comma-separated session names to run (first,main,chat,g-other,g-stopped,
//                   g-running,g-otherrunning,g-notinstalled,g-connectors,g-nofolders,g-addagents,g-oldgalopin,g-noagents,g-standalone,g-agents-pending), default all
//
// Files are named <screen>-<theme>-<WxH>.png: light and dark (nativeTheme.themeSource), at 1440x900
// and at the smallest window the app allows (900x560). Each session starts the real app (an unpackaged
// run with CEREA_DESKTOP_TEST=1, its stdin hooks as in smoke.mjs) against stand-in servers, in a temp
// HOME and user-data directory. The window's own capturePage is used, so the chat and the browser pages
// (native views over the window) are blank areas in the images: this is the app's own UI.
// Not captured: the macOS-only startup dialogs (native message boxes, not part of the page), the
// menu-bar icon and the real title bar.
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeGalopin } from "./fakeGalopin.mjs";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";

const root = join(import.meta.dirname, "..");
const rtDir = join(root, "..", "browser-runtime");
const outDir = process.argv[2];
if (!outDir) throw new Error("usage: node scripts/screens.mjs <outdir>");
mkdirSync(outDir, { recursive: true });
const SCALE = Number(process.env.SCREENS_SCALE ?? 2);
const ONLY = process.env.SCREENS_ONLY?.split(",");
const SIZES = [
	[1440, 900],
	[900, 560],
];
const THEMES = ["light", "dark"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { startFixtures } = await import(join(rtDir, "test", "fixtures.ts"));
const fx = await startFixtures();
void createRequire;

// A 64x64 green square as the servers' icon, so the "found" cards show what a real one does.
function png() {
	const w = 64;
	const row = Buffer.alloc(1 + w * 3);
	for (let x = 0; x < w; x++) row.set([31, 111, 80], 1 + x * 3);
	const raw = Buffer.concat(Array.from({ length: w }, () => row));
	const crcTable = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (b) => {
		let c = 0xffffffff;
		for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (t, d) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(d.length);
		const td = Buffer.concat([Buffer.from(t), d]);
		const c = Buffer.alloc(4);
		c.writeUInt32BE(crc(td));
		return Buffer.concat([len, td, c]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(w, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
const ICON = png();

// ---- stand-in servers -----------------------------------------------------------------------
const states = [];
// The account the stand-in servers describe; a session sets it before it starts the app.
const account = { agents: true, devices: [] };
function fakeCerea({ name, base = "", title, page }) {
	const s = http.createServer((req, res) => {
		const send = (type, body) => (res.setHeader("content-type", type), res.end(body));
		// What the server says about the account: the "Coding agents" row reads these (see main/account.ts).
		if (req.url === `${base}/api/v2/feature-flags`)
			send("application/json", JSON.stringify({ json: { codeAgentsEnabled: account.agents } }));
		else if (req.url === `${base}/api/v2/code/devices`)
			send("application/json", JSON.stringify({ json: { devices: account.devices } }));
		else if (req.url === `${base}/galopin/enroll.json`)
			send(
				"application/json",
				JSON.stringify({
					issuer: "https://idp.example.org",
					gateway: "https://llm.example.org",
					clientId: "opencode-enrollment",
					sessionCookie: "hf-chat",
				})
			);
		else if (req.url === `${base}/manifest.webmanifest`)
			send(
				"application/manifest+json",
				JSON.stringify({ name, icons: [{ src: "/icon.png", sizes: "64x64", type: "image/png" }] })
			);
		else if (req.url === "/icon.png" || req.url === `${base}/icon.png`) send("image/png", ICON);
		else if (req.url === "/smoke/state" && req.method === "POST") {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => (states.push(JSON.parse(body)), res.end("ok")));
		} else if (req.url === "/outside") {
			res.setHeader("set-cookie", `hf-chat=s; HttpOnly; Path=/`);
			send("text/html", `<!doctype html><title>Admin console</title><h1>Console</h1>`);
		} else {
			res.setHeader("set-cookie", `hf-chat=smoke-session-secret; HttpOnly; Path=/`);
			send("text/html", page ?? `<!doctype html><title>${title}</title><h1>${title}</h1>${RELAY}`);
		}
	});
	return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
}
const RELAY = "";

const main = await fakeCerea({ name: "Acme Cerea", title: "Acme Cerea" });
const home = await fakeCerea({ name: "Home Cerea", title: "Home Cerea" });
// Under /chat, and the page leaves for /outside by itself (so the header offers Back to chat).
const chat = await fakeCerea({
	name: "Chat-path Cerea",
	base: "/chat",
	page: `<!doctype html><title>Chat-path Cerea</title><h1>Chat</h1><script>
if (!sessionStorage.went) { sessionStorage.went = '1'; location.href = '/outside'; }
</script>`,
});
const addr = (s) => `http://127.0.0.1:${s.address().port}`;

// ---- one app session ------------------------------------------------------------------------
const tmpRoot = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cerea-screens-"));
let sessionNo = 0;
async function session(name, opts, body) {
	if (ONLY && !ONLY.includes(name)) return;
	const dir = join(tmpRoot, `${++sessionNo}-${name}`);
	const homeDir = join(dir, "home");
	const userData = join(dir, "userdata");
	const cfg = join(homeDir, ".config", "galopin");
	const bin = join(dir, "bin");
	for (const d of [homeDir, userData, cfg, bin]) mkdirSync(d, { recursive: true });
	// Tools on PATH, so the galopin tab lists them as installed.
	for (const t of opts.tools ?? []) {
		writeFileSync(join(bin, t), "#!/bin/sh\nexit 0\n");
		chmodSync(join(bin, t), 0o755);
	}
	if (opts.server)
		writeFileSync(
			join(userData, "config.json"),
			JSON.stringify({
				server: {
					address: opts.server + (opts.path ?? ""),
					origin: opts.server,
					name: opts.serverName,
					idp: "https://idp.example.org",
					issuer: "https://idp.example.org",
					clientId: "opencode-enrollment",
					sessionCookie: "hf-chat",
				},
			})
		);
	if (opts.paired)
		writeFileSync(
			join(cfg, "credentials.json"),
			JSON.stringify({
				cerea_origin: opts.paired,
				issuer: "https://idp.example.org",
				client_id: "x",
				...(opts.credsExtra ?? {}),
			})
		);
	if (opts.mcp) writeFileSync(join(cfg, "mcp.json"), JSON.stringify(opts.mcp));
	const hiddenBin = join(root, "resources", "galopin", "galopin");
	const moved = opts.noGalopin && existsSync(hiddenBin);
	if (moved) renameSync(hiddenBin, `${hiddenBin}.away`);
	const env = {
		...process.env,
		HOME: homeDir,
		XDG_CONFIG_HOME: join(homeDir, ".config"),
		PATH: `${bin}:${process.env.PATH}`,
		CEREA_DESKTOP_TEST: "1",
		CEREA_DESKTOP_USER_DATA: userData,
	};
	delete env.GALOPIN_BIN;
	// A galopin that keeps the folder list in a file (the real one has no `files` commands yet).
	if (opts.folders) {
		const store = join(dir, "folders.json");
		writeFileSync(store, JSON.stringify(opts.folders));
		const fake = join(dir, "galopin-fake.mjs");
		writeFakeGalopin(fake, join(root, "resources", "galopin", "galopin"), store);
		env.GALOPIN_BIN = fake;
	}
	if (opts.testEnv) Object.assign(env, opts.testEnv);
	const electron = join(root, "node_modules", ".bin", "electron");
	const app = spawn(
		electron,
		[".", "--no-sandbox", "--disable-gpu", `--force-device-scale-factor=${SCALE}`],
		{ cwd: root, env, stdio: ["pipe", "pipe", "pipe"] }
	);
	let out = "";
	app.stdout.on("data", (b) => (out += b));
	app.stderr.on("data", () => {});
	const waitFor = async (re, ms = 30000) => {
		const t0 = Date.now();
		for (;;) {
			const m = re.exec(out);
			if (m) return m;
			if (Date.now() - t0 > ms) throw new Error(`${name}: timeout waiting for ${re}\n${out}`);
			await sleep(100);
		}
	};
	const hook = async (cmd, tag) => {
		const before = out.length;
		app.stdin.write(cmd + "\n");
		if (!tag) return;
		const re = new RegExp(`${tag} (.*)\\n`);
		const t0 = Date.now();
		for (;;) {
			const m = re.exec(out.slice(before));
			if (m) return JSON.parse(m[1]);
			if (Date.now() - t0 > 15000) throw new Error(`${name}: no ${tag} answer to ${cmd}`);
			await sleep(100);
		}
	};
	// Runs script text in the app's own page (the smoke's uieval hook).
	const ui = (js) => hook(`uieval ${js}`, "UIEVAL");
	const type = (id, value) =>
		ui(
			`const i = document.getElementById(${JSON.stringify(id)}); i.value = ${JSON.stringify(value)}; return 1`
		);
	const submit = (id) =>
		ui(`document.getElementById(${JSON.stringify(id)}).requestSubmit(); return 1`);
	// One screen: both sizes and both themes of whatever the app shows now.
	// The galopin card is drawn after the main process answers; wait for it, so no shot shows "Checking".
	const PANES = { browser: "browser", galopin: "galopin", profiles: "server" };
	const settled = async (screen) => {
		const want = PANES[screen.split("-")[0]];
		if (!want) return;
		for (let i = 0; i < 60; i++) {
			const st = await hook("state", "STATE");
			const shown = st.panel.open && st.panel.pane === want;
			const drawn =
				want !== "galopin" ||
				(await ui(
					`return !document.getElementById('pane-galopin').hidden && !/Checking/.test(document.getElementById('g-headline').textContent)`
				));
			if (shown && drawn) return;
			await sleep(250);
		}
		throw new Error(`${screen}: the ${want} pane never showed`);
	};
	const snap = async (screen) => {
		await settled(screen);
		for (const [w, h] of SIZES) {
			// A hidden window paints lazily: nudge the size so the shot is of the current page, not the last paint.
			await hook(`size ${w + 1} ${h + 1}`);
			await sleep(200);
			await hook(`size ${w} ${h}`);
			await sleep(700);
			for (const theme of THEMES) {
				await hook(`theme ${theme}`);
				await sleep(350);
				await hook(`screenshot ${join(outDir, `${screen}-${theme}-${w}x${h}.png`)}`, "SHOT");
			}
		}
		await hook("size 1440 900");
		await hook("theme light");
		console.log(`shot ${screen}`);
	};
	try {
		await waitFor(/CEREA_DESKTOP_READY (.*)\n/);
		await sleep(2500);
		await body({ hook, ui, type, submit, snap, sleep, dir, env });
	} finally {
		await hook("quit");
		await new Promise((r) => {
			app.once("exit", r);
			setTimeout(() => (app.kill("SIGKILL"), r()), 8000);
		});
		if (moved) renameSync(`${hiddenBin}.away`, hiddenBin);
	}
}
const until = async (read, ok, what, ms = 20000) => {
	const t0 = Date.now();
	for (;;) {
		const v = await read();
		if (ok(v)) return v;
		if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
		await sleep(150);
	}
};
const open = (hook, pane) => hook(`panelset ${JSON.stringify({ open: true, pane })}`);

// ---- first run ------------------------------------------------------------------------------
await session("first", {}, async ({ hook, type, submit, snap, sleep }) => {
	await snap("firstrun-empty");
	await type("setup-address", "127.0.0.1:1");
	await submit("setup-form");
	await sleep(1500);
	await snap("firstrun-error");
	await type("setup-address", addr(main));
	await submit("setup-form");
	await sleep(1500);
	await snap("firstrun-found");
	void hook;
});

// ---- the main window: the browser panel, Profiles, galopin not paired ------------------------
await session("main", { server: addr(main), serverName: "Acme Cerea" }, async (c) => {
	const { hook, ui, type, submit, snap, sleep } = c;
	await sleep(1500);
	await snap("window-chat");
	await open(hook, "browser");
	await sleep(800);
	// The one-time note about sites that block anonymous browsers shows until "Got it": shot once, then
	// dismissed so the other browser screens are of the usual panel.
	await ui(`return !document.getElementById('panel-note').hidden`).then((shown) => {
		if (!shown) throw new Error("the panel note is not shown on a fresh profile");
	});
	await snap("panel-note");
	await ui(`document.getElementById('panel-note-dismiss').click(); return 1`);
	await until(
		() => ui(`return document.getElementById('panel-note').hidden`),
		(hidden) => hidden === true,
		"the panel note to go away"
	);
	await sleep(400);
	await snap("browser-0-tabs");
	await hook(`usernav ${fx.base}/form`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.length >= 1,
		"one tab"
	);
	await sleep(1200);
	await snap("browser-1-tab");
	await hook(`usernav ${fx.base}/staff`);
	await hook(`usernav ${fx.other}/form`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.length >= 3,
		"three tabs"
	);
	await sleep(1200);
	await snap("browser-3-tabs");
	// "Clear data for this site": the inline confirmation under the toolbar, then Cancel.
	await ui(`document.getElementById('nav-clear').click(); return 1`);
	await until(
		() => ui(`return !document.getElementById('clear-confirm').hidden`),
		(shown) => shown === true,
		"the clear-data confirmation"
	);
	await sleep(300);
	await snap("browser-clear-confirm");
	await ui(`document.getElementById('clear-no').click(); return 1`);
	// A page whose renderer died: the empty frame says so and offers Reload. Then Reload, as a user would.
	await hook(`usernav ${fx.base}/title?t=crash-me`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.some((x) => x.url.includes("crash-me") && x.active),
		"the page to crash"
	);
	await sleep(1200);
	await hook("crashpage crash-me");
	await until(
		() => ui(`return !document.getElementById('page-stopped').hidden`),
		(shown) => shown === true,
		"the stopped-page state"
	);
	await sleep(600);
	await snap("page-stopped");
	await ui(`document.getElementById('page-reload').click(); return 1`);
	await until(
		() => hook("tabs", "TABS"),
		(t) => t.some((x) => x.url.includes("crash-me") && !x.fault),
		"the page to come back"
	);
	// close that tab again (its cross), so the screens after it have the same three tabs
	await ui(
		`document.querySelector('#tabs .tab-label[title*="crash-me"]').parentElement.querySelector('.tab-close').click(); return 1`
	);
	await until(
		() => hook("tabs", "TABS"),
		(t) => !t.some((x) => x.url.includes("crash-me")),
		"the tab to close"
	);
	// A task running through the browser (a sign of life on the bridge): "Browser working", the dot.
	await hook("control touch");
	await until(
		() => hook("state", "STATE"),
		(s) => s.panel.working,
		"working"
	);
	await sleep(500);
	await snap("browser-working");
	await hook("control user");
	await sleep(700);
	await snap("browser-takeover");
	await hook("control agent");
	await sleep(700);
	await snap("browser-handback");
	// Panel closed while a task runs (the toggle shows it).
	await hook(`panelset ${JSON.stringify({ open: false })}`);
	await sleep(500);
	await snap("window-working-panel-closed");
	// Wait out the task, so the next screens are idle.
	await until(
		() => hook("state", "STATE"),
		(s) => !s.panel.working,
		"idle",
		60000
	);

	// galopin, not paired (the default on a fresh computer): loading first, then the card
	await open(hook, "galopin");
	await snap("galopin-not-paired");
	await ui(`document.getElementById('g-pair-options').open = true; return 1`);
	await ui(`document.getElementById('p-agent').click(); return 1`);
	await sleep(400);
	await snap("galopin-pair-options");
	await ui(
		`document.getElementById('g-advanced').open = true; document.getElementById('g-showlog').click(); return 1`
	);
	await sleep(600);
	await snap("galopin-advanced-log");

	// Profiles: one, then a second; the switcher in the header
	await open(hook, "server");
	await sleep(500);
	await snap("profiles-one");
	await type("switch-address", "127.0.0.1:1");
	await submit("switch-form");
	await sleep(1500);
	await snap("profiles-add-error");
	await type("switch-address", addr(home));
	await submit("switch-form");
	await sleep(1500);
	await snap("profiles-add-found");
	await hook(`addprofile ${addr(home)}`, "PROFILES");
	await sleep(1500);
	await hook(`addprofile ${addr(chat)}`, "PROFILES");
	await sleep(1500);
	// adding a profile switches to it, and the switch closes the panel: open Profiles again
	await open(hook, "server");
	await sleep(800);
	await snap("profiles-three");
	await hook(`panelset ${JSON.stringify({ open: false })}`);
	await sleep(500);
	await snap("window-profile-switcher");
});

// ---- Back to chat -----------------------------------------------------------------------------
await session(
	"chat",
	{ server: addr(chat), path: "/chat", serverName: "Chat-path Cerea" },
	async (c) => {
		await until(
			() => c.hook("state", "STATE"),
			(s) => s.cereaAway,
			"the view leaves the chat"
		);
		await c.sleep(800);
		await c.snap("window-back-to-chat");
	}
);

// ---- galopin states ---------------------------------------------------------------------------
const MCP = {
	mcpServers: {
		"cerea-playwright": { command: "x" },
		files: { command: "y" },
		notes: { command: "z" },
	},
};
// The same without a browser entry: the app sets its own up when the computer is paired.
const MCP_PLAIN = { mcpServers: { files: { command: "y" }, notes: { command: "z" } } };
const FOLDERS = [
	{ path: "/home/ada/Documents", write: false },
	{ path: "/home/ada/Projects/notes", write: true },
	{ path: "/mnt/usb-drive/photos", write: false },
];
const TOOLS = ["opencode", "claude"];
// Waits until the app has set its own browser up (the row turns into a check).
const browserReady = (c) =>
	until(
		() => c.hook("galopininfo", "GINFO"),
		(i) => i.browser.owner === "app",
		"the app's browser to be set up",
		40000
	);
const galopin = (c) => open(c.hook, "galopin");
await session(
	"g-notinstalled",
	{ server: addr(main), serverName: "Acme Cerea", noGalopin: true },
	async (c) => {
		await galopin(c);
		await c.sleep(1200);
		await c.snap("galopin-not-installed");
	}
);
await session(
	"g-other",
	{
		server: addr(main),
		serverName: "Acme Cerea",
		paired: "https://elsewhere.example.org",
		tools: TOOLS,
	},
	async (c) => {
		await galopin(c);
		await c.sleep(1200);
		await c.snap("galopin-paired-elsewhere");
	}
);
await session(
	"g-stopped",
	{ server: addr(main), serverName: "Acme Cerea", paired: addr(main), mcp: MCP, tools: TOOLS },
	async (c) => {
		await galopin(c);
		await c.sleep(1200);
		await c.snap("galopin-stopped");
	}
);
await session(
	"g-running",
	{
		server: addr(main),
		serverName: "Acme Cerea",
		paired: addr(main),
		credsExtra: { mode: "connectors" },
		mcp: MCP_PLAIN,
		// a stand-in galopin whose `run` stays up, so the card really reads Connected
		folders: FOLDERS,
		tools: TOOLS,
	},
	async (c) => {
		await browserReady(c);
		await galopin(c);
		await c.sleep(1000);
		await c.ui(`document.getElementById('g-primary').click(); return 1`);
		await c.sleep(4000);
		const info = await c.hook("galopininfo", "GINFO");
		console.log(`g-running: running=${info.running} signIn=${info.signIn}`);
		await c.ui(
			`document.getElementById('g-advanced').open = true; document.getElementById('g-showlog').click(); return 1`
		);
		await c.sleep(800);
		await c.snap(info.signIn === "expired" ? "galopin-signin-expired" : "galopin-running");
	}
);
// This computer, connectors only (what the desktop app pairs by default): the capability list.
const CONN = { credsExtra: { mode: "connectors" } };
const base = { server: addr(main), serverName: "Acme Cerea", paired: addr(main), tools: TOOLS };
await session("g-connectors", { ...base, ...CONN, mcp: MCP_PLAIN, folders: FOLDERS }, async (c) => {
	await browserReady(c);
	await galopin(c);
	await c.sleep(1500);
	await c.snap("galopin-connectors-only");
});
await session("g-nofolders", { ...base, ...CONN, mcp: MCP_PLAIN, folders: [] }, async (c) => {
	await browserReady(c);
	await galopin(c);
	await c.sleep(1500);
	await c.snap("galopin-no-folders");
});
await session("g-addagents", { ...base, ...CONN, mcp: MCP_PLAIN, folders: [] }, async (c) => {
	await browserReady(c);
	await galopin(c);
	await c.sleep(1200);
	await c.ui(
		`[...document.querySelectorAll('#g-caps button')].find(b => b.textContent === 'Add coding agents').click(); return 1`
	);
	await c.sleep(600);
	await c.snap("galopin-add-agents");
});
await session("g-oldgalopin", { ...base, ...CONN, mcp: MCP_PLAIN }, async (c) => {
	// The real galopin has no `files` commands yet: the section says the app needs updating.
	await browserReady(c);
	await galopin(c);
	await c.sleep(1500);
	await c.snap("galopin-needs-update");
});
account.agents = false;
await session("g-noagents", { ...base, ...CONN, mcp: MCP_PLAIN, folders: [] }, async (c) => {
	await browserReady(c);
	await galopin(c);
	await c.sleep(1500);
	await c.snap("galopin-no-agents-account");
});
account.agents = true;
await session(
	"g-other-browser",
	{
		...base,
		...CONN,
		mcp: {
			mcpServers: {
				"cerea-playwright": {
					command: "node",
					args: ["browser", "mcp-launch", "--connect-file", "/x/cdp-endpoint"],
				},
			},
		},
		folders: [],
	},
	async (c) => {
		await galopin(c);
		await c.sleep(2500);
		await c.snap("galopin-other-browser");
	}
);
account.devices = [{ name: hostname(), status: "pending" }];
await session(
	"g-agents-pending",
	{ ...base, credsExtra: { engine: "goose" }, mcp: MCP_PLAIN, folders: FOLDERS },
	async (c) => {
		await browserReady(c);
		await galopin(c);
		await c.sleep(1800);
		await c.snap("galopin-agents-pending");
	}
);
account.devices = [];
await session(
	"g-otherrunning",
	{ server: addr(main), serverName: "Acme Cerea", paired: addr(main), mcp: MCP, tools: TOOLS },
	async (c) => {
		// A stand-in named galopin that runs `run`: the scan reads the process list, not the binary.
		const d = join(c.dir, "other-galopin");
		mkdirSync(d, { recursive: true });
		const bin = join(d, "galopin");
		writeFileSync(bin, "setInterval(() => {}, 1000);\n");
		const other = spawn(process.execPath, [bin, "run"], { stdio: "ignore" });
		try {
			await sleep(1000);
			await galopin(c);
			await c.sleep(1500);
			await c.snap("galopin-other-running");
		} finally {
			other.kill("SIGKILL");
		}
	}
);

await fx.close();
for (const s of [main, home, chat]) s.close();
rmSync(tmpRoot, { recursive: true, force: true });
console.log(`done: ${outDir}`);
process.exit(0);
