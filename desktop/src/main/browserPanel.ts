/**
 * The embedded browser: tabs (WebContentsViews with their own session, apart from the Cerea
 * window's), the user's controls over them, and the `TargetHost` the CDP bridge drives. The
 * bridge is given this object and nothing else, so the Cerea window's webContents are not
 * reachable from the runtime.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	app,
	BrowserWindow,
	WebContentsView,
	session,
	type DownloadItem,
	type WebContents,
} from "electron";
import type { DownloadEvent, Json, PageTarget, TargetHost } from "./cdpBridge.ts";
import type { Control } from "./control.ts";
import { guardPanel } from "./navGuard.ts";
import { withoutElectronToken } from "./panelUserAgent.ts";
import { cookieBelongsToSite, siteOf } from "./siteData.ts";
import { RateLimit } from "./rateLimit.ts";
import type { BrowserState } from "../shared/ipc.ts";

/** The most tabs the panel holds, whoever opens them. */
export const MAX_TABS = 20;

class ElectronPage implements PageTarget {
	private attached = false;
	private eventCbs = new Set<(m: string, p: Json, s?: string) => void>();
	private detachCbs = new Set<() => void>();
	private readonly onMessage = (_e: unknown, method: string, params: Json, sessionId?: string) => {
		for (const cb of this.eventCbs) cb(method, params ?? {}, sessionId || undefined);
	};
	private readonly detachHandler = (_e: unknown, reason?: string) => {
		if (process.env.CEREA_DEBUG) process.stderr.write(`debugger detached: ${reason}\n`);
		this.attached = false;
		this.note(`(detached:${reason})`);
		for (const cb of this.detachCbs) cb();
	};

	constructor(
		/**
		 * The main frame's id: Playwright keys a page's session by it and expects it to equal the target
		 * id. A renderer that died and was reloaded has a new main frame, so the id can change (see
		 * `BrowserPanel.recovered`).
		 */
		public id: string,
		readonly wc: WebContents
	) {}

	/** The last CDP methods sent to this page, newest last: what the page was doing when it died. */
	readonly recent: string[] = [];

	private note(what: string): void {
		this.recent.push(what);
		if (this.recent.length > 16) this.recent.shift();
	}

	send(method: string, params: Json, childSession?: string): Promise<unknown> {
		if (!this.attached) return Promise.reject(new Error("Target closed"));
		this.note(method);
		return this.wc.debugger.sendCommand(method, params, childSession);
	}
	onEvent(cb: (m: string, p: Json, s?: string) => void): () => void {
		this.eventCbs.add(cb);
		return () => this.eventCbs.delete(cb);
	}
	onDetach(cb: () => void): () => void {
		this.detachCbs.add(cb);
		return () => this.detachCbs.delete(cb);
	}
	attach(): void {
		if (this.attached || this.wc.isDestroyed()) return;
		if (!this.wc.debugger.isAttached()) this.wc.debugger.attach("1.3");
		this.attached = true;
		this.wc.debugger.on("message", this.onMessage);
		this.wc.debugger.on("detach", this.detachHandler);
	}
	detach(): void {
		if (!this.attached) return;
		this.attached = false;
		this.eventCbs.clear();
		this.detachCbs.clear();
		if (this.wc.isDestroyed()) return;
		this.wc.debugger.removeListener("message", this.onMessage);
		this.wc.debugger.removeListener("detach", this.detachHandler);
		try {
			this.wc.debugger.detach();
		} catch {
			// already gone
		}
	}
	/**
	 * Freeze or thaw the page (CDP `Page.setWebLifecycleState`): a frozen page runs no timers or
	 * scripts. Uses the bridge's attachment when there is one, else attaches just for the call.
	 */
	async setLifecycle(state: "frozen" | "active"): Promise<void> {
		if (this.wc.isDestroyed()) return;
		this.note(`(lifecycle:${state}:${this.attached ? "bridge-attached" : "own-attach"})`);
		try {
			if (this.attached) {
				await this.wc.debugger.sendCommand("Page.setWebLifecycleState", { state });
				return;
			}
			this.wc.debugger.attach("1.3");
			try {
				await this.wc.debugger.sendCommand("Page.setWebLifecycleState", { state });
			} finally {
				this.wc.debugger.detach();
			}
		} catch {
			// a page that cannot be frozen (loading, crashed) simply keeps running
		}
	}
	/** Starts the first navigation; resolves when the load has stopped (or after 5 s). */
	initialNavigate(url: string): Promise<void> {
		const wc = this.wc;
		if (wc.isDestroyed() || guardPanel(url) !== "allow") return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(done, 5000);
			function done() {
				clearTimeout(timer);
				if (!wc.isDestroyed()) wc.removeListener("did-stop-loading", done);
				resolve();
			}
			wc.once("did-stop-loading", done);
			wc.loadURL(url).catch(done);
		});
	}
	url(): string {
		return this.wc.isDestroyed() ? "" : this.wc.getURL() || "about:blank";
	}
	title(): string {
		return this.wc.isDestroyed() ? "" : this.wc.getTitle();
	}
}

