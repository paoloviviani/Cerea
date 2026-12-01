/**
 * The desktop smoke's stdin interpreter. main.ts calls it only when TEST (an unpackaged run with
 * `CEREA_DESKTOP_TEST=1`): a line on stdin asks for CPU numbers, a screenshot, a UI script, a
 * cookie jar, and so on. Nothing here runs in a packaged app.
 */
import { writeFileSync } from "node:fs";
import {
	app,
	Menu,
	nativeTheme,
	session,
	webContents,
	type WebContentsView,
	type BrowserWindow,
	type Tray,
} from "electron";
import type { BrowserPanel } from "./browserPanel.ts";
import type { WindowBrowser } from "./windowBrowser.ts";
import type { Layout } from "./layout.ts";
import type { Control } from "./control.ts";
import { ceraePartition, panelPartition, type Profile, type Store } from "./profiles.ts";
import type { AppState, Calls, Channel, Pane } from "../shared/ipc.ts";
import { cookieActions, panelReport } from "./testHookQueries.ts";

export type TestHandlers = { [C in Channel]: (arg: Calls[C]) => Promise<unknown> | unknown };

export interface TestHookDeps {
	window(): BrowserWindow | undefined;
	cereaView(): WebContentsView | undefined;
	panel(): BrowserPanel | undefined;
	windowBrowser(): WindowBrowser | undefined;
	tray(): Tray | undefined;
	trayTip(): string;
	trayMenu(): Electron.Menu | undefined;
	/** The live control, whose mode and working flag the smoke reads and sets. */
	control: Control;
	handlers: TestHandlers;
	appState(): AppState;
	currentLayout(): Layout;
	currentProfile(): Profile | undefined;
	store(): Store;
	/** The one-time startup dialogs asked so far, with the answer the test gave. */
	dialogs(): { message: string; response: number }[];
	panelUi(): { open: boolean; pane: Pane };
	endpoints(): (string | null)[];
	galopinAvailable(): boolean;
	/** The app's own log lines (app-level and the active profile's), for the smoke to print on a failure. */
	logs(): string[];
}

