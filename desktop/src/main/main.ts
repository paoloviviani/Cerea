import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	app,
	clipboard,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	nativeImage,
	Notification,
	protocol,
	powerMonitor,
	net,
	session,
	shell,
	Tray,
	WebContentsView,
	type IpcMainInvokeEvent,
	type WebContents,
} from "electron";
import { Mutex, serialize } from "./mutex.ts";
import {
	clampPanelWidth,
	computeLayout,
	PANEL_DEFAULT,
	type Layout,
	quitWhenAllWindowsClosed,
	titleBarOptions,
} from "./layout.ts";
import { BridgeRouter, CdpBridge } from "./cdpBridge.ts";
import { startBridgeServer, type BridgeServer } from "./bridgeServer.ts";
import { startOnce } from "./startOnce.ts";
import { BrowserPanel } from "./browserPanel.ts";
import { Control } from "./control.ts";
import { ensureNode } from "./nodeRuntime.ts";
import { findRuntime, fromCereaPage, openPageOf, WindowBrowser } from "./windowBrowser.ts";
import { linuxLogin, linuxLoginEnabled } from "./login.ts";
import { findGalopin, Galopin, galopinEnv } from "./galopin.ts";
import {
	enrollArgs,
	galopinConfigDir,
	launchArgs,
	serviceArgs,
	setupArgs,
	withCreds,
} from "./galopinArgs.ts";
import { ensureStableGalopin, migrateGalopinPaths, stableDir } from "./stableGalopin.ts";
import { APP_LOG, ProfileLogs } from "./profileLogs.ts";
import { mcpSummary, signInState, toolsInfo } from "./galopinInfo.ts";
import { readCreds } from "./pairing.ts";
import { notPairedMessage, refreshProfile, setupRefusal, type GuardDeps } from "./profileGuard.ts";
import { guardCerea, mayOpenExternally, NavChain, UI_CSP, type GuardState } from "./navGuard.ts";
import { resolveUiFile, UI_ORIGIN } from "./uiProtocol.ts";
import { awayFromChat, homeUrl } from "../shared/home.ts";
import { cappedFetch, iconFetcher } from "./probeFetch.ts";
import {
	activeProfile,
	lacksIdentity,
	probeMissingIdentity,
	withIdentity,
	addProfile,
	ceraePartition,
	panelPartition,
	profileGalopinDir,
	removeProfile,
	reconcileDefault,
	renameProfile,
	saveStore,
	setPanelWidth,
	dismissPanelNote,
	switchTo,
	loadStore,
	type Profile,
	type Store,
} from "./profiles.ts";
import { discoverServer, ServerError } from "./server.ts";
import { windowShowing } from "./windowShowing.ts";
import { describeChildGone, describeRenderGone, describeUnresponsive } from "./processGone.ts";
import { trayLabels, TRAY_OPEN, TRAY_QUIT } from "./trayMenu.ts";
import {
	bootoutNotLoaded,
	connectorFound,
	connectorNoticeDue,
	loginDefaultDue,
	loginSettledAtStart,
	REMOVE_OR_KEEP,
	SERVICE_DIALOG,
	serviceChoice,
	serviceNoticeDue,
	startsHidden,
	stopMessage,
	stopOutcome,
	trayNote,
	trayNoticeDue,
	trayNoticeText,
	isRemoveChoice,
} from "./desktopOnly.ts";
import {
	listProcesses,
	parseEnv,
	restartedAfterStop,
	scanOtherGalopins,
	stillTheSameProcess,
	type OtherGalopin,
} from "./galopinScan.ts";
import { statusNotifierOnBus, trayUsable } from "./trayHost.ts";
import {
	CHANNELS,
	IpcError,
	validate,
	type AppState,
	type Calls,
	type Channel,
	type GalopinInfo,
	type Pane,
} from "../shared/ipc.ts";

// Test hooks exist only in an unpackaged run: a packaged app ignores these variables.
const TEST = !app.isPackaged && process.env.CEREA_DESKTOP_TEST === "1";

// The app's own settings, and nothing else, live in userData; a test points it elsewhere.
if (process.env.CEREA_DESKTOP_USER_DATA)
	app.setPath("userData", process.env.CEREA_DESKTOP_USER_DATA);

let win: BrowserWindow | undefined;
let ceraeView: WebContentsView | undefined;
let panel: BrowserPanel | undefined;
let galopin: Galopin;
let bridgeServer: BridgeServer | undefined;
/**
 * The one bridge start. createWindow can run again while the first start is still pending (macOS
 * reopening the app): both calls share this start, so the socket is bound once. A failed start
 * leaves the panel off and is logged once.
 */
const startBridge = startOnce(
	() =>
		startBridgeServer(router, {
			runDir: join(app.getPath("userData"), "run"),
			uid: process.getuid?.() ?? 0,
			control,
			active: () => store.active,
		}),
	(err) => line(`The browser panel is off: ${err instanceof Error ? err.message : String(err)}`)
);
/** The chat's own link to this profile's browser panel (ADR 0122); none while no profile is shown. */
let windowBrowser: WindowBrowser | undefined;
let store: Store = { active: null, profiles: [] };
const router = new BridgeRouter();
/** Profile operations (switch, add, remove) run one at a time, in order. */
const ops = new Mutex();
let nodeBinDir: string | undefined;
const guard: GuardState = { origin: "" };
const control = new Control();
// The browser runtime starting on a task opens the panel (a user who closes it keeps the task going).
control.onTaskStart(() => {
	if (cur() && !(panelUi.open && panelUi.pane === "browser"))
		setPanel({ open: true, pane: "browser" });
});
let bridgeConnected = false;
/** galopin's output, kept per profile: one profile's sign-in problem is never read from another's lines. */
const logs = new ProfileLogs();
const logOf = (id: string | undefined): string[] => logs.get(id);

const uiDir = () => join(__dirname, "..", "renderer");

function push(event: string, data: unknown): void {
	if (win && !win.isDestroyed()) win.webContents.send(`ev:${event}`, data);
}
let galopinVersion = "";
/** galopin as run by the app: the stable copy in the app's data directory (see stableGalopin.ts). */
let galopinBin: string | undefined;