/** Why a tab shows "This page stopped working": its renderer died, or it stopped answering. */
export type TabFault = "crashed" | "unresponsive";

interface Tab {
	page: ElectronPage;
	view: WebContentsView;
	/** Set while the tab shows "This page stopped working"; the tab keeps its address. */
	fault?: TabFault;
	/** A hung renderer is killed first and reloaded when its death is reported (or after a moment). */
	reloadOnGone?: boolean;
	/** The address the tab was on when it stopped, for the Reload button and the state. */
	url?: string;
}

/** A renderer that ended in an orderly way is not a crash. */
export const isCrashReason = (reason: string): boolean => reason !== "clean-exit";

export class BrowserPanel implements TargetHost {
	private readonly tabs = new Map<string, Tab>();
	private activeId?: string;
	private rect = { x: 0, y: 0, width: 0, height: 0, visible: false };
	private downloadDir: string | null = null;
	private readonly created = new Set<(t: PageTarget) => void>();
	private readonly destroyed = new Set<(id: string) => void>();
	private readonly crashed = new Set<(id: string) => void>();
	private readonly downloads = new Set<(d: DownloadEvent) => void>();
	/** Downloads being saved for the runtime, by the guid it was told: what a cancel stops. */
	private readonly saving = new Map<string, DownloadItem>();
	/** Covers the page while the runtime works, so a stray click cannot disturb it. */
	private shield?: WebContentsView;
	/** The window can be seen (not hidden or minimised) and the panel is open. */
	private windowVisible = true;
	private idleTimer?: NodeJS.Timeout;
	private frozen = false;
	/** On battery, asleep or locked: hidden pages are frozen sooner. */
	lowPower = false;

	constructor(
		private readonly win: BrowserWindow,
		private readonly control: Control,
		private readonly emit: (s: BrowserState) => void,
		private readonly isConnected: () => boolean,
		/** This profile's own session: cookies and logins of the panel never reach another profile's. */
		private readonly partition: string,
		/** Keyboard focus goes back to the chat when a page that has it is hidden. */
		private readonly focusChat: () => void = () => {}
	) {
		const ses = session.fromPartition(partition);
		// Session level, so every tab and popup of the panel (navigator.userAgent and the header
		// of its requests) says the same; the Cerea window's own session keeps Electron's default.
		// No accept-languages argument: the app sets none today, and leaving it out keeps them.
		ses.setUserAgent(withoutElectronToken(ses.getUserAgent()));
		// A page in the panel asks for nothing: no camera, location, notifications, clipboard read.
		ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
		ses.setPermissionCheckHandler(() => false);
		// Registered once per panel and removed with it, so switching back and forth does not pile them up.
		this.onDownloadEvent = (_e, item, wc) => this.onWillDownload(item, wc);
		ses.on("will-download", this.onDownloadEvent);
		this.offDownload = () => ses.removeListener("will-download", this.onDownloadEvent);
		this.offControl = control.onChange(() => this.refresh());
		const seen = () => this.setWindowVisible(win.isVisible() && !win.isMinimized());
		win.on("minimize", seen);
		win.on("hide", seen);
		win.on("restore", seen);
		win.on("show", seen);
		this.offWindow.push(
			() => win.removeListener("minimize", seen),
			() => win.removeListener("hide", seen),
			() => win.removeListener("restore", seen),
			() => win.removeListener("show", seen)
		);
	}

	private onDownloadEvent: (e: unknown, item: DownloadItem, wc: WebContents | null) => void;
	private offDownload: () => void = () => {};
	private offControl: () => void = () => {};
	private readonly offWindow: (() => void)[] = [];
	private disposed = false;

