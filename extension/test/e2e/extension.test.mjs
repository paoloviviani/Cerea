// The whole chain: the unpacked extension in Chromium, signed in through its own panel to a fake
// identity provider, linked to a fake Cerea that carries the traffic of the real pinned
// Playwright MCP. See ../../README.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { BROWSER_EXTENSION_ID } from "../../../src/lib/types/browserExtension.ts";
import { startCerea } from "./fake-cerea.mjs";
import { startOidc } from "./fake-oidc.mjs";
import { installPlaywrightMcp, launchBrowser, startMcp } from "./harness.mjs";
import { startSite } from "./site.mjs";

const SHOTS = process.env.SCREENSHOT_DIR;
const EXTENSION = `chrome-extension://${BROWSER_EXTENSION_ID}`;
const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 15_000) {
	const end = Date.now() + ms;
	let last;
	while (Date.now() < end) {
		try {
			last = await check();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await sleep(100);
	}
	throw new Error(`timed out waiting for ${what}: ${last?.message ?? last}`);
}

/** The side panel can be as narrow as 320 px: nothing may scroll sideways there. */
async function fitsNarrow(page, name) {
	const size = page.viewportSize();
	await page.setViewportSize({ width: 320, height: size.height });
	const wide = await page.evaluate(() => document.documentElement.scrollWidth);
	await page.setViewportSize(size);
	assert.ok(wide <= 320, `${name} is ${wide} px wide at 320 px`);
}

async function shoot(page, name) {
	await fitsNarrow(page, name);
	if (!SHOTS) return;
	fs.mkdirSync(SHOTS, { recursive: true });
	for (const scheme of ["light", "dark"]) {
		await page.emulateMedia({ colorScheme: scheme });
		await sleep(150);
		await page.screenshot({ path: path.join(SHOTS, `${name}-${scheme}.png`) });
	}
	await page.emulateMedia({ colorScheme: "light" });
}

test("the extension drives only its tab group, through the pinned Playwright MCP", async (t) => {
	const cli = installPlaywrightMcp();
	const oidc = await startOidc();
	const cerea = await startCerea({ issuer: oidc.issuer, extensionOrigin: EXTENSION });
	const site = await startSite();
	cleanups.push(
		async () => oidc.close(),
		() => cerea.close(),
		async () => site.close()
	);
	const { context } = await launchBrowser();
	cleanups.push(() => context.close());

	const worker = async () =>
		context.serviceWorkers().find((w) => w.url().startsWith(EXTENSION)) ??
		(await context.waitForEvent("serviceworker"));
	await worker();
	/** Runs in the service worker (asked for anew: it can be stopped and started). */
	const sw = async (fn, arg) => (await worker()).evaluate(fn, arg);
	const groups = () =>
		sw(async () => {
			const tabs = await chrome.tabs.query({});
			return (await chrome.tabGroups.query({})).map((g) => ({
				id: g.id,
				title: g.title,
				color: g.color,
				windowId: g.windowId,
				tabs: tabs.filter((x) => x.groupId === g.id).map((x) => ({ id: x.id, url: x.url })),
			}));
		});

	const own = context.pages()[0]; // the user's own tab, never to be touched
	await own.goto(`${site.a}/second`);
	const panel = await context.newPage();
	await panel.goto(`${EXTENSION}/panel.html`);
	const newPageAfter = async (action) => {
		const opened = context.waitForEvent("page");
		await action();
		const page = await opened;
		await page.waitForLoadState();
		return page;
	};

	await t.test("opening the panel creates the tab group from a new blank tab", async () => {
		await panel.locator("#view-setup").waitFor();
		const [group, ...others] = await until(async () => {
			const g = await groups();
			return g.length ? g : null;
		}, "the group");
		assert.equal(others.length, 0);
		assert.equal(group.title, "Cerea");
		assert.deepEqual(
			group.tabs.map((x) => x.url),
			["about:blank"]
		);
		await shoot(panel, "01-setup");
	});

	await t.test("step 1: the address, with mistakes explained", async () => {
		await panel.fill("#address", "http://cerea.example.org");
		await panel.click("#address-form button");
		await panel.getByText("starts with https://").waitFor();
		await shoot(panel, "02-setup-error");
		await panel.fill("#address", cerea.base.replace("http://", "") + "/");
		await panel.press("#address", "Enter");
		await panel.locator("#view-signin").waitFor();
		assert.equal(await panel.locator("#signin-title").textContent(), "Sign in to Cerea");
		await shoot(panel, "03-signin");
	});

	await t.test("step 2: the device flow, approved in a tab outside the group", async () => {
		const approval = await newPageAfter(() => panel.click("#sign-in"));
		await panel.getByText("WDJB-MJHT").waitFor();
		// True whether the sign-in page asks for the code, shows it or says nothing of it.
		assert.match(
			(await panel.locator("#signin-wait").textContent()) ?? "",
			/asks for a code,\s+enter this one\.\s+If it shows a code,\s+check that they match/
		);
		await shoot(panel, "04-waiting");
		assert.equal(oidc.state.lastClientId, "opencode-enrollment");
		assert.equal(oidc.state.lastScope, "openid profile email offline_access");
		assert.equal((await groups())[0].tabs.length, 1, "the sign-in tab is not in the group");
		await approval.click("button");
		await until(() => cerea.state.hellos.length, "the link");
		await approval.close();
		const [connect] = cerea.state.connects;
		assert.match(connect.machineId, /^[0-9a-f-]{36}$/);
		assert.match(connect.machineName, /^Chrome on /);
		assert.deepEqual(cerea.state.hellos[0].machine, {
			mode: "connectors",
			capabilities: { browserPipe: true },
		});
		assert.deepEqual(cerea.state.hellos[0].backends, []);
		const stored = await sw(() => chrome.storage.local.get("auth"));
		assert.match(stored.auth.refreshToken, /^refresh-/);
		assert.ok(!(await panel.content()).includes("access-"), "no token in the page");
	});

	await t.test("signing in to Cerea itself loads it in the panel", async () => {
		await panel.locator("#view-session").waitFor();
		await shoot(panel, "05-sign-in-to-cerea");
		const tab = await newPageAfter(() => panel.click("#open-cerea"));
		await tab.getByRole("link", { name: "Log in" }).click();
		await tab.getByText("Signed in").waitFor();
		assert.equal((await groups())[0].tabs.length, 1, "the Cerea tab is not in the group");
		await tab.close();
		await panel.bringToFront();
		await panel.evaluate(() => dispatchEvent(new Event("focus")));
		await panel.frameLocator("#cerea").getByText("Signed in").waitFor();
		await panel.locator("#status", { hasText: "Connected" }).waitFor();
		await shoot(panel, "06-chat");
		await panel.click("#menu-button");
		await shoot(panel, "07-menu");
		await panel.keyboard.press("Escape");
		assert.ok(await panel.locator("#menu").isHidden());
	});

	let mcp = await startMcp(cli, cerea.announceUrl);
	cleanups.push(() => mcp.close());
	const ok = async (name, args) => {
		const result = await mcp.call(name, args);
		assert.ok(!result.isError, `${name}: ${result.output}\n${mcp.stderr()}`);
		return result.output;
	};
	const snapshot = () => ok("browser_snapshot");
	const refIn = (text, pattern) => {
		const line = text.split("\n").find((l) => pattern.test(l));
		const match = line?.match(/\[ref=([a-z0-9]+)\]/);
		assert.ok(match, `no ref for ${pattern} in\n${text}`);
		return match[1];
	};
	const ref = async (pattern) => refIn(await snapshot(), pattern);
	const tabList = () => ok("browser_tabs", { action: "list" });
	const tabIndex = async (title) => {
		const list = await tabList();
		const match = list.match(new RegExp(`- (\\d+):[^\\n]*\\[${title}\\]`));
		assert.ok(match, `no tab "${title}" in\n${list}`);
		return Number(match[1]);
	};

	await t.test("every offered tool works, a frame of another site included", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		let text = await until(async () => {
			const s = await snapshot();
			return s.includes("Inside the other site") && s;
		}, "the other site's frame");
		await ok("browser_click", { target: refIn(text, /button "Frame button"/) });
		assert.match(await snapshot(), /Frame clicked/);
		await ok("browser_click", { target: await ref(/button "Count up"/) });
		await ok("browser_type", { target: await ref(/textbox "Name"/), text: "Ada", submit: true });
		await ok("browser_press_key", { key: "Tab" });
		await ok("browser_select_option", {
			target: await ref(/combobox "Colour"/),
			values: ["green"],
		});
		await ok("browser_fill_form", {
			fields: [
				{ name: "Name", type: "textbox", target: await ref(/textbox "Name"/), value: "Grace" },
			],
		});
		await ok("browser_hover", { target: await ref(/button "Hover me"/) });
		assert.match(await snapshot(), /Hovered/);
		assert.match(
			await ok("browser_evaluate", {
				function:
					"() => [document.getElementById('name').value, document.getElementById('colour').value, document.getElementById('n').textContent].join()",
			}),
			/Grace,green,1/
		);
		assert.match(await ok("browser_find", { text: "Count up" }), /Count up/);
		await ok("browser_click", { target: await ref(/button "Load later"/) });
		await ok("browser_wait_for", { text: "Loaded later" });
		await ok("browser_wait_for", { time: 0.2 });
		assert.match(await ok("browser_console_messages", { level: "info" }), /hello from the page/);
		await ok("browser_network_requests", { static: true });
		const shot = await mcp.call("browser_take_screenshot", { scale: "css" });
		assert.ok(
			shot.content.some((c) => c.type === "image"),
			shot.output
		);
		await ok("browser_take_screenshot", { scale: "css", fullPage: true, type: "jpeg" });
		// HTML5 drag and drop: not on a page with a frame of another site, which chrome.debugger
		// cannot drag on (see ../../README.md).
		await ok("browser_navigate", { url: `${site.a}/drag` });
		text = await snapshot();
		await ok("browser_drag", {
			startTarget: refIn(text, /Drag me/),
			endTarget: refIn(text, /Drop here/),
		});
		assert.match(await snapshot(), /Dropped/);
		await ok("browser_navigate", { url: `${site.a}/` });
		await ok("browser_resize", { width: 900, height: 700 });
		await ok("browser_emulate_media", { colorScheme: "dark" });
		await ok("browser_emulate_media", { reducedMotion: "reduce", media: "print" });
		await mcp.call("browser_click", { target: await ref(/button "Alert"/) });
		await ok("browser_handle_dialog", { accept: true });
		// A file input opens no chooser and does not get in the way of what follows.
		await ok("browser_click", { target: await ref(/button "File"/) });
		await snapshot();
	});

	await t.test("new tabs and pop-ups join the group and can be used", async () => {
		await ok("browser_click", { target: await ref(/link "Open second page/) });
		await until(async () => (await tabList()).includes("Second page"), "the new tab");
		await ok("browser_tabs", { action: "select", index: await tabIndex("Second page") });
		assert.match(await snapshot(), /Second page/);
		await ok("browser_tabs", { action: "close", index: await tabIndex("Second page") });
		await ok("browser_tabs", { action: "select", index: await tabIndex("Form") });
		await ok("browser_click", { target: await ref(/button "Open popup"/) });
		await until(async () => (await tabList()).includes("Popup page"), "the pop-up");
		await ok("browser_tabs", { action: "close", index: await tabIndex("Popup page") });
		await ok("browser_tabs", { action: "new", url: `${site.a}/second` });
		assert.match(await snapshot(), /Second page/);
		await ok("browser_navigate", { url: `${site.a}/popup` });
		await ok("browser_navigate_back");
		assert.match(await snapshot(), /Second page/);
		await ok("browser_tabs", { action: "close", index: await tabIndex("Second page") });
		const [group] = await groups();
		assert.ok(
			group.tabs.every((x) => !x.url.startsWith(EXTENSION)),
			"only web pages in the group"
		);
	});

	await t.test("the allowlist refused nothing in normal use", () => {
		assert.deepEqual(cerea.state.refused, []);
	});

	await t.test("addresses that may not be opened are refused", async () => {
		await ok("browser_tabs", { action: "select", index: await tabIndex("Form") });
		for (const url of [
			"file:///etc/passwd",
			"chrome://version",
			`${EXTENSION}/panel.html`,
			`${cerea.base}/`,
			`${oidc.issuer}/device`,
		]) {
			const result = await mcp.call("browser_navigate", { url });
			assert.ok(result.isError, `${url} was opened: ${result.output}`);
		}
		const created = await mcp.call("browser_tabs", { action: "new", url: `${cerea.base}/` });
		assert.ok(created.isError, created.output);
		assert.doesNotMatch(await snapshot(), /Allow this action/);
	});

	await t.test("a page that sends itself to Cerea is blocked and let go", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		const requested = cerea.state.pageRequests;
		await mcp.call("browser_evaluate", {
			function: `() => { location.href = ${JSON.stringify(`${cerea.base}/`)} }`,
		});
		const gone = await until(async () => {
			const [group] = await groups();
			return group.tabs.find((x) => x.url.startsWith(cerea.origin));
		}, "the page on Cerea, still the user's tab");
		await until(
			() => ![...cerea.state.pipe.tabs.values()].some((x) => x.tabId === gone.id),
			"the tab to be released"
		);
		assert.equal(cerea.state.pageRequests, requested, "Cerea was sent no request for the page");
		assert.doesNotMatch(await tabList(), new RegExp(cerea.origin));
		const attached = await sw(
			async (id) =>
				(await chrome.debugger.getTargets()).filter((x) => x.tabId === id && x.type === "page")
					.length,
			gone.id
		);
		assert.ok(attached <= 1, "only the test's own connection may still be on it");
		await sw((id) => chrome.tabs.remove(id), gone.id);
	});

	await t.test("a Cerea tab dragged into the group is never attached", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		await panel.bringToFront();
		const tab = await context.newPage();
		await tab.goto(`${cerea.base}/`);
		await sw(async (base) => {
			const [group] = await chrome.tabGroups.query({});
			const all = await chrome.tabs.query({});
			const target = all.find((x) => x.url === `${base}/`);
			await chrome.tabs.group({ tabIds: [target.id], groupId: group.id });
		}, cerea.base);
		await sleep(800);
		assert.doesNotMatch(await tabList(), /\[Cerea\]/);
		await tab.close();
	});

	await t.test("forged commands from the server are refused", async () => {
		await snapshot();
		const session = await until(() => [...cerea.state.pipe.tabs.keys()].at(-1), "an attached tab");
		const outside = await sw(async () => {
			const tabs = await chrome.tabs.query({});
			const user = tabs.find((x) => x.groupId === -1 && /\/second$/.test(x.url));
			const targets = await chrome.debugger.getTargets();
			return targets.find((x) => x.tabId === user.id).id;
		});
		const browserLevel = [
			["Storage.getCookies"],
			["Browser.close"],
			["Target.getTargets"],
			["Target.attachToTarget", { targetId: outside, flatten: true }],
			["Target.createTarget", { url: `${cerea.base}/` }],
			["Target.createTarget", { url: "file:///etc/passwd" }],
			["Runtime.evaluate", { expression: "1" }],
		];
		for (const [method, params] of browserLevel) {
			const reply = await cerea.raw(method, params ?? {});
			assert.match(reply.error?.message ?? JSON.stringify(reply), /Cerea refused/, method);
		}
		const closed = await cerea.raw("Target.closeTarget", { targetId: outside });
		assert.deepEqual(closed.result, { success: false });
		assert.ok(!own.isClosed(), "the user's tab is still open");
		for (const [method, params] of [
			["Network.getAllCookies"],
			["Network.getCookies"],
			["Network.setCookie", { name: "a", value: "b" }],
			["Storage.getCookies"],
			["DOMStorage.enable"],
			["Fetch.enable"],
			["Page.printToPDF"],
			["DOM.setFileInputFiles", { files: ["/etc/passwd"] }],
			["Browser.close"],
			["Target.createTarget", { url: "about:blank" }],
			["Page.navigate", { url: "file:///etc/passwd" }],
			["Page.navigate", { url: "chrome://settings" }],
			["Page.navigate", { url: `${cerea.base}/` }],
			["Page.navigate", { url: `${oidc.issuer}/device` }],
			[
				"Input.dispatchDragEvent",
				{
					type: "drop",
					x: 5,
					y: 5,
					data: { items: [], dragOperationsMask: -1, files: ["/etc/passwd"] },
				},
			],
			[
				"Page.addScriptToEvaluateOnNewDocument",
				{ source: "fetch('/approve')", worldName: "__playwright_utility_world_page@00" },
			],
			["Page.addScriptToEvaluateOnNewDocument", { source: "" }],
			[
				"Input.dispatchKeyEvent",
				{ type: "rawKeyDown", modifiers: 2, windowsVirtualKeyCode: 86, code: "KeyV", key: "v" },
			],
			["Input.dispatchKeyEvent", { type: "rawKeyDown", key: "q", commands: ["paste"] }],
			[
				"Input.dispatchKeyEvent",
				{ type: "rawKeyDown", modifiers: 2, windowsVirtualKeyCode: 86 + 65536 },
			],
			[
				"Input.dispatchKeyEvent",
				{ type: "rawKeyDown", modifiers: 2 + 65536, windowsVirtualKeyCode: 86 },
			],
			["Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5, button: "middle" }],
			// Script runs only in a context of the page that was reported to Cerea.
			["Runtime.evaluate", { expression: "1" }],
			["Runtime.evaluate", { expression: "1", contextId: 999_999 }],
			["Runtime.callFunctionOn", { functionDeclaration: "() => 1", executionContextId: 1 }],
		]) {
			const reply = await cerea.raw(method, params ?? {}, session);
			assert.match(reply.error?.message ?? JSON.stringify(reply), /Cerea refused/, method);
		}
		const guessed = await cerea.raw("Runtime.evaluate", { expression: "1" }, "pw-tab-999");
		assert.match(guessed.error.message, /No tab found/);
		const contextId = cerea.state.received.findLast(
			(m) =>
				m.sessionId === session &&
				m.method === "Runtime.executionContextCreated" &&
				m.params.context.auxData.isDefault
		).params.context.id;
		const evaluate = (expression, more) =>
			cerea.raw(
				"Runtime.evaluate",
				{ expression, returnByValue: true, contextId, ...more },
				session
			);
		assert.equal((await evaluate("1+1")).result.result.value, 2);
		// The command line API (copy(), queryObjects() and the rest) is not handed over.
		const api = await evaluate("typeof queryObjects", { includeCommandLineAPI: true });
		assert.equal(api.result.result.value, "undefined");
		// A tab the user shared may have signed in before: its history does not say where.
		const history = await cerea.raw("Page.getNavigationHistory", {}, session);
		assert.ok(!JSON.stringify(history.result).includes(oidc.issuer));
	});

	await t.test("a tab dragged out is let go at once", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		const before = (await groups())[0].tabs.length;
		if (before === 1) await ok("browser_tabs", { action: "new" });
		const [attached, info] = await until(
			() => [...cerea.state.pipe.tabs].at(-1),
			"an attached tab"
		);
		const tabId = info.tabId;
		await sw((id) => chrome.tabs.ungroup(id), tabId);
		await until(
			() => ![...cerea.state.pipe.tabs.values()].some((x) => x.tabId === tabId),
			"the release"
		);
		const reply = await cerea.raw("Runtime.evaluate", { expression: "1" }, attached);
		assert.match(reply.error.message, /No tab found/);
		await sw((id) => chrome.tabs.remove(id), tabId);
	});

	await t.test("nothing forbidden ever reached Cerea", () => {
		const attached = cerea.state.received
			.filter((m) => m.method === "Target.attachedToTarget")
			.map((m) => m.params.targetInfo.url);
		for (const url of attached) {
			assert.ok(!url.startsWith(cerea.origin) && !url.startsWith(oidc.issuer), url);
		}
		assert.ok(!JSON.stringify(cerea.state.received).includes("HTTPONLYSECRET"), "cookie leaked");
	});

	await t.test("the debugging bar's Cancel stops the browser until Resume", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		const session = cerea.state.pipe.sessionId;
		const scripted = await sw(async () => {
			const [group] = await chrome.tabGroups.query({});
			const [tab] = await chrome.tabs.query({ groupId: group.id });
			// The bar cannot be clicked by a test; this is the event it raises.
			if (!chrome.debugger.onDetach.dispatch) return false;
			chrome.debugger.onDetach.dispatch({ tabId: tab.id }, "canceled_by_user");
			return true;
		});
		assert.ok(scripted, "onDetach cannot be raised here");
		const closed = await until(
			() => cerea.state.closed.find((c) => c.sessionId === session),
			"the closed frame"
		);
		assert.equal(closed.reason, "error");
		assert.match(closed.detail, /debugging bar/);
		/** Tabs the extension itself holds: a rule is kept for exactly the attached ones. */
		const rules = () => sw(() => chrome.declarativeNetRequest.getSessionRules());
		await until(async () => (await rules()).length === 0, "nothing attached");
		await panel.getByText("You stopped browser control.").waitFor();
		await shoot(panel, "08-stopped");

		// Cerea ends its Playwright MCP process on a closed frame and starts another for the next
		// call. That one is refused, and nothing is attached.
		await mcp.close();
		mcp = await startMcp(cli, cerea.announceUrl);
		const readies = cerea.state.readies.length;
		const refused = await mcp.call("browser_navigate", { url: `${site.a}/second` });
		assert.ok(refused.isError, refused.output);
		const again = cerea.state.closed.at(-1);
		assert.notEqual(again.sessionId, session);
		assert.equal(again.reason, "error");
		assert.match(again.detail, /user stopped browser control.*Cerea side panel/);
		assert.equal(cerea.state.readies.length, readies);
		assert.deepEqual(await rules(), []);

		await panel.click("#resume");
		await panel.locator("#stopped-bar").waitFor({ state: "hidden" });
		await mcp.close();
		mcp = await startMcp(cli, cerea.announceUrl);
		await ok("browser_navigate", { url: `${site.a}/second` });
		assert.match(await snapshot(), /Second page/);
	});

	await t.test("a stopped service worker comes back and works again", async () => {
		await ok("browser_navigate", { url: `${site.a}/` });
		const [groupBefore] = await groups();
		const connects = cerea.state.connects.length;
		const cdp = await context.newCDPSession(own);
		await cdp.send("ServiceWorker.enable");
		await cdp.send("ServiceWorker.stopAllWorkers");
		await cdp.detach();
		await until(
			() => cerea.state.socket === null || cerea.state.connects.length > connects,
			"stop"
		);
		await until(() => cerea.state.connects.length > connects, "the new connection", 45_000);
		assert.equal(cerea.state.connects.at(-1).machineId, cerea.state.connects[0].machineId);
		// Playwright notices the closed relay on its next call, and starts anew after it.
		await until(async () => {
			const result = await mcp.call("browser_navigate", { url: `${site.a}/second` });
			if (result.isError) t.diagnostic(`after the restart: ${result.output.slice(0, 120)}`);
			return !result.isError;
		}, "a new session");
		assert.match(await snapshot(), /Second page/);
		const after = await groups();
		assert.equal(after.length, 1);
		assert.equal(after[0].id, groupBefore.id, "the same group");
	});

	await t.test("a refused token is renewed and the link redials at once", async () => {
		const connects = cerea.state.connects.length;
		const used = cerea.state.connects.at(-1).token;
		cerea.state.socket.close(4401, "expired");
		await until(() => cerea.state.connects.length > connects, "the redial");
		assert.notEqual(cerea.state.connects.at(-1).token, used);
		assert.ok(cerea.state.pings >= 0);
	});

	await t.test("the panel shows a group elsewhere and a refused account", async () => {
		await panel.bringToFront();
		await sw(async () => {
			const [group] = await chrome.tabGroups.query({});
			const window = await chrome.windows.create({ url: "about:blank", focused: false });
			await chrome.tabGroups.move(group.id, { windowId: window.id, index: -1 });
		});
		await panel.getByText("in another window").waitFor();
		await shoot(panel, "08-group-elsewhere");
		await panel.click("#show-group");
		assert.equal((await groups()).length, 1);
		await panel.bringToFront();
		cerea.state.socket.close(4404, "refused");
		await panel.getByText("may not connect a browser").waitFor();
		await shoot(panel, "09-not-allowed");
		await panel.locator("#status", { hasText: "Connected" }).waitFor({ timeout: 40_000 });
		cerea.state.socket.close(4409, "replaced");
		await panel.getByText("connected from somewhere else").waitFor();
		await shoot(panel, "10-replaced");
		await panel.click("#reconnect");
		await panel.locator("#status", { hasText: "Connected" }).waitFor();
	});

	await t.test("sign out forgets the tokens and detaches", async () => {
		const stored = await sw(() => chrome.storage.local.get("auth"));
		await panel.click("#menu-button");
		await panel.click("#sign-out");
		await panel.locator("#view-signin").waitFor();
		await until(() => cerea.state.socket === null, "the link to close");
		assert.deepEqual(await sw(() => chrome.storage.local.get("auth")), {});
		assert.ok(oidc.state.revoked.includes(stored.auth.refreshToken), "revoked");
		const rules = await sw(() => chrome.declarativeNetRequest.getSessionRules());
		assert.deepEqual(rules, [], "nothing attached");
	});

	await t.test("a revoked browser is signed out", async () => {
		const approval = await newPageAfter(() => panel.click("#sign-in"));
		await approval.click("button");
		await until(() => cerea.state.socket, "the link");
		await approval.close();
		await sleep(500);
		assert.notEqual(cerea.state.connects.at(-1).machineId, cerea.state.connects[0].machineId);
		cerea.state.socket.close(4403, "revoked");
		await panel.getByText("Cerea removed this browser").waitFor();
		assert.deepEqual(await sw(() => chrome.storage.local.get("auth")), {});
	});
});
