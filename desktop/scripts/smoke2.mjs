// Second smoke test: the layout of the window (first run at the smallest size, the divider, the three
// tabs of the side area) and what has to survive a restart. Run under xvfb: `npm run smoke`.
//
//   SMOKE_SHOTS  where screenshots go (default /var/tmp/desktop2-tmp), device scale factor 1
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeGalopin } from "./fakeGalopin.mjs";

const root = join(import.meta.dirname, "..");
const SHOTS = process.env.SMOKE_SHOTS ?? "/var/tmp/desktop2-tmp";
mkdirSync(SHOTS, { recursive: true });
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cerea-desktop-smoke2-"));

// What the fake server says about the account (the app reads it for the "Coding agents" row).
let agentsAllowed = true;
const fake = http.createServer((req, res) => {
	const send = (t, b) => (res.setHeader("content-type", t), res.end(b));
	if (req.url === "/api/v2/feature-flags")
		return send("application/json", JSON.stringify({ json: { codeAgentsEnabled: agentsAllowed } }));
	if (req.url === "/galopin/enroll.json")
		send(
			"application/json",
			JSON.stringify({
				issuer: "https://idp.example.org",
				gateway: "https://llm.example.org",
				clientId: "opencode-enrollment",
			})
		);
	else if (req.url === "/manifest.webmanifest")
		send("application/manifest+json", JSON.stringify({ name: "Smoke Cerea", icons: [] }));
	else
		send(
			"text/html",
			"<!doctype html><title>Smoke Cerea page</title><h1>Hello from the fake Cerea</h1>"
		);
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const address = `http://127.0.0.1:${fake.address().port}`;

function launch(userData, env = {}) {
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const child = spawn(
		join(root, "node_modules", ".bin", "electron"),
		[".", "--no-sandbox", "--disable-gpu", "--force-device-scale-factor=1"],
		{
			cwd: root,
			env: {
				...process.env,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				CEREA_DESKTOP_TEST: "1",
				CEREA_DESKTOP_USER_DATA: userData,
				...env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		}
	);
	let out = "";
	child.stdout.on("data", (b) => (out += b));
	child.stderr.on("data", () => {});
	const exited = new Promise((r) => child.once("exit", r));
	const ready = (async () => {
		for (let i = 0; i < 200; i++) {
			if (/CEREA_DESKTOP_READY/.test(out)) return;
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error(`the app did not start\n${out}`);
	})();
	async function hook(cmd, tag) {
		const before = out.length;
		child.stdin.write(cmd + "\n");
		if (!tag) return;
		const re = new RegExp(`${tag} (.*)\\n`);
		for (let i = 0; i < 150; i++) {
			const m = re.exec(out.slice(before));
			if (m) return JSON.parse(m[1]);
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error(`no ${tag} answer`);
	}
	const stop = () =>
		new Promise((resolve) => {
			child.once("exit", resolve);
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 8000).unref();
		});
	return { ready, hook, stop, exited };
}
const step = (s) => console.log(`ok  ${s}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed;
try {
	// ---- 1. first run, at the smallest window size: nothing clipped, no panel
	{
		const app = launch(join(tmp, "ud-first"));
		await app.ready;
		await app.hook("size 900 560");
		await wait(600);
		let p = await app.hook("panel", "PANEL");
		assert.equal(p.open, false, "no panel on the first-run screen");
		assert.equal(p.cerea, null, "no Cerea view before a server is chosen");
		await app.hook(
			`uieval document.getElementById('setup-address').value = ${JSON.stringify(address)}; document.getElementById('setup-form').requestSubmit(); await new Promise(r => setTimeout(r, 1500)); return 1`,
			"UIEVAL"
		);
		await app.hook("panelset " + JSON.stringify({ open: true }));
		await wait(300);
		p = await app.hook("panel", "PANEL");
		assert.equal(p.open, false, "the panel cannot be opened before a server is chosen");
		const m = await app.hook("uimetrics", "UIMETRICS");
		assert.equal(m.side.hidden, true);
		assert.equal(m.setup.hidden, false);
		assert.equal(m.win.w, 900);
		assert.ok(
			m.setupScroll.sw <= m.setupScroll.cw,
			"the first-run screen is not wider than the window"
		);
		assert.ok(
			m.use && m.use.x >= 0 && m.use.x + m.use.w <= 900,
			`the "Use this server" button is inside the window (${JSON.stringify(m.use)})`
		);
		assert.ok(m.use.y + m.use.h <= 560, "and above the bottom edge, or the screen scrolls");
		await app.hook(`screenshot ${join(SHOTS, "first-run-900x560.png")}`, "SHOT");
		step("first run at 900x560: no panel, nothing clipped (first-run-900x560.png)");
		await app.stop();
	}

	// ---- 2. the divider, the tabs, and a restart
	const ud = join(tmp, "ud-main");
	mkdirSync(ud, { recursive: true });
	writeFileSync(
		join(ud, "config.json"),
		JSON.stringify({ server: { address, origin: address, name: "Smoke Cerea" } })
	);
	let draggedTo;
	{
		// shown, so that the window can hold keyboard focus (a hidden window has none)
		const app = launch(ud, { CEREA_DESKTOP_SHOW: "1" });
		await app.ready;
		await wait(2000);
		let p = await app.hook("panel", "PANEL");
		assert.equal(p.open, false, "closed at start");
		await app.hook("panelset " + JSON.stringify({ open: true, pane: "browser" }));
		await wait(500);
		p = await app.hook("panel", "PANEL");
		const startWidth = p.panelRect.width;
		assert.equal(startWidth, 440);
		let m = await app.hook("uimetrics", "UIMETRICS");
		assert.ok(m.handle.w >= 6, "the divider's hit area is at least 6 px");
		const hx = m.handle.x + 3;

		// drag it left by 120: the HTML panel and the Cerea view change together
		await app.hook(`mouse mouseDown ${hx} 300 1`);
		await app.hook(`mouse mouseMove ${hx - 60} 300`);
		await app.hook(`mouse mouseMove ${hx - 120} 300`);
		await wait(400);
		await app.hook(`mouse mouseUp ${hx - 120} 300`);
		await wait(400);
		p = await app.hook("panel", "PANEL");
		m = await app.hook("uimetrics", "UIMETRICS");
		draggedTo = p.panelRect.width;
		assert.equal(draggedTo, startWidth + 120, "dragging left widens the panel");
		assert.equal(
			p.cerea.width,
			p.content.width - draggedTo,
			"the Cerea view narrowed by the same amount"
		);
		assert.ok(
			Math.abs(m.side.w - draggedTo) <= 1 && Math.abs(m.side.x - p.panelRect.x) <= 1,
			"the HTML panel is where the layout says"
		);
		step(
			`dragging the divider moves the panel and the Cerea view together (${startWidth} -> ${draggedTo})`
		);

		// keyboard, double-click, limits
		await app.hook("uieval document.getElementById('side-handle').focus(); return 1", "UIEVAL");
		await app.hook("keydown Left");
		await wait(300);
		p = await app.hook("panel", "PANEL");
		assert.equal(p.panelRect.width, draggedTo + 20, "the left arrow widens it by 20");
		await app.hook("keydown Right");
		await wait(300);
		await app.hook(`mouse mouseDown ${hx - 120} 300 2`);
		await app.hook(`mouse mouseUp ${hx - 120} 300 2`);
		await app.hook(
			"uieval document.getElementById('side-handle').dispatchEvent(new MouseEvent('dblclick')); return 1",
			"UIEVAL"
		);
		await wait(400);
		p = await app.hook("panel", "PANEL");
		assert.equal(p.panelRect.width, 440, "double-click resets to the default width");
		await app.hook("panelset " + JSON.stringify({ width: draggedTo }));
		await wait(300);
		step("arrow keys resize, double-click resets");

		// the three tabs of the side area: only the active one is visible; the browser's view never covers the others
		await app.hook(`usernav ${address}/`);
		await wait(1500);
		p = await app.hook("panel", "PANEL");
		assert.ok(p.views.length >= 1, "a page in the browser");
		assert.ok(
			p.views.some((v) => v.visible && v.bounds.width > 0),
			"the browser tab shows its page"
		);
		const v = p.views.find((x) => x.visible);
		assert.ok(
			v.bounds.x >= p.panelRect.x &&
				v.bounds.x + v.bounds.width <= p.panelRect.x + p.panelRect.width,
			"inside the panel"
		);
		await app.hook(`screenshot ${join(SHOTS, "tab-browser-open.png")}`, "SHOT");

		// a hidden page must not keep the keyboard: focus in a page, hide the panel, focus is the chat's
		await app.hook("focuspage");
		await wait(300);
		p = await app.hook("panel", "PANEL");
		assert.ok(
			p.focus.pages.length >= 1,
			"a page of the browser holds focus while the panel shows it"
		);
		await app.hook("panelset " + JSON.stringify({ open: false }));
		await wait(500);
		p = await app.hook("panel", "PANEL");
		assert.deepEqual(p.focus.pages, [], "hiding the panel took the keyboard from the page");
		assert.equal(p.focus.cerea, true, "and gave it to the chat");
		await app.hook("pagefocusjs"); // a hidden page calling window.focus()
		await wait(500);
		p = await app.hook("panel", "PANEL");
		assert.deepEqual(p.focus.pages, [], "a hidden page cannot take focus back");
		assert.equal(p.focus.cerea, true);
		await app.hook("panelset " + JSON.stringify({ open: true, pane: "browser" }));
		await wait(400);
		step(
			"hiding the panel moves keyboard focus to the chat, and a hidden page cannot take it back"
		);
		for (const pane of ["galopin", "server"]) {
			await app.hook("panelset " + JSON.stringify({ open: true, pane }));
			await wait(600);
			p = await app.hook("panel", "PANEL");
			assert.equal(p.pane, pane);
			for (const view of p.views) {
				assert.equal(view.visible, false, `the browser's view is hidden on the ${pane} tab`);
				assert.equal(view.bounds.width * view.bounds.height, 0, "and takes no room");
			}
			m = await app.hook("uimetrics", "UIMETRICS");
			assert.equal(m.side.hidden, false);
			if (pane === "galopin") {
				await wait(800);
				const t = await app.hook(
					"uieval return { upgrade: !!document.getElementById('g-upgrade'), version: document.getElementById('g-version').textContent }",
					"UIEVAL"
				);
				assert.equal(t.upgrade, false, "there is no Upgrade button: galopin updates with the app");
				assert.match(t.version, /galopin updates with the app \(/);
			}
			await app.hook(`screenshot ${join(SHOTS, `tab-${pane}-open.png`)}`, "SHOT");
		}
		await app.hook("panelset " + JSON.stringify({ open: false }));
		await wait(400);
		p = await app.hook("panel", "PANEL");
		assert.ok(
			p.views.every((x) => !x.visible),
			"closed: no browser view shows"
		);
		await app.hook(`screenshot ${join(SHOTS, "panel-closed-2.png")}`, "SHOT");
		step(
			"browser, galopin and Profiles are separate views of one side area: only the active one shows; screenshots tab-*.png"
		);
		await app.stop(); // before-quit writes the width
	}
	{
		const app = launch(ud);
		await app.ready;
		await wait(1500);
		let p = await app.hook("panel", "PANEL");
		assert.equal(p.open, false, "a fresh start is closed");
		await app.hook("panelset " + JSON.stringify({ open: true }));
		await wait(300);
		p = await app.hook("panel", "PANEL");
		assert.equal(p.panelRect.width, draggedTo, "the dragged width survived the restart");
		step("the width survives a restart; a fresh start is closed");
		await app.stop();
	}

	// ---- 3. a pairing made for another server is not this profile's
	{
		const ud3 = join(tmp, "ud-pair");
		mkdirSync(ud3, { recursive: true });
		writeFileSync(
			join(ud3, "config.json"),
			JSON.stringify({
				server: { address, origin: address, name: "Smoke Cerea", idp: "https://idp.example.org" },
			})
		);
		const home = join(tmp, "home");
		const def = join(home, ".config", "galopin");
		mkdirSync(def, { recursive: true });
		const creds = join(def, "credentials.json");
		writeFileSync(
			creds,
			JSON.stringify({
				cerea_origin: "https://chat-dev.other.example/chat",
				issuer: "https://auth.other.example",
			})
		);
		const before = readFileSync(creds, "utf8");
		const app = launch(ud3);
		await app.ready;
		await wait(1500);
		const info = await app.hook("galopininfo", "GINFO");
		assert.equal(info.pairing, "none", "another server's pairing is not this profile's");
		await wait(1500);
		const cfg = JSON.parse(readFileSync(join(ud3, "config.json"), "utf8"));
		assert.equal(
			cfg.profiles[0].defaultGalopin,
			false,
			"the profile gave up galopin's default directory"
		);
		assert.equal(
			cfg.profiles[0].server.clientId,
			"opencode-enrollment",
			"an older profile was probed at start for its client id"
		);
		assert.equal(cfg.profiles[0].server.issuer, "https://idp.example.org");
		assert.equal(readFileSync(creds, "utf8"), before, "the other pairing is untouched");
		await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
		await wait(1200);
		const txt = await app.hook(
			"uieval return document.getElementById('g-headline').textContent",
			"UIEVAL"
		);
		assert.match(txt, /Not paired with Smoke Cerea/);
		await app.hook(`screenshot ${join(SHOTS, "galopin-not-paired.png")}`, "SHOT");
		step(
			"a pairing for another server is not used, not overwritten, and the card says Not paired (galopin-not-paired.png)"
		);
		await app.stop();
	}

	// ---- 4. This computer: what a connectors-only pairing gives, the browser, and the shared folders
	{
		const home4 = join(tmp, "home4");
		const cfg4 = join(home4, ".config", "galopin");
		mkdirSync(cfg4, { recursive: true });
		const creds4 = join(cfg4, "credentials.json");
		writeFileSync(
			creds4,
			JSON.stringify({
				cerea_origin: address,
				issuer: "https://idp.example.org",
				client_id: "opencode-enrollment",
				mode: "connectors",
			})
		);
		const mcp4 = join(cfg4, "mcp.json");
		// The browser of another app install, by its own connect file.
		const elsewhere = {
			command: "node",
			args: ["browser", "mcp-launch", "--connect-file", "/somewhere/cdp-endpoint"],
		};
		writeFileSync(
			mcp4,
			JSON.stringify({ mcpServers: { notes: {}, "cerea-playwright": elsewhere } })
		);
		// A galopin that answers the files commands from a file, and the real one for everything else.
		const realGalopin = join(root, "resources", "galopin", "galopin");
		const store = join(tmp, "files.json");
		writeFileSync(store, JSON.stringify([]));
		const fakeGalopin = join(tmp, "fake-galopin.mjs");
		writeFakeGalopin(fakeGalopin, realGalopin, store);
		const shared = join(tmp, "shared-docs");
		mkdirSync(shared, { recursive: true });
		const ud4 = join(tmp, "ud-computer");
		mkdirSync(ud4, { recursive: true });
		writeFileSync(
			join(ud4, "config.json"),
			JSON.stringify({
				server: { address, origin: address, name: "Smoke Cerea", idp: "https://idp.example.org" },
			})
		);
		const env4 = {
			HOME: home4,
			XDG_CONFIG_HOME: join(home4, ".config"),
			GALOPIN_BIN: fakeGalopin,
			CEREA_DESKTOP_TEST_PICK: shared,
		};
		const read = (app, js) => app.hook(`uieval ${js}`, "UIEVAL");
		const rows = (app) =>
			read(
				app,
				"return [...document.querySelectorAll('#g-caps li')].map(li => ({ text: li.textContent.replace(/^[\\u2713\\u2717]/, '').replace(/\\s+/g, ' ').trim(), button: li.querySelector('button')?.textContent ?? null }))"
			);
		const open = async (app) => {
			await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
			for (let i = 0; i < 40; i++) {
				// the folder list comes after the other rows
				if ((await rows(app)).some((x) => x.text.startsWith("Folders"))) return;
				await wait(250);
			}
			throw new Error("the capability list never showed");
		};

		// 4a. another install's browser is kept when the user says no, and the row says so
		{
			const app = launch(ud4, env4);
			await app.ready;
			await wait(2500);
			await open(app);
			const r = await rows(app);
			const by = (t) => r.find((x) => x.text.startsWith(t));
			assert.equal(by("Connectors").button, "Edit connectors\u2026", JSON.stringify(r));
			assert.match(by("Coding agents").text, /Not added/);
			assert.equal(by("Coding agents").button, "Add coding agents");
			assert.match(by("Browser").text, /another app profile or install/);
			assert.equal(by("Browser").button, "Use this app's browser");
			assert.match(by("Folders").text, /No folders shared yet/);
			assert.deepEqual(
				JSON.parse(readFileSync(mcp4, "utf8")).mcpServers["cerea-playwright"].args,
				elsewhere.args,
				"the other browser was not replaced without a yes"
			);
			const hidden = await read(app, "return document.getElementById('g-tools').hidden");
			assert.equal(hidden, true, "no coding tools on a connectors-only pairing");
			const noSetup = await read(app, "return !document.getElementById('g-browser')");
			assert.equal(noSetup, true, "there is no Set up browser button");
			const info = await app.hook("galopininfo", "GINFO");
			assert.equal(info.mode, "connectors");
			assert.equal(info.codeAgents, "allowed");
			assert.equal(info.browser.owner, "other");
			await app.hook(`screenshot ${join(SHOTS, "this-computer-connectors.png")}`, "SHOT");
			step(
				"a connectors-only pairing lists its capabilities; another install's browser is kept without a yes"
			);

			// 4b. shared folders: add, allow changes, remove
			await read(
				app,
				"[...document.querySelectorAll('#g-folders button')].find(b => /Add folder/.test(b.textContent)).click(); return 1"
			);
			for (let i = 0; i < 40 && !JSON.parse(readFileSync(store, "utf8")).length; i++)
				await wait(250);
			assert.deepEqual(JSON.parse(readFileSync(store, "utf8")), [{ path: shared, write: false }]);
			await wait(600);
			await read(
				app,
				"document.getElementById('g-folders-list').querySelector('input[type=checkbox]').click(); return 1"
			);
			for (let i = 0; i < 40 && !JSON.parse(readFileSync(store, "utf8"))[0]?.write; i++)
				await wait(250);
			assert.equal(
				JSON.parse(readFileSync(store, "utf8"))[0].write,
				true,
				"Allow changes reached galopin"
			);
			await wait(600);
			await app.hook(`screenshot ${join(SHOTS, "this-computer-folders.png")}`, "SHOT");
			await read(
				app,
				"[...document.querySelectorAll('#g-folders-list button')].find(b => b.textContent === 'Remove').click(); return 1"
			);
			for (let i = 0; i < 40 && JSON.parse(readFileSync(store, "utf8")).length; i++)
				await wait(250);
			assert.deepEqual(JSON.parse(readFileSync(store, "utf8")), []);
			step("shared folders: add (picker), Allow changes and Remove reach galopin");
			await app.stop();
		}

		// 4c. a yes replaces the other browser with this app's; the row is then a check
		{
			const app = launch(ud4, { ...env4, CEREA_DESKTOP_TEST_CONFIRM: "1" });
			await app.ready;
			let owner = "";
			for (let i = 0; i < 60 && owner !== "app"; i++) {
				await wait(500);
				owner = (await app.hook("galopininfo", "GINFO")).browser.owner;
			}
			const entry = JSON.parse(readFileSync(mcp4, "utf8")).mcpServers["cerea-playwright"];
			assert.equal(
				owner,
				"app",
				`the app's browser replaced the other one: ${JSON.stringify(entry)}`
			);
			assert.ok(entry.args.includes("--connect-file"));
			await open(app);
			assert.match(
				(await rows(app)).find((x) => x.text.startsWith("Browser")).text,
				/This app's browser/
			);
			step("after a yes the app's browser drives this profile's panel, and the row is a check");
			await app.stop();
		}

		// 4c1. a server the user wrote under the browser's name is kept without a yes
		{
			const mine = { command: "node", args: ["/somewhere/mine.js"] };
			writeFileSync(mcp4, JSON.stringify({ mcpServers: { notes: {}, "cerea-playwright": mine } }));
			const app = launch(ud4, env4);
			await app.ready;
			await wait(2500);
			await open(app);
			const row = (await rows(app)).find((x) => x.text.startsWith("Browser"));
			assert.match(row.text, /Your own cerea-playwright entry/);
			assert.equal(row.button, "Use this app's browser");
			assert.deepEqual(JSON.parse(readFileSync(mcp4, "utf8")).mcpServers["cerea-playwright"], mine);
			step("a server written by hand under the browser's name is kept without a yes");
			await app.stop();
		}

		// 4c2. a browser an older galopin ran by itself is replaced with no question
		{
			writeFileSync(
				mcp4,
				JSON.stringify({
					mcpServers: {
						notes: {},
						"cerea-playwright": {
							command: "node",
							args: [
								"/somewhere/cli.js",
								"--user-data-dir",
								join(cfg4, "browser", "playwright-profile"),
							],
						},
						// galopin removes only what it says it wrote
						"cerea-browser": {
							command: "node",
							args: ["/somewhere/runtime.mjs"],
							description: "Browser (managed by 'galopin browser')",
						},
					},
				})
			);
			const app = launch(ud4, env4);
			await app.ready;
			let owner = "";
			for (let i = 0; i < 60 && owner !== "app"; i++) {
				await wait(500);
				owner = (await app.hook("galopininfo", "GINFO")).browser.owner;
			}
			const servers = JSON.parse(readFileSync(mcp4, "utf8")).mcpServers;
			assert.equal(
				owner,
				"app",
				`the app's browser replaced the standalone one: ${JSON.stringify(servers)} ${JSON.stringify(await app.hook("applog", "APPLOG"))}`
			);
			assert.ok(!servers["cerea-browser"], "the retired entry is gone");
			assert.ok(servers["cerea-playwright"].args.includes("--connect-file"));
			step("a standalone browser of an older galopin is replaced by the app's with no question");
			await app.stop();
		}

		// 4d. an account that may not use coding agents is told so, with no button
		{
			agentsAllowed = false;
			const app = launch(ud4, env4);
			await app.ready;
			await wait(1500);
			await open(app);
			const row = (await rows(app)).find((x) => x.text.startsWith("Coding agents"));
			assert.match(row.text, /Not available on your account/);
			assert.equal(row.button, null);
			await app.hook(`screenshot ${join(SHOTS, "this-computer-no-agents.png")}`, "SHOT");
			step("an account without coding agents reads Not available on your account, with no button");
			await app.stop();
			agentsAllowed = true;
		}

		// 4e. a coding-agent pairing shows its engine and the coding tools; a goose that is not there
		// is said so, and installed from the row
		{
			writeFileSync(
				creds4,
				JSON.stringify({
					cerea_origin: address,
					issuer: "https://idp.example.org",
					client_id: "opencode-enrollment",
					engine: "goose",
				})
			);
			const app = launch(ud4, { ...env4, FAKE_ENGINE_DELAY_MS: "3000" });
			await app.ready;
			await wait(1500);
			await open(app);
			const agents = async () => (await rows(app)).find((x) => x.text.startsWith("Coding agents"));
			let row = await agents();
			assert.match(row.text, /goose is not installed/);
			assert.equal(row.button, "Install goose");
			await read(
				app,
				"[...document.querySelectorAll('#g-caps button')].find((b) => b.textContent === 'Install goose').click(); return 1"
			);
			for (let i = 0; i < 20 && !/Installing goose/.test(row.text); i++) {
				await wait(150);
				row = await agents();
			}
			assert.match(row.text, /Installing goose/, "the row says so while it installs");
			assert.equal(row.button, null);
			for (let i = 0; i < 40 && !/On, with goose/.test(row.text); i++) {
				await wait(250);
				row = await agents();
			}
			assert.match(row.text, /On, with goose/);
			assert.equal(row.button, null);
			assert.equal(await read(app, "return document.getElementById('g-tools').hidden"), false);
			await app.hook(`screenshot ${join(SHOTS, "this-computer-agents.png")}`, "SHOT");
			step("a missing engine is installed from its row; then the row names it and the tools show");
			await app.stop();
		}
		assert.ok(existsSync(mcp4));
	}

	// ---- 4f. while goose or Vibe installs: the card says so, offers Stop, takes no second pairing, and
	// Stop, a profile switch and quit end the install with no dialog
	{
		const realGalopin = join(root, "resources", "galopin", "galopin");
		const store = join(tmp, "files6.json");
		writeFileSync(store, JSON.stringify([]));
		const fakeGalopin = join(tmp, "fake-galopin-6.mjs");
		writeFakeGalopin(fakeGalopin, realGalopin, store);
		const second = http.createServer(fake.listeners("request")[0]);
		await new Promise((r) => second.listen(0, "127.0.0.1", r));
		const setup = (name, creds) => {
			const home = join(tmp, `home-${name}`);
			const dir = join(home, ".config", "galopin");
			mkdirSync(dir, { recursive: true });
			if (creds) writeFileSync(join(dir, "credentials.json"), JSON.stringify(creds));
			const ud = join(tmp, `ud-${name}`);
			mkdirSync(ud, { recursive: true });
			writeFileSync(
				join(ud, "config.json"),
				JSON.stringify({
					server: {
						address,
						origin: address,
						name: "Smoke Cerea",
						idp: "https://idp.example.org",
					},
				})
			);
			return {
				ud,
				creds: join(dir, "credentials.json"),
				pid: () => Number(readFileSync(join(ud, "bin", "engine.pid"), "utf8")),
				env: {
					HOME: home,
					XDG_CONFIG_HOME: join(home, ".config"),
					GALOPIN_BIN: fakeGalopin,
					CEREA_DESKTOP_TEST_CONFIRM: "1",
					FAKE_GALOPIN_BROWSER_OK: "1",
					// far longer than any step here waits: only ending it lets a step pass
					FAKE_ENGINE_DELAY_MS: "120000",
				},
			};
		};
		const alive = (pid) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		const read = (app, js) => app.hook(`uieval ${js}`, "UIEVAL");
		const card = (app) =>
			read(
				app,
				"const b = document.getElementById('g-primary'); return { headline: document.getElementById('g-headline').textContent, button: b.hidden ? null : b.textContent, disabled: b.disabled, options: !document.getElementById('g-pair-options').hidden }"
			);
		const until = async (what, fn) => {
			for (let i = 0; i < 60; i++) {
				if (await fn()) return;
				await wait(200);
			}
			throw new Error(`timed out waiting for ${what}`);
		};
		const silent = async (app) =>
			assert.deepEqual((await app.hook("dialogs", "DIALOGS")).asked, [], "no dialog");
		const pairVibe = (app) =>
			read(
				app,
				"const a = document.getElementById('p-agent'); if (!a.checked) a.click(); document.getElementById('p-engine').value = 'vibe'; document.getElementById('g-primary').click(); return 1"
			);
		const preparing = (app, headline) =>
			until(headline, async () => {
				const c = await card(app);
				return c.headline === headline && c.button === "Stop" && !c.disabled;
			});

		{
			const s = setup("first-pairing");
			const app = launch(s.ud, s.env);
			await app.ready;
			await wait(1500);
			await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
			await until("the unpaired card", async () => (await card(app)).options);

			await pairVibe(app);
			await preparing(app, "Getting Vibe ready");
			assert.equal((await card(app)).options, false, "no pairing options while it installs");
			const again = await read(
				app,
				"return window.cerea.call('galopin:pair', { agent: true, engine: 'vibe' }).then(() => 'accepted', (e) => e.message)"
			);
			assert.match(again, /already being set up/);
			await app.hook(`screenshot ${join(SHOTS, "this-computer-installing.png")}`, "SHOT");
			let pid = s.pid();
			await read(app, "document.getElementById('g-primary').click(); return 1");
			await until("the card to be unpaired again", async () => {
				const c = await card(app);
				return c.button === "Pair this computer" && !c.disabled;
			});
			await until("the install to be gone", () => !alive(pid));
			assert.ok(!existsSync(s.creds), "nothing was enrolled");
			await silent(app);
			step(
				"a first pairing shows the install with Stop and takes no second Pair; Stop ends it, silently"
			);

			await pairVibe(app);
			await preparing(app, "Getting Vibe ready");
			pid = s.pid();
			const other = `http://127.0.0.1:${second.address().port}`;
			const profiles = await app.hook(`addprofile ${other}`, "PROFILES");
			assert.equal(profiles.length, 2, JSON.stringify(profiles));
			await until("the install to be gone after the switch", () => !alive(pid));
			await silent(app);
			step("a profile switch ends the install, silently");

			// the new profile's panel starts closed
			await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
			await wait(600);
			await until("the new profile's card", async () => {
				const c = await card(app);
				return c.button === "Pair this computer" && !c.disabled;
			});
			await pairVibe(app);
			await preparing(app, "Getting Vibe ready");
			pid = s.pid();
			await app.hook("quit");
			const gone = await Promise.race([
				app.exited.then(() => true),
				wait(10_000).then(() => false),
			]);
			assert.ok(gone, "the app quits without waiting for the install");
			await until("the install to be gone after quit", () => !alive(pid));
			step("quit ends the install");
		}

		{
			const s = setup("add-agents", {
				cerea_origin: address,
				issuer: "https://idp.example.org",
				client_id: "opencode-enrollment",
				mode: "connectors",
			});
			const app = launch(s.ud, s.env);
			await app.ready;
			await wait(2500);
			await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
			const addButton = () =>
				read(
					app,
					"const b = [...document.querySelectorAll('#g-caps button')].find((x) => x.textContent === 'Add coding agents'); return b ? { disabled: b.disabled } : null"
				);
			await until("the row", async () => !!(await addButton()));
			// past the folder list's few seconds of age: it is asked again, and has to wait for the install
			await wait(6000);
			await read(
				app,
				"[...document.querySelectorAll('#g-caps button')].find((x) => x.textContent === 'Add coding agents').click(); document.getElementById('p-engine').value = 'goose'; document.getElementById('g-add-agents-go').click(); return 1"
			);
			await preparing(app, "Connecting to Smoke Cerea");
			assert.deepEqual(await addButton(), { disabled: true });
			const pid = s.pid();
			await read(app, "document.getElementById('g-primary').click(); return 1");
			await until("the install to be gone", () => !alive(pid));
			await until("the row to offer it again", async () => (await addButton())?.disabled === false);
			assert.equal(JSON.parse(readFileSync(s.creds, "utf8")).mode, "connectors");
			await silent(app);
			step("adding coding agents shows the install; Stop ends it and leaves the pairing as it was");
			await app.stop();
		}
		second.close();
	}

	// ---- 5. pairing at first sign-in: a profile is added, the user is signed in, and the computer ends up
	// paired with no second sign-in in another browser and no Approve step (ADR 0138)
	{
		const asked = [];
		const authorized = [];
		let machinesAllowed = true;
		const pairServer = http.createServer((req, res) => {
			const send = (t, b, code = 200) => (
				(res.statusCode = code),
				res.setHeader("content-type", t),
				res.end(b)
			);
			const origin = `http://127.0.0.1:${pairServer.address().port}`;
			if (req.url === "/galopin/enroll.json")
				send(
					"application/json",
					JSON.stringify({ issuer: origin, gateway: origin, clientId: "opencode-enrollment" })
				);
			else if (req.url === "/manifest.webmanifest")
				send("application/manifest+json", JSON.stringify({ name: "Pair Cerea", icons: [] }));
			else if (req.url === "/api/v2/user")
				send("application/json", JSON.stringify({ json: { id: "u1" } }));
			else if (req.url === "/api/v2/feature-flags")
				send("application/json", JSON.stringify({ json: { codeAgentsEnabled: false } }));
			else if (req.url.startsWith("/authorize")) {
				// the identity provider knows the user: straight back to galopin's listener
				authorized.push(req.url);
				const u = new URL(req.url, origin);
				res.statusCode = 302;
				res.setHeader(
					"location",
					`${u.searchParams.get("redirect_uri")}?code=c&state=${u.searchParams.get("state")}`
				);
				res.end();
			} else if (req.method === "POST" && req.url === "/api/v2/local-connectors/own-machine") {
				let body = "";
				req.on("data", (c) => (body += c));
				req.on("end", () => {
					asked.push({ body: JSON.parse(body), cookie: req.headers.cookie ?? "" });
					if (machinesAllowed) send("application/json", JSON.stringify({ paired: false }));
					else send("application/json", JSON.stringify({ message: "off" }), 404);
				});
			} else {
				res.setHeader("set-cookie", "smoke-session=1; Path=/; HttpOnly");
				send("text/html", "<!doctype html><title>Pair Cerea</title><h1>Signed in</h1>");
			}
		});
		await new Promise((r) => pairServer.listen(0, "127.0.0.1", r));
		const pairAddress = `http://127.0.0.1:${pairServer.address().port}`;
		const realGalopin = join(root, "resources", "galopin", "galopin");
		const store = join(tmp, "files5.json");
		writeFileSync(store, JSON.stringify([]));
		const fakeGalopin = join(tmp, "fake-galopin-5.mjs");
		writeFakeGalopin(fakeGalopin, realGalopin, store);
		const envFor = (home) => ({
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			GALOPIN_BIN: fakeGalopin,
			FAKE_IDP: pairAddress,
			FAKE_GALOPIN_BROWSER_OK: "1",
		});
		const addServer = (app) =>
			app.hook(
				`uieval document.getElementById('setup-address').value = ${JSON.stringify(pairAddress)}; document.getElementById('setup-form').requestSubmit(); await new Promise(r => setTimeout(r, 1500)); document.getElementById('setup-use').click(); await new Promise(r => setTimeout(r, 1500)); return 1`,
				"UIEVAL"
			);
		const until = async (what, fn, tries = 200) => {
			for (let i = 0; i < tries; i++) {
				if (await fn()) return;
				await wait(150);
			}
			throw new Error(`timed out waiting for ${what}`);
		};

		// 5a. a fresh profile signs in and ends up paired, once
		{
			const home = join(tmp, "home5");
			mkdirSync(home, { recursive: true });
			const ud5 = join(tmp, "ud-autopair");
			const app = launch(ud5, envFor(home));
			await app.ready;
			await addServer(app);
			await until("the app to ask the server for its own pairing", () => asked.length > 0).catch(
				async (e) => {
					console.error((await app.hook("applog", "APPLOG")).join("\n"));
					throw e;
				}
			);
			assert.equal(asked.length, 1, "one pairing ask");
			assert.equal(
				asked[0].body.machineId,
				"smoke-machine-1234567890",
				"it names this computer's own machine"
			);
			assert.equal(authorized.length, 1, "the sign-in page was opened once, by the app");
			assert.match(
				asked[0].cookie,
				/smoke-session=1/,
				"the ask rides the profile's own signed-in session"
			);
			// the profile's own galopin directory (a default directory goes to the CLI's pairing, none here)
			const cfg = JSON.parse(readFileSync(join(ud5, "config.json"), "utf8"));
			const gdir = (p = cfg.profiles[0]) =>
				p.defaultGalopin
					? join(home, ".config", "galopin")
					: join(ud5, "profiles", p.id, "galopin");
			const c = JSON.parse(readFileSync(join(gdir(), "credentials.json"), "utf8"));
			assert.equal(c.mode, "connectors", "connectors only, as before");
			const eargs = JSON.parse(readFileSync(join(gdir(), "enroll-args.json"), "utf8"));
			assert.ok(eargs.includes("--loopback") && eargs.includes("--connectors-only"));
			assert.ok(!eargs.includes("--yes") && !eargs.includes("--device"));
			await until("galopin to be paired and running", async () => {
				const st = await app.hook("state", "STATE");
				return st.galopin.paired && st.galopin.running;
			});
			await app.hook("panelset " + JSON.stringify({ open: true, pane: "galopin" }));
			await wait(1500);
			await app.hook(`screenshot ${join(SHOTS, "autopair-paired.png")}`, "SHOT");
			const after = JSON.parse(readFileSync(join(ud5, "config.json"), "utf8"));
			assert.ok(
				after.profiles.every((p) => !p.pairDue),
				"the one try is used up"
			);
			step(
				"a new profile signs in and the computer is paired in the app, with no second sign-in and no Approve (autopair-paired.png)"
			);
			await app.stop();

			// restart: nothing is asked again
			const again = launch(ud5, envFor(home));
			await again.ready;
			await wait(3000);
			assert.equal(asked.length, 1, "a restart does not pair again");
			await again.stop();
			step("a restart asks nothing more");
		}

		// 5b. a server that does not let computers connect is told plainly; nothing is kept that would retry
		{
			machinesAllowed = false;
			asked.length = 0;
			const home = join(tmp, "home5b");
			mkdirSync(home, { recursive: true });
			const app = launch(join(tmp, "ud-autopair-refused"), envFor(home));
			await app.ready;
			await addServer(app);
			await until("the ask", () => asked.length > 0);
			await until("the plain message", async () => {
				const d = await app.hook("dialogs", "DIALOGS");
				return d.asked.some((x) => /does not let computers connect/.test(x.message));
			});
			await wait(1000);
			assert.equal(asked.length, 1, "no loop");
			const st = await app.hook("state", "STATE");
			assert.equal(st.galopin.paired, false, "no pairing is kept");
			assert.equal(st.galopin.running, false);
			step("a server that refuses computers is told so once, nothing is kept, nothing loops");
			await app.stop();
			machinesAllowed = true;
		}

		// 5c. a profile that already had a pairing is left alone
		{
			asked.length = 0;
			const home = join(tmp, "home5c");
			const cfg = join(home, ".config", "galopin");
			mkdirSync(cfg, { recursive: true });
			writeFileSync(
				join(cfg, "credentials.json"),
				JSON.stringify({
					cerea_origin: pairAddress,
					issuer: pairAddress,
					client_id: "opencode-enrollment",
					mode: "connectors",
				})
			);
			const app = launch(join(tmp, "ud-autopair-existing"), envFor(home));
			await app.ready;
			await addServer(app);
			await wait(4000);
			assert.equal(asked.length, 0, "an existing pairing is not touched");
			assert.equal(
				JSON.parse(readFileSync(join(cfg, "credentials.json"), "utf8")).issuer,
				pairAddress
			);
			step("a profile that is paired already is left as it is");
			await app.stop();
		}
		pairServer.close();
	}

	console.log("SMOKE2 OK");
} catch (e) {
	failed = e;
	console.error("SMOKE2 FAILED:", e?.stack ?? e);
} finally {
	fake.close();
}
process.exit(failed ? 1 : 0);