	/**
	 * Closes every tab and lets go of the window and the control gate: the panel of a profile that
	 * is left. Nothing of it can be reached afterwards (the bridge is detached first, by the caller).
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.idleTimer);
		this.offControl();
		this.offDownload();
		for (const off of this.offWindow) off();
		for (const id of [...this.tabs.keys()]) this.close(id);
		this.created.clear();
		this.destroyed.clear();
		this.crashed.clear();
		this.downloads.clear();
		if (this.shield) {
			try {
				this.win.contentView.removeChildView(this.shield);
				this.shield.webContents.close();
			} catch {
				// the window is closing
			}
			this.shield = undefined;
		}
	}

	// ---- the user's side -------------------------------------------------------------------

	state(): BrowserState {
		return {
			tabs: [...this.tabs.values()].map((t) => ({
				id: t.page.id,
				title: t.page.title(),
				// A tab that stopped working keeps the address it was on (the dead page reports none).
				url: t.fault ? (t.url ?? t.page.url()) : t.page.url(),
				active: t.page.id === this.activeId,
				...(t.fault ? { fault: t.fault } : {}),
			})),
			mode: this.control.mode,
			agentBusy: this.control.agentBusy,
			connected: this.isConnected(),
		};
	}

	refresh(): void {
		// The window is going (or the panel is): its views are being destroyed one by one, and laying
		// out what is left would touch views that no longer exist (an uncaught error on quit).
		if (this.gone()) return;
		this.layout();
		this.emit(this.state());
	}

	/** Disposed, or the window it lives in is destroyed: nothing is laid out or reported any more. */
	private gone(): boolean {
		return this.disposed || this.win.isDestroyed();
	}

	/** Test aids: which pages hold keyboard focus, focus the first one, run a script in it. */
	focusedPages(): string[] {
		return [...this.tabs.values()]
			.filter((t) => !t.page.wc.isDestroyed() && t.page.wc.isFocused())
			.map((t) => t.page.id);
	}
	focusFirstPage(): void {
		[...this.tabs.values()][0]?.page.wc.focus();
	}
	runInFirstPage(js: string): void {
		void [...this.tabs.values()][0]?.page.wc.executeJavaScript(js).catch(() => {});
	}

	/** The tab id of a panel page's web contents, if it is one (for the log). */
	tabIdOf(wc: WebContents): string | undefined {
		return [...this.tabs.values()].find((t) => t.page.wc === wc)?.page.id;
	}
	/** One line of what the panel looked like (for the crash log). */
	summary(): string {
		return `tabs=${this.tabs.size} showing=${this.rect.visible} windowVisible=${this.windowVisible} frozen=${this.frozen} lowPower=${this.lowPower} mode=${this.control.mode} busy=${this.control.agentBusy} shield=${!!this.shield}`;
	}
	/** The last CDP methods sent to a tab (for the crash log). */
	recentCommands(id: string | undefined): string[] {
		return (id && this.tabs.get(id)?.page.recent.slice()) || [];
	}

	private isShown(id: string): boolean {
		return this.rect.visible && id === this.activeId;
	}

	/** Whether the panel is showing its pages now. */
	get showing(): boolean {
		return this.rect.visible;
	}

	/** What the tests look at: every page's view, whether it shows and where. */
	debugViews(): {
		id: string;
		visible: boolean;
		bounds: { x: number; y: number; width: number; height: number };
	}[] {
		return [...this.tabs.values()].map((t) => ({
			id: t.page.id,
			visible: t.view.getVisible(),
			bounds: t.view.getBounds(),
		}));
	}

	setLayout(r: { x: number; y: number; width: number; height: number; visible: boolean }): void {
		this.rect = r;
		if (!this.gone()) this.layout();
	}