/** Makes the stable copy and re-points what an AppImage run wrote (shims, the service unit). */
function prepareGalopin(): void {
	const bundled = findGalopin({
		resources: process.resourcesPath,
		devRoot: join(__dirname, "..", ".."),
		packaged: app.isPackaged,
	});
	if (!bundled) return;
	try {
		const userData = app.getPath("userData");
		galopinBin = ensureStableGalopin({ bundled, userData });
		const changed = migrateGalopinPaths({
			stable: galopinBin,
			resourcesGalopin: bundled,
			installDirs: [join(userData, "shims"), stableDir(userData)],
			home: homedir(),
			xdgConfigHome: process.env.XDG_CONFIG_HOME,
		});
		if (changed.some((f) => f.endsWith(".service"))) {
			spawn("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }).on("error", () => {});
		}
		if (changed.length > 0)
			line(`Re-pointed ${changed.length} galopin file(s) to the app's own copy.`);
	} catch (err) {
		line(`galopin is off: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/** Where `galopin setup` keeps its commands and shims: the app's own, stable (the app's galopin may live in a mount that moves). */
const shimDir = () => stableDir(app.getPath("userData"));

function lineFor(profileId: string | undefined, l: string): void {
	logs.add(profileId, l);
	if ((profileId ?? APP_LOG) === (cur()?.id ?? APP_LOG)) push("output", l);
}
/** App-level lines (and the active profile's, for bridge and switch messages). */
function line(l: string): void {
	lineFor(cur()?.id, l);
}

function appState(): AppState {
	return {
		server: cur()?.server ?? null,
		profiles: store.profiles.map((p) => ({
			id: p.id,
			name: p.name,
			address: p.server.address,
			...(p.server.icon ? { icon: p.server.icon } : {}),
			active: p.id === store.active,
		})),
		galopin: {
			available: galopin.available,
			paired: galopin.paired(),
			pairedAddress: galopin.pairedAddress(),
			running: galopin.running,
		},
		browser: panel
			? panel.state()
			: { tabs: [], mode: control.mode, agentBusy: false, connected: false },
		platform: process.platform,
		startAtLogin: loginEnabled(),
		panel: {
			open: panelUi.open && !!cur(),
			pane: panelUi.pane,
			width: currentLayout().panelWidth,
			working: control.agentWorking && !!cur(),
			note: !!cur() && cur()!.panelNoteSeen !== true,
		},
		version: app.getVersion(),
		packaged: app.isPackaged,
		cereaAway: cereaAwayNow(),
		fullScreen: !!win && !win.isDestroyed() && win.isFullScreen(),
		windowShowing: windowShowing(win),
	};
}
function loginEnabled(): boolean {
	return process.platform === "darwin"
		? app.getLoginItemSettings().openAtLogin
		: linuxLoginEnabled();
}
/** Start at login opens the app with --hidden: straight into the tray icon, no window. */
function setLogin(enabled: boolean): void {
	if (process.platform === "darwin")
		app.setLoginItemSettings({ openAtLogin: enabled, args: enabled ? ["--hidden"] : [] });
	else linuxLogin(enabled, { execPath: process.execPath, args: ["--hidden"] });
}

/**
 * At a pairing made in this version, start at login is turned on, a single time (the flag is kept,
 * so a later "off" stands). A start does not do it: a computer paired before is only settled.
 * Not in a test run: it would change the login items of the machine running it.
 */
function applyLoginDefault(pairedNow: boolean): void {
	if (TEST) return;
	if (!loginDefaultDue({ pairedNow, defaultedBefore: !!store.loginDefaulted })) return;
	try {
		setLogin(true);
	} catch (err) {
		line(`Could not turn on start at login: ${String(err)}`);
		return;
	}
	store = { ...store, loginDefaulted: true };
	saveStore(app.getPath("userData"), store);
	pushState();
}

/** At a start: a computer paired before this version is settled, so the pairing default never reaches it. */
function settleLoginAtStart(): void {
	if (TEST) return;
	if (!loginSettledAtStart({ paired: galopin.paired(), defaultedBefore: !!store.loginDefaulted }))
		return;
	store = { ...store, loginDefaulted: true };
	saveStore(app.getPath("userData"), store);
}
const pushState = () => {
	syncOpenPage();
	push("state", appState());
	refreshTray();
};

// ---- the tray icon (the menu bar on a Mac) --------------------------------------------------

/**
 * The tray is created once, after the app is ready, and lives as long as the app: on a Mac it stays
 * when the window is closed, which is how the user sees that Cerea and galopin still run.
 */
let tray: Tray | undefined;
/** The menu as last built, and the text it shows: the menu is rebuilt only when that text changes. */
let trayMenu: Electron.Menu | undefined;
let trayShown = "";
/** The tooltip as set (a Tray has no getter for it). */
let trayTip = "";
/** Set when the app quits (before-quit): a window closing then is not closing into the tray. */
let quitting = false;

/** Whether the tray icon exists: then closing the window leaves the app running. */
const hasTray = (): boolean => !!tray && !tray.isDestroyed();
/** On Linux, no tray host (StatusNotifierWatcher) is on the session bus: no icon can show there. */
let trayNoHost = false;

/** Other galopin copies of this user (a terminal, a service), as last looked for. */
let otherGalopinList: OtherGalopin[] = [];

/** Looks again for other galopin copies. The app's own child and what it started are left out. */
async function refreshOthers(): Promise<void> {
	otherGalopinList = await scanOtherGalopins(galopin?.pid ? [galopin.pid] : []);
	refreshTray();
}

function trayIcon(): Electron.NativeImage {
	// The app's tray mark: a 96 x 36 px template image (48 x 18 pt at 2x), with 1 pt clear on
	// every side. Linux and Windows scale it to the tray's 16 px height.
	const img = nativeImage.createFromPath(
		join(__dirname, "..", "..", "build", "trayTemplate@2x.png")
	);
	if (process.platform === "darwin") {
		// macOS tints a template image for a light or dark menu bar.
		img.setTemplateImage(true);
		return img;
	}
	return img.resize({ height: 16 });
}

/**
 * The window while createWindow is still loading it. Startup (after its tray await) and a second launch
 * or the Dock share this: a call made meanwhile waits for this window and shows it, so only one exists.
 * createWindow sets `win` before its first await, so a window in the making is also `win`.
 */
let windowPending: Promise<void> | undefined;

function focusWindow(): void {
	if (!win || win.isDestroyed()) return;
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
}

/** Shows the window, or creates it when there is none (closed on a Mac, or not yet made at startup). */
function showWindow(): Promise<void> {
	if (windowPending) return windowPending.then(focusWindow);
	if (win && !win.isDestroyed()) {
		focusWindow();
		return Promise.resolve();
	}
	windowPending = createWindow()
		.catch((err: unknown) => line(`Could not open the window: ${String(err)}`))
		.finally(() => {
			windowPending = undefined;
		});
	return windowPending;
}

/** Shows the window, or opens it again when it was closed (the app keeps running on a Mac). */
function openWindow(): void {
	if (!app.isReady()) return;
	void showWindow();
}

/** Keeps the tray's tooltip and menu to the active profile and galopin's state. */
function refreshTray(): void {
	if (!tray || tray.isDestroyed()) return;
	const p = cur();
	const l = trayLabels({
		profile: p?.name,
		server: p?.server.name,
		running: galopin?.running ?? false,
		paired: !!galopin && galopin.paired(),
		other: otherGalopinList[0]?.pid ?? galopin?.lockHolder,
	});
	const shown = `${l.tooltip}\n${l.status}`;
	if (shown === trayShown) return;
	trayShown = shown;
	trayTip = l.tooltip;
	tray.setToolTip(l.tooltip);
	trayMenu = Menu.buildFromTemplate([
		{ label: l.status, enabled: false },
		{ label: TRAY_OPEN, click: openWindow },
		{ type: "separator" },
		{ label: TRAY_QUIT, click: () => app.quit() },
	]);
	tray.setContextMenu(trayMenu);
}

/**
 * Creates the tray once. On Linux it is created only when a tray host is on the session bus: without
 * one `new Tray()` does not throw but no icon shows. Without a tray the app runs without one (see
 * quitWhenAllWindowsClosed and the note in the galopin tab).
 */
async function makeTray(): Promise<void> {
	if (tray) return;
	trayNoHost = !trayUsable(
		process.platform,
		process.platform === "linux" ? await statusNotifierOnBus() : true
	);
	if (trayNoHost) {
		line(
			"No system tray host on this desktop (no StatusNotifierWatcher): the app has no tray icon."
		);
		return;
	}
	try {
		tray = new Tray(trayIcon());
		// On Windows and Linux a click opens the window; on a Mac a click shows the menu.
		if (process.platform !== "darwin") tray.on("click", openWindow);
		refreshTray();
	} catch (err) {
		tray = undefined;
		line(`The menu-bar icon is off: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** What the browser panel shows, told to the server for the model (`openPageOf`): only while open. */
function syncOpenPage(tabs = panel?.state().tabs ?? []): void {
	windowBrowser?.panel(openPageOf(panelUi.open && panelUi.pane === "browser" && !!cur(), tabs));
}

// ---- the Cerea window -----------------------------------------------------------------------

// ---- the tool panel -------------------------------------------------------------------------

/** The tool panel (browser, galopin, profiles) at the right: closed at every start. */
let panelUi: { open: boolean; pane: Pane } = { open: false, pane: "browser" };
/** Each profile keeps its own open state and pane for the session; a fresh start is closed again. */
const panelMemory = new Map<string, { open: boolean; pane: Pane }>();

function currentLayout(): Layout {
	const b = win && !win.isDestroyed() ? win.getContentBounds() : { width: 1360, height: 860 };
	return computeLayout({
		width: b.width,
		height: b.height,
		hasServer: !!cur(),
		open: panelUi.open,
		panelWidth: cur()?.panelWidth ?? PANEL_DEFAULT,
	});
}

/** One place decides where the Cerea view and the browser's pages go, so they cannot overlap. */
function placeCerea(): void {
	const l = currentLayout();
	if (ceraeView) {
		ceraeView.setVisible(!!l.cerea);
		if (l.cerea) ceraeView.setBounds(l.cerea);
	}
	// The panel's pages show only while the panel is open on its Browser pane (and only where the UI says).
	panel?.setLayout({
		...lastRect,
		visible: !!l.panel && panelUi.pane === "browser" && lastRect.width > 0,
	});
}

let widthTimer: NodeJS.Timeout | undefined;
/** Dragging the handle changes the width many times a second; the file is written once, when it settles. */
/** Writes a pending width now (at quit, so a drag just before closing is not lost). */
function flushWidth(): void {
	if (!widthTimer) return;
	clearTimeout(widthTimer);
	widthTimer = undefined;
	saveStore(app.getPath("userData"), store);
}

function saveWidthSoon(): void {
	clearTimeout(widthTimer);
	widthTimer = setTimeout(() => saveStore(app.getPath("userData"), store), 400);
	widthTimer.unref();
}

function setPanel(change: { open?: boolean; pane?: Pane; width?: number }): void {
	const p = cur();
	if (!p) return;
	if (change.pane !== undefined) panelUi.pane = change.pane;
	if (change.open !== undefined) panelUi.open = change.open;
	panelMemory.set(p.id, { ...panelUi });
	if (change.width !== undefined) {
		const b = win?.getContentBounds().width ?? 1360;
		store = setPanelWidth(
			store,
			p.id,
			clampPanelWidth(change.width === 0 ? PANEL_DEFAULT : change.width, b)
		);
		saveWidthSoon();
	}
	placeCerea();
	setMenu();
	pushState();
}

/** Ctrl or Cmd with Shift and B: the browser panel opens, or closes if it is the one showing. */
function toggleBrowser(): void {
	setPanel({ open: !(panelUi.open && panelUi.pane === "browser"), pane: "browser" });
}

function makeCereaView(profile: Profile): WebContentsView {
	const view = new WebContentsView({
		// The deployment's own page: no Node, sandboxed, its own storage. Its one preload exposes
		// the narrow browser bridge, and only to the main frame on this profile's origin (ADR 0122).
		webPreferences: {
			preload: join(__dirname, "..", "preload", "cerea.js"),
			additionalArguments: [
				`--cerea-origin=${profile.server.origin}`,
				`--cerea-base=${basePathOf(profile)}`,
			],
			partition: ceraePartition(profile.id),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			backgroundThrottling: true,
			devTools: !app.isPackaged,
		},
	});
	const wc = view.webContents;
	// Where each navigation chain started, and where its hops go: the URL the view is loaded at
	// (the initial `loadURL`, which fires no `will-navigate`), then each allowed hop. The view's own
	// URL cannot be used here: while the first load's redirects are still running nothing is
	// committed, so it would read the empty page instead of the last page the chain started from.
	const chain = new NavChain(profile.server.address + "/");
	const apply = (r: ReturnType<typeof guardCerea>) => {
		if (r.excursion !== undefined) guard.excursion = r.excursion ?? undefined;
	};
	// A sign-in step the app does not follow is said in the log: the window stays on the provider's
	// page and the system browser opens, which alone does not say why.
	const refusedDuringSignIn = (kind: string, url: string) => {
		if (!guard.excursion) return;
		let where = "";
		try {
			where = new URL(url).origin;
		} catch {
			where = "an address that is not a web page";
		}
		line(
			`[sign-in] a ${kind} to ${where} is not followed in the app (a new site by a click, an insecure one, more than the allowed providers, or after 10 minutes): it opens in the system browser`
		);
	};
	wc.on("will-navigate", (e, url) => {
		const r = chain.handle(guard, "navigate", url);
		if (r.decision !== "allow") refusedDuringSignIn("click", url);
		apply(r);
		if (r.decision !== "allow") {
			e.preventDefault();
			if (r.decision === "external" && mayOpenExternally(url)) void shell.openExternal(url);
		}
	});
	wc.on("will-redirect", (e, url, _inPlace, isMainFrame) => {
		// Only the main frame's redirects are the window's (`NavChain.redirect`).
		const r = chain.redirect(guard, url, isMainFrame);
		if (!r) return;
		if (r.decision !== "allow") refusedDuringSignIn("redirect", url);
		apply(r);
		if (r.decision !== "allow") {
			e.preventDefault();
			if (r.decision === "external" && mayOpenExternally(url)) void shell.openExternal(url);
		}
	});
	wc.setWindowOpenHandler(({ url }) => {
		const r = chain.handle(guard, "window-open", url);
		if (r.decision === "allow") void wc.loadURL(url);
		else if (r.decision === "external" && mayOpenExternally(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	// The header's "Back to chat" follows the page: shown away from the chat, hidden on it. Only a
	// change is pushed (a single-page app navigates in-page often).
	let wasAway = false;
	const followAway = () => {
		const now = cereaAwayNow();
		if (now !== wasAway) ((wasAway = now), pushState());
	};
	wc.on("did-navigate", followAway);
	wc.on("did-navigate-in-page", followAway);
	const ses = session.fromPartition(ceraePartition(profile.id));
	// What Cerea may ask the OS for: the clipboard (copy buttons) and notifications.
	// Only the chosen server itself (not the identity provider, not a frame of another origin) is asked.
	const granted = (perm: string, origin: string | undefined) =>
		["clipboard-sanitized-write", "notifications"].includes(perm) &&
		!!origin &&
		origin === guard.origin;
	ses.setPermissionRequestHandler((_wc, perm, cb, details) => {
		let o: string | undefined;
		try {
			o = new URL(details.requestingUrl).origin;
		} catch {
			o = undefined;
		}
		cb(granted(perm, o));
	});
	ses.setPermissionCheckHandler((_wc, perm, requestingOrigin) => granted(perm, requestingOrigin));
	return view;
}

const cur = (): Profile | undefined => activeProfile(store);

/**
 * Shows the active profile: a new Cerea view on that profile's own session (the old one is
 * closed), the guard for its origin and identity provider, a new browser panel on its own
 * session behind the bridge, and its galopin. With no profile, nothing of Cerea is loaded.
 */
function loadActive(): void {
	const p = cur();
	// The old panel goes on every path, including the last profile having been removed.
	disposeWindowBrowser();
	panel?.dispose();
	panel = undefined;
	bridgeServer?.setActive(p?.id ?? null);
	if (ceraeView && win) {
		try {
			win.contentView.removeChildView(ceraeView);
			ceraeView.webContents.close();
		} catch {
			// the window is closing
		}
		ceraeView = undefined;
	}
	guard.origin = p?.server.origin ?? "";
	guard.idp = p?.server.idp;
	guard.excursion = undefined;
	control.set("agent");
	if (win && p) {
		ceraeView = makeCereaView(p);
		// Under the browser panel's views: they are added after, so they stay on top.
		win.contentView.addChildView(ceraeView, 0);
		void ceraeView.webContents.loadURL(p.server.address + "/").catch(() => {});
		panel = new BrowserPanel(
			win,
			control,
			(st) => (syncOpenPage(st.tabs), push("state", { ...appState(), browser: st })),
			() => bridgeConnected,
			panelPartition(p.id),
			() => ceraeView?.webContents.focus()
		);
		panel.setLayout(lastRect);
		control.panelShowing = () => panel?.showing ?? false;
		router.set(new CdpBridge(panel, control, (m) => line(`[bridge] ${m}`)));
		startWindowBrowser(p);
	} else {
		panel = undefined;
		router.set(undefined);
	}
	// A running galopin is kept: closing the window does not stop it (the computer stays paired), so
	// opening the window again must not orphan it. A switch stops it first (switchTo).
	if (!galopin.running) galopin = makeGalopin(p);
	// Closed unless this profile had it open this session, or a task is running right now.
	panelUi = p
		? { ...(panelMemory.get(p.id) ?? { open: false, pane: "browser" as Pane }) }
		: { open: false, pane: "browser" };
	if (p && control.working) panelUi = { open: true, pane: "browser" };
	win?.setTitle(p ? `Cerea \u2014 ${p.name}` : "Cerea");
	setMenu();
	placeCerea();
	pushState();
}

let lastRect = { x: 0, y: 0, width: 0, height: 0, visible: false };

// ---- the window browser: the chat drives this app's own panel, no galopin (ADR 0122) -----------

function disposeWindowBrowser(): void {
	void windowBrowser?.dispose();
	windowBrowser = undefined;
}

/** One runtime per profile, started with its Cerea view, stopped when the view goes. */
function startWindowBrowser(p: Profile): void {
	// A profile saved before the server named its session cookie asks once; a key waits for the answer.
	let cookieProbe: Promise<void> | undefined;
	windowBrowser = new WindowBrowser({
		dir: join(app.getPath("userData"), "winbrowser", p.id),
		// Its own endpoint (a second secret on the same bridge): a refusal of this runtime is its own.
		endpointFile: () => bridgeServer?.windowEndpointFile(p.id),
		onLinked: () => syncOpenPage(),
		runtime: findRuntime({
			resources: process.resourcesPath,
			devRoot: join(__dirname, "..", ".."),
			packaged: app.isPackaged,
		}),
		// The cookie's name is the server's own word (enroll.json, stored with the profile); the page
		// never names it. The URL carries the base path so a cookie with `Path=/chat` is found.
		cookieName: async () => {
			await cookieProbe;
			return (
				store.profiles.find((q) => q.id === p.id)?.server.sessionCookie ?? p.server.sessionCookie
			);
		},
		readCookies: async (name) =>
			(
				await session
					.fromPartition(ceraePartition(p.id))
					.cookies.get({ url: `${p.server.address}/`, name })
			).map((c) => ({
				value: c.value,
				httpOnly: c.httpOnly === true,
				secure: c.secure === true,
				hostOnly: c.hostOnly === true,
				domain: c.domain ?? "",
				path: c.path ?? "",
			})),
		https: p.server.origin.startsWith("https:"),
		host: new URL(p.server.origin).hostname,
		postToPage: (json) => {
			const frame = ceraeView?.webContents.mainFrame;
			// Only to the Cerea page itself: not to another page the view may be showing.
			if (frame && ceraeOrigin(frame.url) === p.server.origin)
				frame.send("winbrowser:message", json);
		},
		// Same as a galopin runtime task (#377): a sign of life opens the panel on the Browser tab and
		// drives "Browser working" (`control.onTaskStart`).
		onTask: () => control.touch(),
		// The task is over (`end_task`): a second runtime may take the browser now, not after 30 s.
		taskEnded: () => control.taskEnded(),
		busyRefused: () => control.recentlyRefused(20_000),
		log: line,
	});
	windowBrowser.start();
	if (!p.server.sessionCookie) {
		cookieProbe = probe(p.server.address)
			.then((info) => {
				if (!info.sessionCookie) return;
				store = {
					...store,
					profiles: store.profiles.map((q) =>
						q.id === p.id ? { ...q, server: { ...q.server, sessionCookie: info.sessionCookie } } : q
					),
				};
				saveStore(app.getPath("userData"), store);
			})
			.catch((err) =>
				line(
					`Could not read this server's session cookie for the browser panel: ${err instanceof Error ? err.message : String(err)}`
				)
			);
	}
}

/** The profile's base path (`""` or `"/chat"`), with no trailing slash. */
function basePathOf(p: Profile): string {
	try {
		return new URL(p.server.address).pathname.replace(/\/+$/, "");
	} catch {
		return "";
	}
}

/**
 * Back to the chat in the Cerea view (the header's "Back to chat", the Window menu's "Return to
 * Cerea"): from another page of the server (the console) the chat is loaded again; on the chat,
 * it only takes the keyboard focus.
 */
function cereaHome(): void {
	const p = cur();
	const wc = ceraeView?.webContents;
	if (!p || !wc) return;
	if (cereaAwayNow())
		void wc
			.loadURL(p.server.address + "/")
			.catch((err: unknown) =>
				line(`Could not load the chat again: ${err instanceof Error ? err.message : String(err)}`)
			);
	wc.focus();
}

/** Whether the Cerea view is on another page of the server, outside the chat and its sign-in. */
function cereaAwayNow(): boolean {
	const p = cur();
	return awayFromChat(
		ceraeView?.webContents.getURL(),
		p?.server.address,
		p?.server.issuer ?? p?.server.idp
	);
}

function ceraeOrigin(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

/** The two IPC channels of the Cerea view's preload; every message is checked as it arrives. */
function registerWindowBrowserIpc(): void {
	const allowed = (e: { sender: unknown; senderFrame?: { url: string } | null }) => {
		const p = cur();
		return (
			!!p &&
			fromCereaPage(e, {
				view: ceraeView,
				origin: p.server.origin,
				basePath: basePathOf(p),
				profileActive: store.active === p.id,
			})
		);
	};
	ipcMain.on("winbrowser:available", (e) => {
		const ok = allowed(e) && !!windowBrowser?.available;
		if (!ok)
			line(
				`[window browser] the page asked for the app's browser and was told no: ${
					!windowBrowser ? "no window browser for this profile" : windowBrowser.unavailableWhy
				}`
			);
		e.returnValue = ok;
	});
	ipcMain.on("winbrowser:send", (e, json: unknown) => {
		if (allowed(e)) windowBrowser?.handleFromPage(json);
	});
}

/** A galopin for a profile: the first uses galopin's default directory, the others their own (`--creds`). */
function makeGalopin(p: Profile | undefined): Galopin {
	const dir = p ? profileGalopinDir(app.getPath("userData"), p) : undefined;
	if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
	mkdirSync(shimDir(), { recursive: true, mode: 0o700 });
	const g = new Galopin(
		galopinBin,
		(l) => lineFor(p?.id, l),
		galopinEnv(process.env, shimDir()),
		pushState,
		dir ? join(dir, "credentials.json") : undefined,
		p
			? {
					origin: p.server.origin,
					idp: p.server.idp,
					issuer: p.server.issuer,
					clientId: p.server.clientId,
				}
			: undefined
	);
	if (nodeBinDir) g.useNode(nodeBinDir);
	return g;
}

// ---- IPC ------------------------------------------------------------------------------------

function fromUi(e: IpcMainInvokeEvent): boolean {
	return (
		!!win &&
		e.sender === win.webContents &&
		e.senderFrame === win.webContents.mainFrame &&
		(e.senderFrame?.url ?? "").startsWith(`${UI_ORIGIN}/`)
	);
}

type Handler<C extends Channel> = (arg: Calls[C]) => Promise<unknown> | unknown;

async function confirm(message: string, detail: string, button: string): Promise<boolean> {
	if (TEST) return process.env.CEREA_DESKTOP_TEST_CONFIRM === "1";
	// A switch from the menu can ask with no window open (macOS): the dialog then has no parent.
	const options: Electron.MessageBoxOptions = {
		type: "question",
		message,
		detail,
		buttons: [button, "Cancel"],
		defaultId: 1,
		cancelId: 1,
	};
	const r =
		win && !win.isDestroyed()
			? await dialog.showMessageBox(win, options)
			: await dialog.showMessageBox(options);
	return r.response === 0;
}

const netFetch = (
	url: string,
	init: { signal: AbortSignal; redirect: "manual"; credentials: "omit" }
) => net.fetch(url, init);
const fetchForProbe = cappedFetch(netFetch);
const probe = (address: string) => discoverServer(address, fetchForProbe, iconFetcher(netFetch));

const handlers: { [C in Channel]: Handler<C> } = {
	"server:get": () => cur()?.server ?? null,
	"server:probe": async ({ address }) => probe(address),
	"profile:add": async ({ address, name }) => {
		const server = await probe(address);
		return ops.run(async () => {
			const { store: next, profile } = addProfile(store, server, name);
			const first = store.profiles.length === 0;
			store = next;
			reconcile();
			saveStore(app.getPath("userData"), store);
			registerEndpoint(store.profiles.find((x) => x.id === profile.id) ?? profile);
			if (first) loadActive();
			else await doSwitch(profile.id);
			setMenu();
			pushState();
			return profile.id;
		});
	},
	"profile:switch": async ({ id }) => {
		await switchProfile(id);
		return id;
	},
	"profile:rename": ({ id, name }) => {
		store = renameProfile(store, id, name);
		saveStore(app.getPath("userData"), store);
		win?.setTitle(cur() ? `Cerea \u2014 ${cur()!.name}` : "Cerea");
		setMenu();
		pushState();
	},
	"profile:remove": async ({ id }) => removeProfileFlow(id),
	"galopin:status": async () => (await galopin.exec(["status"])).output,
	"galopin:pair": async (o) => {
		const p = cur();
		if (!p) throw new IpcError("Choose a server first.");
		const r = await galopin.exec(enrollArgs(p.server.address, o));
		if (r.code === 0) {
			galopin.start();
			applyLoginDefault(true);
		}
		pushState();
		return r.code === 0 ? "Paired." : `Pairing failed (exit ${r.code}).`;
	},
	"galopin:start": () => {
		galopin.start();
		setTimeout(pushState, 500);
	},
	"galopin:stop": async () => {
		await galopin.stop();
		pushState();
	},
	"galopin:launch": async ({ tool, dir }) => {
		let cwd = dir;
		if (!cwd) {
			const r = await dialog.showOpenDialog(win!, {
				properties: ["openDirectory"],
				defaultPath: homedir(),
			});
			if (r.canceled || !r.filePaths[0]) return "Cancelled.";
			cwd = r.filePaths[0];
		}
		return galopin.launchInTerminal(withCreds(launchArgs(tool), galopin.credsPath), cwd).message;
	},
	"galopin:setup": async ({ tool, remove, makeDefault }) => {
		if (
			remove &&
			!(await confirm(
				`Remove ${tool}-galopin?`,
				"Deletes the command and shim galopin made for this tool.",
				"Remove"
			))
		)
			return "Cancelled.";
		if (
			makeDefault &&
			!(await confirm(
				`Make ${tool} go through galopin?`,
				"Adds a shim directory you put first on PATH; no shell file is edited.",
				"Set up"
			))
		)
			return "Cancelled.";
		return (await galopin.exec(setupArgs(tool, remove, makeDefault))).output;
	},
	"galopin:stop-other": async ({ pid }) => {
		const known = otherGalopinList.find((g) => g.pid === pid);
		if (!known?.command) throw new IpcError("That galopin is not running here any more.");
		const ok = await confirm(
			`Stop the galopin with PID ${pid}?`,
			`It runs: ${known.command}\n\nIt was started outside Cerea (in a terminal or as a service). It is stopped with SIGTERM; then Cerea's own galopin starts.`,
			"Stop it"
		);
		if (!ok) return "Cancelled.";
		// Re-checked right before the signal: a PID can be reused by another process in the meantime.
		const uid = process.getuid?.() ?? -1;
		if (!stillTheSameProcess(await listProcesses(), known, uid)) {
			await refreshOthers();
			throw new IpcError("That galopin changed or has stopped; nothing was stopped.");
		}
		try {
			process.kill(pid, "SIGTERM");
		} catch (err) {
			throw new IpcError(`Could not stop it: ${String(err)}`);
		}
		let gone = false;
		for (let i = 0; i < 50 && !gone; i++) {
			await new Promise((r) => setTimeout(r, 100));
			gone = !(await listProcesses()).some((r) => r.pid === pid);
		}
		// A KeepAlive or a service restarts a galopin under a new PID: looked for again after 3 s.
		let restarted = false;
		if (gone) {
			await new Promise((r) => setTimeout(r, 3000));
			restarted = restartedAfterStop(
				await listProcesses(),
				known,
				uid,
				galopin.pid ? [galopin.pid] : []
			);
		}
		await refreshOthers();
		const outcome = stopOutcome({ gone, restarted });
		if (outcome === "restarted" && galopin.serviceInstalled()) await askAboutService(true);
		// Cerea's own galopin starts only when nothing else holds the pairing now.
		if (outcome === "stopped" && !otherGalopinList.length && galopin.paired() && !TEST)
			galopin.start();
		pushState();
		return stopMessage(outcome);
	},
	"galopin:browser-setup": async () => {
		if (!bridgeServer) throw new IpcError("The browser panel is not ready.");
		// The Node the app ships, unless this is a development run: then the one on PATH.
		const node = ensureNode({
			resources: process.resourcesPath,
			userData: app.getPath("userData"),
		});
		if (node) {
			nodeBinDir = node.binDir;
			galopin.useNode(node.binDir);
			line(`Using the app's own Node ${node.version}.`);
		}
		const file = bridgeServer.endpointFile(cur()?.id ?? "");
		if (!file) throw new IpcError("This profile's browser panel is not ready.");
		const a = await galopin.exec(["browser", "setup", "--connect-file", file]);
		if (a.code !== 0) return a.output;
		return (await galopin.exec(["browser", "enable"])).output;
	},
	"galopin:edit-connectors": async () => {
		const file = join(galopin.configDir(), "mcp.json");
		if (!existsSync(file)) {
			mkdirSync(galopin.configDir(), { recursive: true, mode: 0o700 });
			writeFileSync(file, '{"mcpServers": {}}\n', { mode: 0o600 });
		}
		const err = await shell.openPath(file);
		return err || "Opened. Saved changes are picked up automatically.";
	},
	"galopin:logs": () => logOf(cur()?.id).join("\n"),
	"galopin:info": async () => {
		const g = galopin;
		const p = cur();
		const pairing = g.pairing();
		await refreshOthers();
		const mcp = mcpSummary(join(g.configDir(), "mcp.json"));
		if (!galopinVersion && g.available) {
			galopinVersion =
				(await g.exec(["version"], { quiet: true })).output.trim().split("\n")[0] ?? "";
		}
		const info: GalopinInfo = {
			version: galopinVersion,
			pairing: pairing.state,
			otherAddress: pairing.state === "other" ? pairing.address : "",
			signIn: signInState(logOf(p?.id)),
			ownsDefault: !!p?.defaultGalopin,
			defaultOwner: store.profiles.find((x) => x.defaultGalopin)?.name ?? "",
			running: g.running,
			profileName: p?.name ?? "",
			serverName: p?.server.name ?? "",
			tools: toolsInfo({ path: process.env.PATH ?? "", home: homedir(), installDir: shimDir() }),
			shimDir: join(shimDir(), "galopin-shims"),
			browser: { configured: mcp.browser },
			connectors: mcp.connectors,
			// The lock's holder is listed even when the scan did not see it (no ps here): its command is unknown.
			otherGalopins: [
				...otherGalopinList,
				...(g.lockHolder !== undefined && !otherGalopinList.some((o) => o.pid === g.lockHolder)
					? [{ pid: g.lockHolder, command: "", started: null, fromConnector: false }]
					: []),
			].map((o) => ({ pid: o.pid, command: o.command, fromConnector: o.fromConnector })),
			trayNote: trayNote({ platform: process.platform, hasTray: hasTray(), noHost: trayNoHost }),
		};
		return info;
	},
	"galopin:signin": async () => {
		const r = await galopin.exec(["auth", "login"]);
		if (r.code === 0) {
			line("Signed in again.");
			if (galopin.paired() && !TEST) galopin.start();
		}
		pushState();
		return r.code === 0 ? "Signed in." : `Sign-in failed (exit ${r.code}).`;
	},
	"app:copy": ({ text }) => clipboard.writeText(text),
	"browser:layout": (rect) => {
		lastRect = rect;
		placeCerea();
	},
	"panel:set": (change) => setPanel(change),
	"panel:note-dismiss": () => {
		const p = cur();
		if (!p) return;
		store = dismissPanelNote(store, p.id);
		saveStore(app.getPath("userData"), store);
		pushState();
	},
	"browser:open": ({ url }) => panel?.openForUser(url),
	"browser:tab": ({ action, id }) =>
		action === "activate" ? panel?.activate(id) : panel?.close(id),
	"browser:nav": ({ action }) =>
		panel?.navigate(action, cur() ? homeUrl(cur()!.server.address) : undefined),
	// The user's own action from the panel's toolbar: never a runtime or agent tool, so it is not
	// reachable over the bridge.
	"browser:clear-site": ({ host }) => panel?.clearActiveSiteData(host) ?? false,
	// Only this button is an explicit hand-back (the task may take its own tabs back, ADR 0128).
	"browser:control": ({ mode }) => (mode === "agent" ? control.handBack() : control.set(mode)),
	"app:state": () => appState(),
	"app:login": ({ enabled }) => {
		setLogin(enabled);
		pushState();
		return enabled;
	},
	"app:cerea-home": () => cereaHome(),
	"app:open-cerea": () => {
		const a = cur()?.server.address;
		if (a && mayOpenExternally(a)) void shell.openExternal(a);
	},
};

// These act on "the" galopin: queued behind any switch, so none reaches a profile that is being left.
serialize(
	ops,
	handlers,
	[
		"galopin:start",
		"galopin:stop",
		"galopin:pair",
		"galopin:browser-setup",
		"galopin:signin",
		"galopin:launch",
		"galopin:setup",
		"galopin:edit-connectors",
	] as const,
	async (key, arg) => {
		// Every time, not only at start: galopin's default directory can change while the app runs.
		await refreshProfile(guardDeps());
		if (key === "galopin:setup") {
			// The shims follow galopin's default pairing: only the profile that owns it may change them.
			const why = setupRefusal(store, cur());
			if (why) throw new IpcError(why);
		}
		const needsPairing =
			key === "galopin:start" ||
			key === "galopin:signin" ||
			key === "galopin:browser-setup" ||
			key === "galopin:launch" ||
			key === "galopin:setup";
		if (!needsPairing) return;
		const msg = notPairedMessage(galopin.pairing(), cur()?.server.name ?? "this server");
		if (msg) throw new IpcError(msg);
	}
);

/** A profile only keeps galopin's default directory if the pairing in it is for its own server. */
function reconcile(): void {
	const before = store;
	store = reconcileDefault(
		store,
		readCreds(join(galopinConfigDir(process.env), "credentials.json"))
	);
	if (store !== before) saveStore(app.getPath("userData"), store);
}

/**
 * A profile stored before the exact issuer and client id were kept is probed once, so an older
 * pairing (one with no recorded Cerea address) can be matched on them; until then it is not this
 * profile's. The probe is the same public request as when the server was chosen.
 */
async function ensureIdentity(): Promise<void> {
	// Probed outside the queue (the network can take seconds); applied and rechecked inside it, so it
	// cannot overlap a profile switch or another galopin action.
	const found = await probeMissingIdentity(store, probe);
	if (found.length === 0) return;
	await ops.run(async () => {
		const before = store;
		for (const { id, info } of found) store = withIdentity(store, id, info);
		if (store !== before) saveStore(app.getPath("userData"), store);
		if (!galopin.running) galopin = makeGalopin(cur());
		await refreshProfile(guardDeps());
		pushState();
	});
}

function guardDeps(): GuardDeps {
	return {
		getStore: () => store,
		setStore: (s) => {
			store = s;
			saveStore(app.getPath("userData"), store);
		},
		defaultCreds: () => readCreds(join(galopinConfigDir(process.env), "credentials.json")),
		stopGalopin: () => galopin.stop(),
		rebuild: () => {
			const p = cur();
			galopin = makeGalopin(p);
			if (p) registerEndpoint(p);
			setMenu();
			pushState();
		},
	};
}

function registerIpc(): void {
	for (const channel of CHANNELS) {
		ipcMain.handle(channel, async (e, raw: unknown) => {
			if (!fromUi(e)) throw new IpcError("not allowed");
			try {
				const arg = validate(channel, raw);
				return await (handlers[channel] as Handler<Channel>)(arg as never);
			} catch (err) {
				// Only the message crosses: a plain string, never a stack or an object of ours.
				throw new Error(err instanceof Error ? err.message : String(err));
			}
		});
	}
}

/** A menu for copy and paste and window keys; no View menu, so no DevTools in a packaged app. */
function setMenu(): void {
	const profiles: Electron.MenuItemConstructorOptions = {
		label: "Profiles",
		submenu: store.profiles.map((p, i) => ({
			label: p.name,
			type: "radio" as const,
			checked: p.id === store.active,
			accelerator: i < 9 ? `CmdOrCtrl+Shift+${i + 1}` : undefined,
			click: () => void switchProfile(p.id).catch((e) => line(`Switch failed: ${String(e)}`)),
		})),
	};
	// The browser panel is in the Window menu (a packaged app has no View menu).
	const windowMenu: Electron.MenuItemConstructorOptions = {
		label: "Window",
		submenu: [
			{
				id: "toggle-browser",
				label: panelUi.open && panelUi.pane === "browser" ? "Hide Browser" : "Show Browser",
				accelerator: "CmdOrCtrl+Shift+B",
				enabled: !!cur(),
				click: () => toggleBrowser(),
			},
			{
				id: "return-to-cerea",
				label: "Return to Cerea",
				accelerator: "CmdOrCtrl+Shift+H",
				enabled: !!cur() && !!ceraeView,
				click: () => cereaHome(),
			},
			{ type: "separator" },
			{ role: "minimize" },
			...(process.platform === "darwin"
				? [{ role: "zoom" as const }, { role: "front" as const }]
				: []),
			{ role: "close" },
			// On macOS the app menu has Quit; elsewhere this is Ctrl+Q.
			...(process.platform === "darwin" ? [] : [{ role: "quit" as const }]),
		],
	};
	const template: Electron.MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
		{ role: "editMenu" },
		...(store.profiles.length > 1 ? [profiles] : []),
		windowMenu,
		...(app.isPackaged ? [] : [{ role: "viewMenu" as const }]),
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Removes the galopin background service (a LaunchAgent or a systemd user unit), and says so in the galopin tab. */
async function removeService(): Promise<void> {
	try {
		const r = await galopin.exec(serviceArgs("uninstall"));
		line(
			r.code === 0
				? "Removed the galopin background service: galopin now runs only inside Cerea."
				: `Could not remove the galopin background service (exit ${r.code}).`
		);
	} catch (err) {
		line(`Could not remove the galopin background service: ${String(err)}`);
	}
}

/**
 * The one-time dialogs asked in a test run (the smoke reads them): what was asked, and the button
 * the test answered with (CEREA_DESKTOP_TEST_DIALOG, default 1: "Keep it"; nothing is removed).
 */
const testDialogs: { message: string; response: number }[] = [];

/** Runs a dialog with the window as its parent when there is one (a start with no window has none). */
async function askDialog(
	options: Electron.MessageBoxOptions
): Promise<Electron.MessageBoxReturnValue> {
	if (TEST) {
		const response = Number(process.env.CEREA_DESKTOP_TEST_DIALOG ?? 1);
		testDialogs.push({ message: String(options.message), response });
		return { response, checkboxChecked: !!options.checkboxChecked };
	}
	return win && !win.isDestroyed()
		? dialog.showMessageBox(win, options)
		: dialog.showMessageBox(options);
}

/**
 * The one-time question about a galopin background service: "Remove it" (the default) or "Keep it".
 * The checkbox, checked by default, turns the app's start at login on instead. `force` asks again
 * after a stop (the service restarted galopin), whatever was answered before.
 */
async function askAboutService(force = false): Promise<void> {
	if (
		!force &&
		!serviceNoticeDue({ installed: galopin.serviceInstalled(), answered: !!store.servicePrompt })
	)
		return;
	const r = await askDialog({
		type: "question",
		message: SERVICE_DIALOG.message,
		detail: SERVICE_DIALOG.detail,
		buttons: [...REMOVE_OR_KEEP],
		defaultId: 0,
		cancelId: 1,
		checkboxLabel: SERVICE_DIALOG.checkbox,
		checkboxChecked: true,
	});
	const c = serviceChoice({ response: r.response, checked: r.checkboxChecked });
	store = {
		...store,
		servicePrompt: c.answer,
		...(c.startAtLogin ? { loginDefaulted: true } : {}),
	};
	saveStore(app.getPath("userData"), store);
	if (c.startAtLogin) {
		try {
			setLogin(true);
		} catch (err) {
			line(`Could not turn on start at login: ${String(err)}`);
		}
	}
	if (c.remove) await removeService();
	pushState();
}

/**
 * The one-time question on a Mac about the retired Cerea connector app: "Remove it" stops its
 * LaunchAgent, deletes the plist, moves the app to the Trash and removes the galopin service it
 * installed (as the service question does). "Keep it" is remembered.
 */
async function askAboutConnector(): Promise<void> {
	const home = homedir();
	const found = connectorFound(home, existsSync);
	const list = [...(found.plist ? [found.plist] : []), ...found.apps];
	if (
		!connectorNoticeDue({
			platform: process.platform,
			found: list,
			answered: !!store.connectorPrompt,
		})
	)
		return;
	const r = await askDialog({
		type: "question",
		message: "The Cerea connector app is retired: Cerea runs galopin now. Remove the connector?",
		detail:
			"The connector's LaunchAgent is stopped and removed, the connector app is moved to the Trash, and the galopin service it installed is removed too.",
		buttons: [...REMOVE_OR_KEEP],
		defaultId: 0,
		cancelId: 1,
	});
	const remove = isRemoveChoice(r.response);
	store = { ...store, connectorPrompt: remove ? "removed" : "kept" };
	saveStore(app.getPath("userData"), store);
	if (!remove) return;
	const uid = process.getuid?.() ?? -1;
	await new Promise<void>((resolve) => {
		execFile(
			"launchctl",
			["bootout", `gui/${uid}/org.cerea.connector`],
			{ timeout: 10000, env: parseEnv() },
			(err, stdout, stderr) => {
				if (err && !bootoutNotLoaded(`${stdout}${stderr}${err.message}`))
					line(`Could not stop the Cerea connector: ${String(stderr || err.message).trim()}`);
				resolve();
			}
		);
	});
	if (found.plist) {
		try {
			rmSync(found.plist, { force: true });
		} catch (err) {
			line(`Could not delete ${found.plist}: ${String(err)}`);
		}
	}
	for (const app_ of found.apps) {
		try {
			await shell.trashItem(app_);
		} catch (err) {
			line(`Could not move ${app_} to the Trash: ${String(err)}`);
		}
	}
	if (galopin.serviceInstalled()) await removeService();
	await refreshOthers();
	pushState();
}

// ---- profiles -------------------------------------------------------------------------------

/**
 * Makes another profile the active one: its galopin runs and the old one does not (the old one is
 * gone before anything of the new starts), the runtime is cut off from the old panel, and the
 * Cerea view and panel are the new profile's own, on their own sessions.
 */
/** Public entry: queued behind any other profile operation. */
function switchProfile(id: string): Promise<void> {
	return ops.run(() => doSwitch(id));
}

async function doSwitch(id: string): Promise<void> {
	const target = store.profiles.find((p) => p.id === id);
	if (!target || store.active === id) return;
	store = await switchTo(store, id, {
		stopGalopin: () => galopin.stop(),
		detachRuntime: () => {
			disposeWindowBrowser();
			router.set(undefined);
			control.set("agent");
		},
		closePanel: () => {
			panel?.dispose();
			panel = undefined;
		},
		loadProfile: (p) => {
			store = { ...store, active: p.id };
			loadActive();
		},
		save: (st) => saveStore(app.getPath("userData"), st),
		startGalopin: async () => {
			if (galopin.paired() && !TEST) galopin.start();
		},
	});
	pushState();
}

/** Removes a profile after a confirmation: its sessions and its pairing on this computer go; the server is not told. */
function removeProfileFlow(id: string): Promise<boolean> {
	return ops.run(() => doRemove(id));
}

async function doRemove(id: string): Promise<boolean> {
	const p = store.profiles.find((x) => x.id === id);
	if (!p) throw new IpcError("No such profile.");
	const ok = await confirm(
		`Remove ${p.name}?`,
		`Its sign-in here and its browser panel's logins are deleted from this computer, and this computer's pairing with it is ${
			p.defaultGalopin
				? "set aside on this computer (the file is kept, renamed)"
				: "deleted from this computer"
		}. The server is not told: this computer's sign-in there stays valid until you remove the computer from that server's Agents panel.`,
		"Remove"
	);
	if (!ok) return false;
	if (store.active === id) {
		const other = store.profiles.find((x) => x.id !== id);
		if (other) await doSwitch(other.id);
		else {
			await galopin.stop();
		}
		if (store.active === id && other) return false; // the switch was declined: nothing removed
	}
	const dir = profileGalopinDir(app.getPath("userData"), p);
	store = removeProfile(store, id);
	saveStore(app.getPath("userData"), store);
	bridgeServer?.removeProfile(id);
	logs.drop(id);
	// Its views are closed first (the last profile's are closed here), and only then its storage is cleared.
	if (!store.active) loadActive();
	if (dir) rmSync(join(dir, ".."), { recursive: true, force: true });
	else makeGalopin(p).unpairLocal();
	await session.fromPartition(ceraePartition(p.id)).clearStorageData();
	await session.fromPartition(panelPartition(p.id)).clearStorageData();
	setMenu();
	pushState();
	return true;
}

/** Gives a profile its own bridge secret and endpoint file, inside that profile's galopin directory. */
function registerEndpoint(p: Profile): void {
	try {
		bridgeServer?.addProfile(p.id, makeGalopin(p).configDir());
	} catch (err) {
		line(
			`The browser panel of ${p.name} is off: ${err instanceof Error ? err.message : String(err)}`
		);
	}
}

// ---- energy -----------------------------------------------------------------------------------

/**
 * Work follows the machine's state. Asleep or locked: the browser panel's pages are frozen at
 * once. On battery, or when macOS reports serious or critical thermal pressure: they are frozen
 * after seconds instead of half a minute. Nothing here polls: these are OS events.
 */
function watchPower(): void {
	const low = () => {
		const thermal = (
			powerMonitor as unknown as { getCurrentThermalState?: () => string }
		).getCurrentThermalState?.();
		return powerMonitor.isOnBatteryPower() || thermal === "serious" || thermal === "critical";
	};
	const update = (now = false) => {
		if (!panel) return;
		panel.lowPower = low();
		panel.scheduleIdle(now);
	};
	update();
	powerMonitor.on("on-battery", () => update());
	powerMonitor.on("on-ac", () => update());
	powerMonitor.on("thermal-state-change", () => update());
	powerMonitor.on("suspend", () => {
		if (panel) panel.lowPower = true;
		update(true);
	});
	powerMonitor.on("lock-screen", () => {
		if (panel) panel.lowPower = true;
		update(true);
	});
	powerMonitor.on("resume", () => update());
	powerMonitor.on("unlock-screen", () => update());
}

// ---- start up -------------------------------------------------------------------------------

function lockDownWebContents(): void {
	app.on("web-contents-created", (_e, wc: WebContents) => {
		// Nothing may attach a <webview>, and every web contents asks the guards above before it navigates.
		wc.on("will-attach-webview", (ev) => ev.preventDefault());
		wc.on("unresponsive", () => line(describeUnresponsive(wc.getURL(), panel?.tabIdOf(wc))));
	});
	// A page, the GPU or a utility process that dies is logged with why: "Target crashed" in the
	// browser panel is otherwise silent.
	app.on("render-process-gone", (_e, wc, details) => {
		const tab = panel?.tabIdOf(wc);
		line(
			describeRenderGone(
				details,
				wc.isDestroyed() ? "" : wc.getURL(),
				tab,
				panel?.recentCommands(tab),
				panel?.summary()
			)
		);
	});
	app.on("child-process-gone", (_e, details) => line(describeChildGone(details)));
}

/**
 * The bridge is the app's, not the window's, like galopin: it is started once. A window opened
 * again on macOS keeps the server already listening on its socket; a second start would try to
 * bind that socket again.
 */
async function ensureBridge(): Promise<void> {
	if (bridgeServer) return;
	// A bridge that cannot start switches the browser panel off, not the app.
	const started = await startBridge();
	if (started) {
		bridgeServer = started;
		for (const p of store.profiles) registerEndpoint(p);
	}
}

async function createWindow(): Promise<void> {
	win = new BrowserWindow({
		width: 1360,
		height: 860,
		minWidth: 900,
		minHeight: 560,
		show: !TEST || process.env.CEREA_DESKTOP_SHOW === "1",
		title: "Cerea",
		...titleBarOptions(process.platform),
		webPreferences: {
			preload: join(__dirname, "..", "preload", "ui.js"),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			backgroundThrottling: true,
			devTools: !app.isPackaged,
		},
	});
	// The UI's policy is a <meta> tag and a header of its own protocol; navigating away is refused.
	win.webContents.on("will-navigate", (e) => e.preventDefault());
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

	win.on("resize", () => {
		placeCerea();
		pushState();
	});
	// Closing the window: the panel and the window browser let go first, before Electron destroys
	// their views (the panel used to lay out views that were already destroyed: an error dialog).
	win.on("close", () => {
		disposeWindowBrowser();
		panel?.dispose();
		panel = undefined;
		router.set(undefined);
		// The Cerea view goes with the window: nothing of the page keeps running while only the tray is left.
		if (ceraeView && win) {
			try {
				win.contentView.removeChildView(ceraeView);
				ceraeView.webContents.close();
			} catch {
				// the window is going
			}
		}
		ceraeView = undefined;
		// Closing into the tray (not quitting) shows the one-time notice, once per computer.
		if (
			trayNoticeDue({
				closingIntoTray: hasTray() && !quitting,
				shownBefore: !!store.trayNoticeShown,
			})
		) {
			store = { ...store, trayNoticeShown: true };
			saveStore(app.getPath("userData"), store);
			if (Notification.isSupported()) new Notification(trayNoticeText(process.platform)).show();
		}
	});
	// Full screen on macOS hides the traffic lights: the header gives their room back.
	win.on("enter-full-screen", pushState);
	win.on("leave-full-screen", pushState);
	win.on("focus", pushState);
	win.on("show", pushState);
	win.on("hide", pushState);
	win.on("minimize", pushState);
	win.on("restore", pushState);
	// The state listener belongs to this window: it goes with it, and a new window adds its own.
	const offControl = control.onChange(pushState);
	// Closed (macOS keeps the app running): nothing may use the window until a new one exists.
	win.on("closed", () => {
		offControl();
		win = undefined;
		ceraeView = undefined;
	});

	await ensureBridge();
	const w = win;
	await w.loadURL(`${UI_ORIGIN}/index.html`);
	// Closed while its page loaded: the next window loads the profile instead.
	if (win === w) loadActive();
}

protocol.registerSchemesAsPrivileged([
	{ scheme: "app", privileges: { standard: true, secure: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();
else {
	// A second launch (the app is already running) opens the window the same way the tray and the Dock do:
	// shown when it exists, created when it was closed.
	app.on("second-instance", () => openWindow());
	app.whenReady().then(async () => {
		lockDownWebContents();
		protocol.handle("app", (req) => {
			const f = resolveUiFile(uiDir(), req.url);
			if (!f) return new Response("not found", { status: 404 });
			return new Response(readFileSync(f.path), {
				headers: { "content-type": f.type, "content-security-policy": UI_CSP },
			});
		});
		// Nothing outside the two named partitions asks the OS for anything.
		session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		setMenu();
		prepareGalopin();
		store = loadStore(app.getPath("userData"));
		reconcile();
		galopin = makeGalopin(cur());
		// Older profiles lack the exact issuer and client id: probed now that the store and galopin exist.
		void ensureIdentity().catch((e) =>
			line(`Could not check this server's sign-in settings: ${String(e)}`)
		);
		registerIpc();
		registerWindowBrowserIpc();
		await makeTray();
		// Opened at login (or with --hidden) and the tray can bring the window back: the tray icon only.
		const hidden = startsHidden({
			argv: process.argv,
			wasOpenedAtLogin:
				process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin,
			hasTray: hasTray(),
		});
		// Shares the window a second launch may already be creating (see showWindow): never a second one.
		if (hidden) await ensureBridge();
		else await showWindow();
		// On a desktop galopin runs only inside the app: a background service left by the old option is
		// asked about once (removed, or kept and remembered), so the two copies do not run together by default.
		await askAboutService();
		await askAboutConnector();
		settleLoginAtStart();
		// Another galopin on this computer (a terminal, a service) is looked for before the app's starts.
		await refreshOthers();
		// A paired computer keeps galopin going while the app is open.
		if (galopin.paired() && !TEST) galopin.start();
		pushState();
		watchPower();
		// No timer refreshes the screen: state is pushed when something changes, and again when the
		// window is looked at (focus; createWindow listens), so a galopin started elsewhere shows up.
		if (TEST) {
			// Loaded only in an unpackaged test run: a packaged app never imports it.
			const { testHooks } = await import("./testHooks.ts");
			testHooks({
				window: () => win,
				cereaView: () => ceraeView,
				panel: () => panel,
				windowBrowser: () => windowBrowser,
				tray: () => tray,
				trayTip: () => trayTip,
				trayMenu: () => trayMenu,
				control,
				handlers,
				appState,
				currentLayout,
				currentProfile: cur,
				store: () => store,
				dialogs: () => testDialogs.slice(),
				panelUi: () => panelUi,
				endpoints: () => store.profiles.map((p) => bridgeServer?.endpointFile(p.id) ?? null),
				galopinAvailable: () => galopin.available,
				logs: () => [...logs.get(undefined), ...(cur() ? logs.get(cur()!.id) : [])],
			});
			process.stdout.write(
				`CEREA_DESKTOP_READY ${bridgeServer?.endpointFile(store.active ?? "")}\n`
			);
		}
	});
	// Closing the last window quits only when there is no tray icon to keep the app running (see
	// quitWhenAllWindowsClosed): with the icon, the app stays, with galopin and the bridge.
	app.on("window-all-closed", () => {
		if (quitWhenAllWindowsClosed(process.platform, hasTray())) app.quit();
	});
	// macOS: a click on the Dock icon with no window open makes one. createWindow runs again; the IPC
	// handlers and the app-wide setup were done once in whenReady and are not repeated.
	app.on("activate", openWindow);
	app.on("before-quit", (e) => {
		if (quitting) return;
		// Let go of the socket and the child before the process ends, not after.
		e.preventDefault();
		quitting = true;
		flushWidth();
		tray?.destroy();
		tray = undefined;
		void Promise.allSettled([
			galopin?.stop(),
			windowBrowser?.dispose(),
			bridgeServer?.close(),
		]).finally(() => app.quit());
	});
}