export function testHooks(deps: TestHookDeps): void {
	const win = () => deps.window();
	const cereaView = () => deps.cereaView();
	const panel = () => deps.panel();
	const write = (line: string) => process.stdout.write(line);

	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		for (const cmd of chunk
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)) {
			if (cmd === "metrics") {
				const cpu = app.getAppMetrics().map((m) => ({
					type: m.type,
					pid: m.pid,
					cpu: m.cpu.cumulativeCPUUsage ?? 0,
					// the page a Tab process renders (a diagnostic for the idle numbers)
					url: webContents
						.getAllWebContents()
						.find((w) => !w.isDestroyed() && w.getOSProcessId() === m.pid)
						?.getURL(),
				}));
				write(`METRICS ${JSON.stringify({ at: Date.now(), cpu })}\n`);
			} else if (cmd === "applog") write(`APPLOG ${JSON.stringify(deps.logs())}\n`);
			else if (cmd.startsWith("theme "))
				// light, dark or system: the screens script captures every screen in both themes
				nativeTheme.themeSource = cmd.slice(6) as "light" | "dark" | "system";
			else if (cmd === "hide") win()?.hide();
			else if (cmd === "closewindow") win()?.close();
			else if (cmd === "quit") app.quit();
			else if (cmd === "webcontents")
				write(
					`WEBCONTENTS ${JSON.stringify(
						webContents
							.getAllWebContents()
							.filter((w) => !w.isDestroyed())
							.map((w) => w.getURL())
					)}\n`
				);
			else if (cmd === "show") win()?.show();
			else if (cmd === "state") write(`STATE ${JSON.stringify(deps.appState())}\n`);
			else if (cmd === "tray") {
				const t = deps.tray();
				const alive = !!t && !t.isDestroyed();
				write(
					`TRAY ${JSON.stringify({
						exists: alive,
						tooltip: alive ? deps.trayTip() : null,
						items:
							deps
								.trayMenu()
								?.items.filter((i) => i.type !== "separator")
								.map((i) => i.label) ?? [],
					})}\n`
				);
			} else if (cmd === "httponly") {
				// An HttpOnly cookie set in the active Cerea partition, read back the way the window
				// browser reads the session secret (ADR 0122), and what a page's document.cookie sees.
				void (async () => {
					const p = deps.currentProfile()!;
					const ses = session.fromPartition(ceraePartition(p.id));
					await ses.cookies.set({
						url: `${p.server.origin}/`,
						name: "smoke-httponly",
						value: "secret-value",
						httpOnly: true,
					});
					const read = (
						await ses.cookies.get({ url: `${p.server.origin}/`, name: "smoke-httponly" })
					)[0];
					const seen = await cereaView()?.webContents.executeJavaScript("document.cookie");
					write(
						`HTTPONLY ${JSON.stringify({ value: read?.value, httpOnly: read?.httpOnly, page: seen })}\n`
					);
				})();
			} else if (cmd === "dialogs") {
				const st = deps.store();
				write(
					`DIALOGS ${JSON.stringify({
						asked: deps.dialogs(),
						servicePrompt: st.servicePrompt ?? null,
						connectorPrompt: st.connectorPrompt ?? null,
					})}\n`
				);
			} else if (cmd === "winbrowser")
				write(
					`WINBROWSER ${JSON.stringify({ available: !!deps.windowBrowser()?.available, running: !!deps.windowBrowser()?.running })}\n`
				);
			else if (cmd === "targetids") {
				// The real DevTools target ids of the local UI and the Cerea view, for the smoke test to aim at.
				void (async () => {
					const dbg = win()!.webContents.debugger;
					const had = dbg.isAttached();
					if (!had) dbg.attach("1.3");
					try {
						const t = (await dbg.sendCommand("Target.getTargets")) as {
							targetInfos: { targetId: string; url: string; type: string }[];
						};
						write(
							`TARGETIDS ${JSON.stringify(t.targetInfos.filter((x) => x.type === "page").map((x) => ({ id: x.targetId, url: x.url })))}\n`
						);
					} finally {
						if (!had) dbg.detach();
					}
				})();
			} else if (cmd === "panel") {
				const l = deps.currentLayout();
				const b = win()!.getContentBounds();
				const p = deps.currentProfile();
				const ui = deps.panelUi();
				const it = Menu.getApplicationMenu()?.getMenuItemById("toggle-browser");
				write(
					`PANEL ${JSON.stringify(
						panelReport({
							open: ui.open && !!p,
							pane: ui.pane,
							width: l.panelWidth,
							content: { width: b.width, height: b.height },
							cereaVisible: cereaView()?.getVisible() ?? false,
							cerea: cereaView()?.getBounds() ?? null,
							panelRect: l.panel,
							views: panel()?.debugViews() ?? [],
							cereaFocused: cereaView()?.webContents.isFocused() ?? false,
							focusedPages: panel()?.focusedPages() ?? [],
							working: deps.control.working,
							menu: it ? { label: it.label, accelerator: String(it.accelerator) } : null,
						})
					)}\n`
				);
			} else if (cmd.startsWith("tabnav ")) {
				// The user navigates a tab (`tabnav <text in its address> <new address>`): a take-over aid.
				const [match, to] = cmd.slice(7).split(" ");
				panel()?.navigateTab(match, to);
			} else if (cmd.startsWith("crashpage ")) {
				// A renderer crash on purpose: Electron ends the renderer process of the tab whose address
				// has this text. Only the smoke's stdin reaches this; the app has no way to do it.
				panel()?.crashPage(cmd.slice(10));
			} else if (cmd === "focuspage") {
				panel()?.focusFirstPage();
			} else if (cmd === "pagefocusjs") {
				panel()?.runInFirstPage("window.focus()");
			} else if (cmd.startsWith("panelset ")) {
				deps.handlers["panel:set"](JSON.parse(cmd.slice(9)));
			} else if (cmd.startsWith("uieval ")) {
				void win()
					?.webContents.executeJavaScript(
						`(async () => JSON.stringify(await (async () => { ${cmd.slice(7)} })()))()`
					)
					.then((r: string) => write(`UIEVAL ${r ?? "null"}\n`))
					.catch((e: unknown) => write(`UIEVAL ${JSON.stringify({ error: String(e) })}\n`));
			} else if (cmd === "galopininfo") {
				void Promise.resolve(deps.handlers["galopin:info"](undefined as never)).then((i) =>
					write(`GINFO ${JSON.stringify(i)}\n`)
				);
			} else if (cmd.startsWith("mouse ")) {
				const [type, x, y, clicks] = cmd.slice(6).split(" ");
				win()?.webContents.sendInputEvent({
					type: type as "mouseDown" | "mouseMove" | "mouseUp",
					x: Number(x),
					y: Number(y),
					button: "left",
					clickCount: Number(clicks ?? 1),
				});
			} else if (cmd.startsWith("keydown ")) {
				win()?.webContents.sendInputEvent({ type: "keyDown", keyCode: cmd.slice(8) });
				win()?.webContents.sendInputEvent({ type: "keyUp", keyCode: cmd.slice(8) });
			} else if (cmd === "togglemenu") {
				Menu.getApplicationMenu()?.getMenuItemById("toggle-browser")?.click();
			} else if (cmd.startsWith("key ")) {
				const mods = cmd.slice(4).split("+");
				const key = mods.pop()!.toUpperCase();
				for (const type of ["rawKeyDown", "char", "keyUp"] as const) {
					win()?.webContents.sendInputEvent({ type, keyCode: key, modifiers: mods as never });
				}
			} else if (cmd.startsWith("uiclick ")) {
				void win()?.webContents.executeJavaScript(
					`document.getElementById(${JSON.stringify(cmd.slice(8))}).click()`
				);
			} else if (cmd.startsWith("size ")) {
				const [w, h] = cmd.slice(5).split(" ").map(Number);
				win()?.setContentSize(w, h);
			} else if (cmd.startsWith("screenshot ")) {
				void win()
					?.capturePage()
					.then((img) => {
						writeFileSync(cmd.slice(11), img.toPNG());
						write(`SHOT ${JSON.stringify({ size: img.getSize(), path: cmd.slice(11) })}\n`);
					});
			} else if (cmd === "uimetrics") {
				void win()
					?.webContents.executeJavaScript(
						`JSON.stringify((() => { const r = (id) => { const e = document.getElementById(id); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, hidden: e.getClientRects().length === 0 }; }; const setup = document.getElementById('setup'); return { win: { w: innerWidth, h: innerHeight }, setup: r('setup'), setupScroll: { sw: setup.scrollWidth, cw: setup.clientWidth }, use: r('setup-use'), form: r('setup-form'), side: r('side'), handle: r('side-handle'), close: r('side-close'), bar: r('bar'), tabBrowser: document.getElementById('tab-browser-label').textContent, dpr: devicePixelRatio }; })())`
					)
					.then((r: string) => write(`UIMETRICS ${r}\n`));
			} else if (cmd === "endpoints") {
				write(`ENDPOINTS ${JSON.stringify(deps.endpoints())}\n`);
			} else if (cmd.startsWith("addprofile ")) {
				void Promise.resolve(deps.handlers["profile:add"]({ address: cmd.slice(11) })).then(
					() => write(`PROFILES ${JSON.stringify(deps.appState().profiles)}\n`),
					(e) => write(`PROFILES ${JSON.stringify({ error: String(e) })}\n`)
				);
			} else if (cmd.startsWith("switchprofile ")) {
				const target = deps.store().profiles[Number(cmd.slice(14))];
				void Promise.resolve(target && deps.handlers["profile:switch"]({ id: target.id })).then(
					() => write(`PROFILES ${JSON.stringify(deps.appState().profiles)}\n`)
				);
			} else if (cmd.startsWith("cookie ")) {
				// Sets a cookie in the ACTIVE profile's Cerea session and its panel session, then lists
				// the cookie names of every profile's two sessions, to show nothing crosses.
				const name = cmd.slice(7);
				void (async () => {
					const p = deps.currentProfile()!;
					for (const action of cookieActions(name, p.server.origin)) {
						await session
							.fromPartition(
								action.partition === "cerea" ? ceraePartition(p.id) : panelPartition(p.id)
							)
							.cookies.set({ url: action.url, name: action.name, value: action.value });
					}
					const out = [];
					for (const q of deps.store().profiles) {
						const c = (await session.fromPartition(ceraePartition(q.id)).cookies.get({})).map(
							(x) => x.name
						);
						const d = (await session.fromPartition(panelPartition(q.id)).cookies.get({})).map(
							(x) => x.name
						);
						out.push({ cerea: c, panel: d });
					}
					write(`COOKIES ${JSON.stringify(out)}\n`);
				})();
			} else if (cmd.startsWith("usernav ")) panel()?.openForUser(cmd.slice(8));
			else if (cmd.startsWith("control ")) {
				// `agent` is the Hand back button; `timeout` is any other return to the agent (not explicit).
				if (cmd.endsWith("user")) deps.control.set("user");
				else if (cmd.endsWith("timeout")) deps.control.set("agent");
				else deps.control.handBack();
			} else if (cmd === "tabs") write(`TABS ${JSON.stringify(panel()?.state().tabs ?? [])}\n`);
			else if (cmd === "cerea") {
				const wc = cereaView()?.webContents;
				write(
					`CEREA ${JSON.stringify({ url: wc?.getURL(), title: wc?.getTitle(), visible: cereaView()?.getVisible?.() })}\n`
				);
			} else if (cmd === "ui") {
				void win()
					?.webContents.executeJavaScript(
						`JSON.stringify({title: document.title, bridge: typeof window.cerea?.call, setupHidden: document.getElementById('setup').hidden, panes: [...document.querySelectorAll('section')].filter(s=>!s.hidden).map(s=>s.id), homeHidden: document.getElementById('nav-home')?.hidden ?? null})`
					)
					.then((r: string) => write(`UI ${r}\n`));
			} else if (cmd === "galopin") {
				void Promise.resolve(deps.handlers["galopin:status"](undefined)).then((o: unknown) =>
					write(`GALOPIN ${JSON.stringify({ available: deps.galopinAvailable(), output: o })}\n`)
				);
			}
		}
	});
}