	private layout(): void {
		for (const t of this.tabs.values()) {
			// A page already destroyed (the window closing tears them down one by one) is skipped.
			if (t.page.wc.isDestroyed()) continue;
			// A tab that stopped working is not shown: the panel's own "stopped working" note is.
			const show = this.rect.visible && t.page.id === this.activeId && !t.fault;
			try {
				// A page that is hidden must not keep the keyboard: what the user types goes to the chat.
				if (!show && t.page.wc.isFocused()) this.focusChat();
				t.view.setVisible(show);
				// A native view is above the page's own HTML: when the side area shows another tab it
				// must be neither visible nor take any room, whatever it was last asked to cover.
				t.view.setBounds(show ? this.rect : { x: 0, y: 0, width: 0, height: 0 });
			} catch {
				// The view itself is already destroyed (macOS tears a closing window down in its own
				// order): nothing to lay out for it.
			}
		}
		const shield = this.rect.visible && this.control.mode === "agent" && this.control.agentBusy;
		if (shield) {
			// Made on first need: a view is a renderer process, and most sessions never need this one.
			this.shield ??= (() => {
				const v = new WebContentsView({
					webPreferences: {
						sandbox: true,
						contextIsolation: true,
						nodeIntegration: false,
						backgroundThrottling: true,
						devTools: !app.isPackaged,
					},
				});
				v.setBackgroundColor("#00000000");
				return v;
			})();
			this.shield.setVisible(true);
			this.shield.setBounds(this.rect);
			// Always the topmost child, above the active tab. Added only when it is not already on
			// top: re-adding it reorders the native views, and doing that while a tab's renderer is
			// starting (a new tab is made as the task begins) is a change under a starting page.
			const kids = this.win.contentView.children;
			if (kids[kids.length - 1] !== this.shield) this.win.contentView.addChildView(this.shield);
		} else this.shield?.setVisible(false);
		this.scheduleIdle();
	}

	setWindowVisible(v: boolean): void {
		this.windowVisible = v;
		this.scheduleIdle();
	}

	/**
	 * Nothing to see and no task running: mute the tabs and freeze them. One timer, set only on a
	 * change (not a poll): 30 s of grace on mains power so a quick look away costs nothing, 3 s on
	 * battery, and at once when the machine sleeps or locks (`lowPower` with `now`).
	 */
	scheduleIdle(now = false): void {
		clearTimeout(this.idleTimer);
		const idle =
			!(this.windowVisible && this.rect.visible) && !this.control.recentlyActive(120_000);
		if (!idle) {
			if (this.frozen) this.setFrozen(false);
			for (const t of this.tabs.values()) t.page.wc.setAudioMuted(false);
			return;
		}
		for (const t of this.tabs.values()) t.page.wc.setAudioMuted(true);
		const delay = now ? 0 : this.lowPower ? 3000 : 30_000;
		this.idleTimer = setTimeout(() => this.setFrozen(true), delay);
		this.idleTimer.unref();
	}

	private setFrozen(on: boolean): void {
		this.frozen = on;
		for (const t of this.tabs.values()) void t.page.setLifecycle(on ? "frozen" : "active");
	}

	/** A page the user asked for (address bar): http(s) only; a bare host gets https. */
	openForUser(input: string): void {
		const text = input.trim();
		const url = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
		if (guardPanel(url) !== "allow") return;
		void this.create()
			.then((t) => {
				(t as ElectronPage).initialNavigate(url);
				this.activate(t.id);
			})
			.catch(() => {}); // at the tab cap there is nothing to open
	}

	navigate(action: "back" | "forward" | "reload" | "home", homeUrl?: string): void {
		const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
		if (!tab) return;
		if (action === "home") {
			// The Home button: the active page goes back to the profile's home page. The runtime
			// still sees what it sees, and a hidden page takes focus back to the chat.
			if (!homeUrl || guardPanel(homeUrl) !== "allow") return;
			if (tab.page.wc.getURL() === homeUrl) return;
			void tab.page.wc.loadURL(homeUrl).catch(() => {});
			return;
		}
		const nav = tab.page.wc.navigationHistory;
		if (action === "back" && nav.canGoBack()) nav.goBack();
		else if (action === "forward" && nav.canGoForward()) nav.goForward();
		else if (action === "reload") this.reload(tab);
	}

	/**
	 * "Clear data for this site": the user's action on the active tab's site, in this profile's panel
	 * session only (never the Cerea window's session, never another profile, never another site).
	 * `host` is what the confirmation named; if the active tab has moved on since, nothing is cleared.
	 * Clears the origin's cookies, localStorage, sessionStorage, IndexedDB, cache storage, service
	 * workers and HTTP cache entries, and the cookies the site shares with its parent domains
	 * (`.google.com` for www.google.com), then reloads the tab.
	 */
	async clearActiveSiteData(host: string): Promise<boolean> {
		const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
		if (!tab || this.disposed) return false;
		const site = siteOf(tab.fault ? (tab.url ?? tab.page.url()) : tab.page.url());
		if (!site || site.host !== host.toLowerCase()) return false;
		const ses = session.fromPartition(this.partition);
		await ses.clearData({
			origins: [site.origin],
			dataTypes: [
				"cookies",
				"localStorage",
				"indexedDB",
				"serviceWorkers",
				"cache",
				"fileSystems",
				"webSQL",
			],
		});
		// Cache storage is not a clearData type: this one is by origin too.
		await ses.clearStorageData({ origin: site.origin, storages: ["cachestorage"] });
		for (const c of await ses.cookies.get({})) {
			if (!c.domain || !cookieBelongsToSite(c.domain, site.host)) continue;
			const scheme = c.secure ? "https" : "http";
			const d = c.domain.replace(/^\./, "");
			await ses.cookies
				.remove(`${scheme}://${d.includes(":") ? `[${d}]` : d}${c.path ?? "/"}`, c.name)
				.catch(() => {});
		}
		// sessionStorage lives in the pages, per tab: every tab of this origin is emptied.
		for (const t of this.tabs.values()) {
			const wc = t.page.wc;
			if (wc.isDestroyed() || siteOf(wc.getURL())?.origin !== site.origin) continue;
			await wc.executeJavaScript("sessionStorage.clear()").catch(() => {});
		}
		this.reload(tab);
		return true;
	}

	// ---- a page that stops working -----------------------------------------------------------

	/** What the tab being reloaded is doing: a dead page is brought back, a live one reloaded. */
	private reload(tab: Tab): void {
		const wc = tab.page.wc;
		if (wc.isDestroyed()) return;
		if (tab.fault === "unresponsive") {
			// A hung renderer cannot reload itself: it is ended first, and reloaded when its end is
			// reported (a fallback timer covers a renderer that was already gone).
			tab.reloadOnGone = true;
			try {
				wc.forcefullyCrashRenderer();
			} catch {
				// nothing to end
			}
			const timer = setTimeout(() => tab.reloadOnGone && this.finishReload(tab), 2000);
			timer.unref();
			return;
		}
		if (tab.fault === "crashed") return this.finishReload(tab);
		wc.reload();
	}

	/** Reloads a tab that stopped working, and offers it to the runtime again once it has loaded. */
	private finishReload(tab: Tab): void {
		const wc = tab.page.wc;
		if (wc.isDestroyed() || !this.tabs.has(tab.page.id)) return;
		tab.reloadOnGone = false;
		const wasCrashed = tab.fault !== undefined;
		tab.fault = undefined;
		if (wasCrashed) wc.once("did-stop-loading", () => void this.recovered(tab));
		wc.reload();
		this.refresh();
	}

	/**
	 * A tab that was reloaded after it stopped is attached again as a new page for the runtime (the
	 * session it had was ended when it stopped). Its main frame can be a new one: the tab then takes
	 * that id, as a new page would have it.
	 */
	private async recovered(tab: Tab): Promise<void> {
		if (tab.page.wc.isDestroyed() || this.disposed) return;
		const old = tab.page.id;
		if (!this.tabs.has(old)) return;
		try {
			const id = await mainFrameId(tab.page.wc);
			if (id !== old) {
				this.tabs.delete(old);
				tab.page.id = id;
				this.tabs.set(id, tab);
				if (this.activeId === old) this.activeId = id;
			}
		} catch {
			// the page stopped again: its own event says so
			return;
		}
		this.refresh();
		for (const cb of this.created) cb(tab.page);
	}

	/**
	 * The page's renderer died (`render-process-gone`) or hung (`unresponsive`). The tab shows the
	 * panel's "This page stopped working" with a Reload button, the runtime is told (its next command
	 * for the page fails with a clear error), and nothing else is touched.
	 */
	private fault(tab: Tab, kind: TabFault): void {
		if (this.gone() || tab.fault === "crashed") return;
		if (tab.fault === kind) return;
		const wc = tab.page.wc;
		if (!wc.isDestroyed()) tab.url = wc.getURL() || tab.url;
		tab.fault = kind;
		this.refresh();
		// A page that only stopped answering may come back: the runtime has its own probe for that.
		// One whose renderer died is gone for good, and the runtime is told so.
		if (kind === "crashed") this.tellCrashed(tab);
	}

	private tellCrashed(tab: Tab): void {
		for (const cb of this.crashed) cb(tab.page.id);
	}

	/** Test aid (the smoke's hooks only): the user navigates the tab on `match` to `url`. */
	navigateTab(match: string, url: string): void {
		const tab = [...this.tabs.values()].find((t) => t.page.url().includes(match));
		if (tab && !tab.page.wc.isDestroyed() && guardPanel(url) === "allow") {
			void tab.page.wc.loadURL(url).catch(() => {});
		}
	}

	/** Test aid (the smoke's hooks only): ends the renderer of the tab on `match` the way a crash does. */
	crashPage(match: string): void {
		const tab = [...this.tabs.values()].find((t) => t.page.url().includes(match));
		if (tab && !tab.page.wc.isDestroyed()) tab.page.wc.forcefullyCrashRenderer();
	}

	private readonly popupLimit = new RateLimit(5, 10_000);

	// ---- TargetHost ------------------------------------------------------------------------

	targets(): PageTarget[] {
		return [...this.tabs.values()].map((t) => t.page);
	}

	async create(): Promise<PageTarget> {
		if (this.disposed) throw new Error("This panel is closed.");
		if (this.tabs.size >= MAX_TABS) throw new Error(`The panel holds at most ${MAX_TABS} tabs.`);
		const view = new WebContentsView({
			webPreferences: {
				partition: this.partition,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				webSecurity: true,
				spellcheck: false,
				backgroundThrottling: true,
				// A page in the panel gets no preload and no Node: it is the open web.
			},
		});
		const wc = view.webContents;
		// Committed first, so there is a frame; its id is the target id (see ElectronPage).
		await wc.loadURL("about:blank").catch(() => {});
		const id = await mainFrameId(wc);
		const page = new ElectronPage(id, wc);
		const tab: Tab = { page, view };
		this.tabs.set(id, tab);
		view.setVisible(false);
		// A new tab goes below the shield (when there is one), so the shield stays on top without
		// being moved again while this tab starts.
		const kids = this.win.contentView.children;
		const at = this.shield ? kids.indexOf(this.shield) : -1;
		if (at >= 0) this.win.contentView.addChildView(view, at);
		else this.win.contentView.addChildView(view);
		// Navigation: web pages only. A popup becomes a tab of the panel (so the runtime sees it).
		const block = (e: { preventDefault(): void }, to: string) => {
			if (guardPanel(to) !== "allow") e.preventDefault();
		};
		wc.on("will-navigate", (e, to) => block(e, to));
		wc.on("will-redirect", (e, to) => block(e, to));
		// A navigation started over CDP (Page.navigate) skips will-navigate: this catches what the
		// bridge's own URL check did not, and puts the page back on a blank document.
		wc.on("did-start-navigation", (details) => {
			if (details.isMainFrame && guardPanel(details.url) !== "allow") {
				wc.stop();
				void wc.loadURL("about:blank").catch(() => {});
			}
		});
		wc.setWindowOpenHandler(({ url: to }) => {
			// A popup is a background tab: it is not shown unless the user picks it. At most MAX_TABS
			// tabs, and five popups in ten seconds, so a page cannot flood the panel.
			if (guardPanel(to) === "allow" && this.tabs.size < MAX_TABS && this.popupLimit.take()) {
				void this.create()
					.then((t) => (t as ElectronPage).initialNavigate(to))
					.catch(() => {});
			}
			return { action: "deny" };
		});
		// A hidden page that takes focus (window.focus(), a script) gives it straight back.
		wc.on("focus", () => {
			if (!this.isShown(page.id)) this.focusChat();
		});
		wc.on("render-process-gone", (_e, details) => {
			if (tab.reloadOnGone) {
				this.tellCrashed(tab);
				return this.finishReload(tab);
			}
			if (isCrashReason(details.reason)) this.fault(tab, "crashed");
		});
		wc.on("unresponsive", () => this.fault(tab, "unresponsive"));
		wc.on("responsive", () => {
			if (tab.fault === "unresponsive") {
				tab.fault = undefined;
				this.refresh();
			}
		});
		wc.on("page-title-updated", () => this.refresh());
		wc.on("did-navigate", () => this.refresh());
		wc.on("did-navigate-in-page", () => this.refresh());
		wc.on("destroyed", () => this.drop(page.id));
		// Every page starts as a committed blank page, and is returned only then: a view with no
		// document has no frame for CDP to talk to, and one that is still swapping its first frame
		// makes Playwright's newPage fail with "Frame has been detached".
		// Shown (or kept hidden) and laid out before the runtime attaches: a resize, a visibility change
		// or the shield going on top while the runtime's first commands are in flight is a change
		// under a renderer that is still starting.
		if (!this.activeId) this.activate(id);
		this.refresh();
		for (const cb of this.created) cb(page);
		return page;
	}

	close(id: string): void {
		const tab = this.tabs.get(id);
		if (!tab) return;
		tab.page.detach();
		if (!tab.page.wc.isDestroyed()) tab.page.wc.close();
		this.drop(id);
	}

	private drop(id: string): void {
		const tab = this.tabs.get(id);
		if (!tab) return;
		if (process.env.CEREA_DEBUG) process.stderr.write(`drop ${id} ${new Error().stack}\n`);
		this.tabs.delete(id);
		try {
			this.win.contentView.removeChildView(tab.view);
		} catch {
			// the window is closing
		}
		if (this.activeId === id) this.activeId = [...this.tabs.keys()].at(-1);
		for (const cb of this.destroyed) cb(id);
		this.refresh();
	}

	activate(id: string): void {
		if (!this.tabs.has(id)) return;
		this.activeId = id;
		this.refresh();
	}

	onTargetCreated(cb: (t: PageTarget) => void): () => void {
		this.created.add(cb);
		return () => this.created.delete(cb);
	}
	onTargetDestroyed(cb: (id: string) => void): () => void {
		this.destroyed.add(cb);
		return () => this.destroyed.delete(cb);
	}
	onTargetCrashed(cb: (id: string) => void): () => void {
		this.crashed.add(cb);
		return () => this.crashed.delete(cb);
	}
	setDownloadDir(dir: string | null): void {
		this.downloadDir = dir;
	}
	cancelDownload(guid: string): void {
		const item = this.saving.get(guid);
		if (!item) return;
		this.saving.delete(guid);
		try {
			// Electron deletes the partial file when a download is cancelled.
			item.cancel();
		} catch {
			// already done
		}
	}
	onDownload(cb: (d: DownloadEvent) => void): () => void {
		this.downloads.add(cb);
		return () => this.downloads.delete(cb);
	}
	bounds() {
		const b = this.win.getContentBounds();
		return { left: 0, top: 0, width: b.width, height: b.height };
	}

	private onWillDownload(item: DownloadItem, wc: WebContents | null): void {
		const dir = this.downloadDir;
		// Saved silently only while the runtime is working and asked for it; any other download, a
		// user's or a page's own, is Electron's usual one that asks where to save.
		if (!dir || this.downloads.size === 0) return;
		if (this.control.mode === "user" || !this.control.recentlyActive(30_000)) return;
		const guid = randomUUID();
		item.setSavePath(join(dir, guid));
		this.saving.set(guid, item);
		let state: "inProgress" | "completed" | "canceled" = "inProgress";
		const cbs: ((received: number, total: number, s: typeof state) => void)[] = [];
		const report = () => {
			for (const cb of cbs) cb(item.getReceivedBytes(), item.getTotalBytes(), state);
		};
		item.on("updated", report);
		item.once("done", (_e, s) => {
			this.saving.delete(guid);
			state = s === "completed" ? "completed" : "canceled";
			report();
		});
		void (async () => {
			let frameId = "";
			const tab = [...this.tabs.values()].find((t) => t.page.wc === wc);
			try {
				const tree = (await tab?.page.send("Page.getFrameTree", {})) as {
					frameTree?: { frame?: { id?: string } };
				};
				frameId = tree?.frameTree?.frame?.id ?? "";
			} catch {
				// not attached: the runtime cannot be waiting for it
			}
			const event: DownloadEvent = {
				guid,
				url: item.getURL(),
				suggestedFilename: item.getFilename(),
				frameId,
				progress: (cb) => {
					cbs.push(cb);
					if (state !== "inProgress") cb(item.getReceivedBytes(), item.getTotalBytes(), state);
				},
			};
			for (const cb of this.downloads) cb(event);
		})();
	}
}

/** The id of a web contents' main frame, asked once over a short debugger attachment. */
async function mainFrameId(wc: WebContents): Promise<string> {
	const had = wc.debugger.isAttached();
	if (!had) wc.debugger.attach("1.3");
	try {
		const tree = (await wc.debugger.sendCommand("Page.getFrameTree")) as {
			frameTree: { frame: { id: string } };
		};
		return tree.frameTree.frame.id;
	} finally {
		if (!had) wc.debugger.detach();
	}
}
