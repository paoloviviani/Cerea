/**
 * The extension's one program: it holds the sign-in, the link, the tab group and the session, and
 * answers the side panel. Listeners are registered synchronously (`listen()`), so an event that
 * wakes a stopped service worker is not lost.
 */

import { isSecureUrl, linkUrl, originPattern, parseCereaAddress } from "../shared/url.js";
import { Auth, AuthError } from "./auth.js";
import { TabGroup } from "./group.js";
import { guardTabs } from "./guard.js";
import { Link } from "./link.js";
import { SUPPORTED_PROTOCOL_VERSION, Session } from "./session.js";

const CONFIG_KEY = "cerea";
const ALARM = "cerea-wake";
const STOPPED_KEY = "stopped";
/** The tab of the sign-in under way, and the provider it is at. */
const SIGN_IN_TAB_KEY = "signInTab";
/** The assistant's tool error. The server's approval gate matches "user stopped browser control". */
export const STOPPED_DETAIL =
	"The user stopped browser control from the browser's debugging bar. Do not try again. Tell the user they can resume it with Resume in the Cerea side panel.";

/**
 * @typedef {object} Config what the Cerea address answered
 * @property {string} base
 * @property {string} origin
 * @property {string} issuer
 * @property {string} clientId
 * @property {string} [name]
 */

export class App {
	/**
	 * @param {typeof chrome} api
	 * @param {{ fetch?: typeof fetch, WebSocket?: any }} [deps]
	 */
	constructor(api, deps = {}) {
		this.api = api;
		this.fetch = deps.fetch ?? ((/** @type {any} */ a, /** @type {any} */ b) => fetch(a, b));
		this.WebSocket = deps.WebSocket;
		this.auth = new Auth({ api, fetch: this.fetch });
		this.group = new TabGroup(api);
		/** @type {Config | null} */
		this.config = null;
		/** @type {Set<string>} */
		this.forbiddenOrigins = new Set();
		/** @type {Link | null} */
		this.link = null;
		/** @type {{ id: string, session: Session } | null} */
		this.current = null;
		/** The user pressed Cancel on the debugging bar: nothing is attached until Resume. */
		this.stopped = false;
		/** @type {{ state: string, detail?: string }} */
		this.linkState = { state: "off" };
		/** @type {string | null} why the panel cannot go on */
		this.notice = null;
		/** @type {boolean | null} whether this browser is signed in to Cerea itself */
		this.cereaSession = null;
		/** @type {string[]} origins the panel still has to ask for before signing in */
		this.needsAccess = [];
		/** @type {Set<chrome.runtime.Port>} */
		this.ports = new Set();
		/** @type {Map<chrome.runtime.Port, number>} */
		this.windows = new Map();
		/** @type {any} */
		this.refreshTimer = undefined;
		/** @type {Promise<void>} */
		this.ready = Promise.resolve();
	}

	/** Registers every listener (call synchronously), then loads the stored state. */
	listen() {
		const api = this.api;
		const after = (/** @type {(...args: any[]) => unknown} */ fn) =>
			/** @type {any} */ (
				(/** @type {any[]} */ ...args) => {
					void this.ready.then(() => fn(...args)).catch(logFailure);
				}
			);
		api.runtime.onConnect.addListener((port) => this.#onPanel(port));
		api.runtime.onInstalled.addListener(after(() => this.tick()));
		api.runtime.onStartup.addListener(after(() => this.tick()));
		api.alarms.onAlarm.addListener(after((a) => a.name === ALARM && this.tick()));
		api.storage.onChanged.addListener(
			after((changes, area) => {
				if (area !== "local" || !changes.auth) return;
				const next = changes.auth.newValue;
				if (next) this.link?.sendAuth(next.accessToken);
				this.#scheduleRefresh(next);
			})
		);
		api.permissions.onAdded.addListener(after(() => this.#onAccessAdded()));
		api.permissions.onRemoved.addListener(after(() => this.broadcast()));
		api.debugger.onEvent.addListener((source, method, params) => {
			this.current?.session.onEvent(source, method, params);
		});
		api.debugger.onDetach.addListener((source, reason) => this.#onDetach(source, reason));
		api.tabs.onRemoved.addListener((tabId) => {
			void this.current?.session.release(tabId);
			this.broadcast();
		});
		api.tabs.onReplaced.addListener((_added, removed) => {
			void this.current?.session.release(removed);
		});
		api.tabs.onCreated.addListener(after((tab) => this.#onTabCreated(tab)));
		api.webNavigation.onCreatedNavigationTarget.addListener(
			after((details) => this.#onPageOpenedTab(details))
		);
		api.tabs.onUpdated.addListener(after((_id, change, tab) => this.#onTabUpdated(change, tab)));
		for (const event of [
			api.tabGroups.onRemoved,
			api.tabGroups.onCreated,
			api.tabGroups.onMoved,
			api.tabs.onAttached,
		]) {
			event.addListener(after(() => this.broadcast()));
		}
		void api.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(logFailure);
		this.ready = this.#load().catch(logFailure);
		return this.ready;
	}

	async #load() {
		const api = this.api;
		await api.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
		// Only ever sets: a Cancel that arrived while this was read must not be undone.
		if ((await api.storage.session.get(STOPPED_KEY))[STOPPED_KEY]) this.stopped = true;
		await this.#detachLeftovers();
		await guardTabs(api, undefined, []).catch(logFailure);
		this.config = /** @type {Config | null} */ (
			(await api.storage.local.get(CONFIG_KEY))[CONFIG_KEY] ?? null
		);
		await this.#updateForbidden();
		await api.alarms.create(ALARM, { periodInMinutes: 0.5 });
		if (await this.auth.pending()) void this.#waitForSignIn();
		await this.tick();
	}

	/** Attachments that outlived the service worker that made them. */
	async #detachLeftovers() {
		const tabs = new Set((await this.group.tabs()).map((t) => t.id));
		const targets = await this.api.debugger.getTargets();
		for (const target of targets) {
			if (target.attached && target.tabId !== undefined && tabs.has(target.tabId)) {
				await this.api.debugger.detach({ tabId: target.tabId }).catch(() => {});
			}
		}
	}

	async #updateForbidden() {
		const credential = await this.auth.credential();
		const urls = [
			this.config?.base,
			this.config?.issuer,
			credential?.tokenEndpoint,
			(await this.auth.pending())?.verificationUri,
		];
		this.forbiddenOrigins = new Set(urls.filter(Boolean).map((u) => new URL(String(u)).origin));
	}

	/** The periodic wake-up: keep the link up and the token fresh. */
	async tick() {
		const credential = await this.auth.credential();
		if (!credential || !this.config) return;
		this.#link();
		if (this.link && (this.link.idle || this.link.state === "off")) this.link.start();
		this.#scheduleRefresh(credential);
		if (Date.now() >= this.auth.refreshAt(credential)) await this.#refresh();
	}

	/** @param {import("./auth.js").Credential | undefined} credential */
	#scheduleRefresh(credential) {
		clearTimeout(this.refreshTimer);
		if (!credential) return;
		const wait = Math.max(this.auth.refreshAt(credential) - Date.now(), 1000);
		this.refreshTimer = setTimeout(() => void this.#refresh(), wait);
	}

	async #refresh() {
		try {
			await this.auth.token();
		} catch {
			return; // tried again at the next wake-up
		}
		if (!(await this.auth.credential())) {
			await this.#signedOut("Your sign-in ended. Sign in again.");
		}
	}

	#link() {
		if (this.link || !this.config) return;
		this.link = new Link({
			url: linkUrl(this.config.base),
			auth: this.auth,
			WebSocket: this.WebSocket,
			describe: () => this.#describe(),
			onState: (state, detail) => {
				this.linkState = { state, detail: detail ?? this.#keptDetail(state) };
				if (state === "online") void this.auth.acceptedMachine().catch(logFailure);
				this.broadcast();
			},
			onBrowserFrame: (frame) => void this.#onFrame(frame),
			onDown: () => void this.#endSession(),
			onRevoked: (reason, removed) => void this.#onRevoked(reason, removed).catch(logFailure),
		});
	}

	/** While a refused connection is tried again, its reason stays on screen. */
	#keptDetail(/** @type {string} */ state) {
		return state === "connecting" || state === "waiting" ? this.linkState.detail : undefined;
	}

	async #describe() {
		const { os, arch } = await this.api.runtime.getPlatformInfo();
		const brands = /** @type {any} */ (globalThis.navigator).userAgentData?.brands ?? [];
		const browser = brands.some((/** @type {any} */ b) => b.brand === "Microsoft Edge")
			? "Edge"
			: "Chrome";
		const platform =
			{ win: "Windows", mac: "macOS", linux: "Linux", cros: "ChromeOS" }[String(os)] ?? String(os);
		const name = `${browser} on ${platform}`;
		return {
			name,
			hello: {
				type: "hello",
				protocol: 1,
				agent: {
					version: this.api.runtime.getManifest().version,
					os: os === "win" ? "windows" : os === "mac" ? "darwin" : String(os),
					arch: String(arch),
					hostname: browser,
				},
				backends: [],
				machine: { mode: "connectors", capabilities: { browserPipe: true } },
				policy: { workspaceRoots: [], allowFreeModels: false },
				credential: { state: "ok" },
			},
		};
	}

	// -- host access ------------------------------------------------------------

	/**
	 * The origins a signed-in extension needs that the browser does not let it reach: the user can
	 * take a host permission back at any time.
	 *
	 * @param {import("./auth.js").Credential} credential
	 */
	async #missingAccess(credential) {
		const urls = [credential.tokenEndpoint, this.config?.base];
		const patterns = new Set(urls.filter(Boolean).map((url) => originPattern(String(url))));
		const missing = [];
		for (const pattern of patterns) {
			if (!(await this.api.permissions.contains({ origins: [pattern] }))) missing.push(pattern);
		}
		return missing;
	}

	/** Access was given (back): do now what was waiting for it. */
	async #onAccessAdded() {
		if (await this.auth.credential()) {
			// The reason shown for waiting may no longer hold; one the link stopped with still does.
			const { state } = this.linkState;
			if (state === "waiting" || state === "connecting") this.linkState = { state };
			await this.tick();
			this.link?.retryNow();
			await this.checkCereaSession();
		}
		this.broadcast();
	}

	// -- the pipe ---------------------------------------------------------------

	/** @param {any} frame */
	async #onFrame(frame) {
		const id = frame?.sessionId;
		if (typeof id !== "string") return;
		if (frame.open) return this.#open(id, frame.open);
		if (this.current?.id !== id) return;
		if (frame.closed) return this.#endSession();
		if (typeof frame.message === "string") await this.current.session.handle(frame.message);
	}

	/** @param {string} id @param {{ protocolVersion?: number }} open */
	async #open(id, open) {
		if (open.protocolVersion !== SUPPORTED_PROTOCOL_VERSION) {
			this.#sendClosed(id, "unsupported", "Update the Cerea extension to use this browser.");
			return;
		}
		if (this.stopped) {
			this.#sendClosed(id, "error", STOPPED_DETAIL);
			return;
		}
		const old = this.current;
		const session = new Session({
			api: this.api,
			group: this.group,
			forbidden: () => ({ origins: this.forbiddenOrigins }),
			send: (message) => {
				if (this.current?.session === session) {
					this.link?.send({ type: "browser", sessionId: id, message });
				}
			},
			onTabsChanged: () => {
				const origin = this.config && new URL(this.config.base).origin;
				void guardTabs(this.api, origin ?? undefined, [...session.targets.keys()]).catch(
					logFailure
				);
			},
		});
		this.current = { id, session };
		if (old) {
			this.#sendClosed(old.id, "replaced", null);
			await old.session.close();
		}
		try {
			await this.group.ensure();
			await session.start();
		} catch (error) {
			logFailure(error);
			this.#sendClosed(id, "error", "The browser could not open the Cerea tab group.");
			if (this.current?.session === session) await this.#endSession();
			return;
		}
		if (this.current?.session === session) {
			this.link?.send({ type: "browser", sessionId: id, ready: true });
			this.broadcast();
		}
	}

	/** @param {string} sessionId @param {string} reason @param {string | null} detail */
	#sendClosed(sessionId, reason, detail) {
		this.link?.send({ type: "browser", sessionId, closed: { reason, detail } });
	}

	async #endSession() {
		const current = this.current;
		this.current = null;
		if (current) await current.session.close();
		this.broadcast();
	}

	/** @param {chrome.debugger.Debuggee} source @param {string} reason */
	#onDetach(source, reason) {
		const current = this.current;
		if (reason === "canceled_by_user") {
			// Raised once per attached tab; also with no session, after a service worker restart.
			void this.#setStopped(true).catch(logFailure);
			if (current) {
				this.#sendClosed(current.id, "error", STOPPED_DETAIL);
				void this.#endSession();
			}
		} else if (current && source.tabId !== undefined) {
			void current.session.release(source.tabId);
		}
	}

	/** In memory at once, so an `open` that arrives during the write is refused. */
	async #setStopped(/** @type {boolean} */ stopped) {
		this.stopped = stopped;
		const session = this.api.storage.session;
		const written = stopped ? session.set({ [STOPPED_KEY]: true }) : session.remove(STOPPED_KEY);
		this.broadcast();
		await written;
	}

	// -- tabs -------------------------------------------------------------------

	/** A tab that is in the group from the start. @param {chrome.tabs.Tab} tab */
	async #onTabCreated(tab) {
		if (tab.id === undefined || tab.groupId !== (await this.group.id())) return;
		await this.current?.session.claim(tab);
	}

	/**
	 * A tab or window a page opened (a link, `window.open`, `noopener` included) joins the group
	 * when its page is in it. Not `openerTabId`: the browser also sets it on tabs the user opens
	 * from the address bar (Alt+Enter) while a group tab is in front, and what the user opens is
	 * not the assistant's.
	 *
	 * @param {{ tabId: number, sourceTabId: number }} details
	 */
	async #onPageOpenedTab({ tabId, sourceTabId }) {
		if (!(await this.group.member(sourceTabId))) return;
		if (!(await this.group.member(tabId)) && !(await this.group.add(tabId))) return;
		await this.current?.session.claim(await this.api.tabs.get(tabId));
	}

	/** @param {{ url?: string, status?: string, groupId?: number }} change @param {chrome.tabs.Tab} tab */
	async #onTabUpdated(change, tab) {
		if (change.status === "complete" && this.config && tab.url?.startsWith(this.config.origin)) {
			void this.checkCereaSession();
		}
		if (change.groupId === undefined && !change.url && !change.status) return;
		await this.current?.session.update(tab, change);
		if (change.groupId !== undefined) this.broadcast();
	}

	/** Opens a page in a tab that is never part of the Cerea group, and says which tab. */
	async openOutside(/** @type {string} */ url, /** @type {number | undefined} */ windowId) {
		const tab = await this.api.tabs.create({ url, windowId });
		if (tab.id !== undefined) await this.group.exclude(tab.id);
		return tab.id;
	}

	/** Opens the provider's sign-in page, and remembers its tab for `#continueToCerea`. */
	async #openSignInPage(/** @type {string} */ url, /** @type {number | undefined} */ windowId) {
		const tabId = await this.openOutside(url, windowId);
		await this.api.storage.session.set({
			[SIGN_IN_TAB_KEY]: { tabId, origin: new URL(url).origin },
		});
	}

	/**
	 * The browser is connected; the panel's chat needs Cerea's own sign-in too, in this browser. The
	 * user has just signed in to the provider in the sign-in tab, so that tab goes on to Cerea's
	 * ordinary sign-in, which then has nothing to ask. Only while the tab is still at the provider:
	 * otherwise, or if Cerea wants more, the panel offers the sign-in as a button.
	 */
	async #continueToCerea() {
		const stored = (await this.api.storage.session.get(SIGN_IN_TAB_KEY))[SIGN_IN_TAB_KEY];
		await this.api.storage.session.remove(SIGN_IN_TAB_KEY);
		const { tabId, origin } = /** @type {{ tabId?: number, origin?: string }} */ (stored ?? {});
		if (!this.config || this.cereaSession !== false || tabId === undefined) return;
		const tab = await this.api.tabs.get(tabId).catch(() => null);
		if (!tab?.url || new URL(tab.url).origin !== origin || (await this.group.member(tabId))) return;
		await this.api.tabs.update(tabId, { url: `${this.config.base}/login` }).catch(() => {});
	}

	// -- the side panel ---------------------------------------------------------

	/** @param {chrome.runtime.Port} port */
	#onPanel(port) {
		const sender = port.sender;
		if (
			port.name !== "panel" ||
			sender?.id !== this.api.runtime.id ||
			!sender.url?.startsWith(this.api.runtime.getURL("panel.html"))
		) {
			port.disconnect();
			return;
		}
		this.ports.add(port);
		port.onDisconnect.addListener(() => {
			this.ports.delete(port);
			this.windows.delete(port);
		});
		port.onMessage.addListener((/** @type {any} */ message) => {
			void this.ready.then(() => this.#command(port, message)).catch(logFailure);
		});
	}

	/** @param {chrome.runtime.Port} port @param {any} message */
	async #command(port, message) {
		switch (message?.type) {
			case "hello":
				this.windows.set(port, message.windowId);
				await this.group.ensure(message.windowId);
				this.broadcast();
				void this.checkCereaSession();
				break;
			case "check":
				this.broadcast();
				await this.checkCereaSession();
				break;
			case "setAddress":
				await this.setAddress(String(message.input ?? ""));
				break;
			case "signIn":
				await this.signIn(this.windows.get(port));
				break;
			case "cancelSignIn":
				await this.auth.cancelDeviceFlow();
				await this.#updateForbidden();
				this.broadcast();
				break;
			case "signOut":
				await this.signOut();
				break;
			case "changeAddress":
				await this.signOut();
				await this.api.storage.local.remove(CONFIG_KEY);
				this.config = null;
				this.link = null;
				this.cereaSession = null;
				await this.#updateForbidden();
				this.broadcast();
				break;
			case "openCerea":
				if (this.config) {
					const page = this.cereaSession === false ? "/login" : "/";
					await this.openOutside(this.config.base + page, this.windows.get(port));
				}
				break;
			case "openSignIn": {
				const pending = await this.auth.pending();
				if (pending) await this.#openSignInPage(pending.verificationUri, this.windows.get(port));
				break;
			}
			case "showGroup":
				await this.group.show();
				break;
			case "resume":
				await this.#setStopped(false);
				break;
			case "reconnect":
				this.linkState = { state: "off" };
				this.link?.stop();
				await this.tick();
				break;
		}
	}

	/**
	 * Where on the typed site Cerea answers. A Cerea may live under a path the user left out, so
	 * after the address as typed come the start page of the site's web app manifest and `/chat`, as
	 * in the desktop app (`desktop/src/main/server.ts`). A typed path is the only one tried.
	 *
	 * @param {{ base: string, origin: string }} typed
	 * @returns {Promise<{ base: string, answer: any } | { base?: undefined, missing: boolean }>}
	 *   `missing` when every address tried answered that it has no such page
	 */
	async #findCerea({ base: typed, origin }) {
		let missing = true;
		const ask = async (/** @type {string} */ base) => {
			try {
				// A redirect is not followed: the link and the panel need the address Cerea is really at.
				const response = await this.fetch(`${base}/api/v2/browser-extension/config`, {
					credentials: "omit",
					redirect: "manual",
				});
				if (response.status === 404) return null;
				if (!response.ok) throw new Error(String(response.status));
				const body = await response.json();
				const answer = body?.json ?? body;
				if (typeof answer?.available === "boolean") return { base, answer };
			} catch {
				// Not Cerea, or not reachable.
			}
			missing = false;
			return null;
		};
		const asTyped = await ask(typed);
		if (asTyped || typed !== origin) return asTyped ?? { missing };
		for (const base of new Set([await this.#startPage(origin), `${origin}/chat`])) {
			const found = base && base !== origin ? await ask(base) : null;
			if (found) return found;
		}
		return { missing };
	}

	/**
	 * The path the site's own web app manifest starts at, when it has one on the same site.
	 *
	 * @param {string} origin
	 */
	async #startPage(origin) {
		try {
			const response = await this.fetch(`${origin}/manifest.webmanifest`, {
				credentials: "omit",
				redirect: "manual",
			});
			if (!response.ok) return null;
			const start = new URL((await response.json()).start_url, `${origin}/`);
			const first = start.pathname.split("/").find(Boolean);
			return start.origin === origin && first ? `${origin}/${first}` : null;
		} catch {
			return null;
		}
	}

	/** Step 1: ask the Cerea address how to sign in. @param {string} input */
	async setAddress(input) {
		const fail = (/** @type {string} */ notice) => {
			this.notice = notice;
			this.broadcast();
		};
		this.notice = null;
		const parsed = parseCereaAddress(input);
		if (!parsed.ok) return fail(parsed.error);
		if (!(await this.api.permissions.contains({ origins: [originPattern(parsed.base)] }))) {
			return fail("The browser did not give access to that address. Try again and allow it.");
		}
		const found = await this.#findCerea(parsed);
		if (found.base === undefined) {
			return fail(
				found.missing
					? "That address does not offer the browser extension. Check it, or ask your administrator to update Cerea."
					: "Could not reach Cerea at that address. Check it and try again."
			);
		}
		const { base, answer } = found;
		if (answer?.available !== true) {
			return fail("This Cerea does not let you connect a browser. Ask your administrator.");
		}
		let issuerOk = false;
		try {
			issuerOk = isSecureUrl(new URL(answer.issuer)) && typeof answer.clientId === "string";
		} catch {
			issuerOk = false;
		}
		if (!issuerOk || answer.flow === "loopback") {
			return fail("This Cerea cannot sign in a browser extension. Ask your administrator.");
		}
		this.config = {
			base,
			origin: parsed.origin,
			issuer: answer.issuer,
			clientId: answer.clientId,
			name: typeof answer.name === "string" ? answer.name : undefined,
		};
		this.link = null;
		await this.api.storage.local.set({ [CONFIG_KEY]: this.config });
		await this.#updateForbidden();
		this.broadcast();
	}

	/** Step 2: the device flow. @param {number} [windowId] */
	async signIn(windowId) {
		const config = this.config;
		if (!config) return;
		this.notice = null;
		this.needsAccess = [];
		try {
			const discovery = await this.auth.discover(config.issuer);
			for (const url of [discovery.token_endpoint, discovery.device_authorization_endpoint]) {
				if (!url) continue;
				const pattern = originPattern(url);
				if (!(await this.api.permissions.contains({ origins: [pattern] }))) {
					this.needsAccess.push(pattern);
				}
			}
			if (this.needsAccess.length) {
				this.broadcast();
				return;
			}
			const pending = await this.auth.startDeviceFlow({
				issuer: config.issuer,
				clientId: config.clientId,
				discovery,
				base: config.base,
			});
			await this.#updateForbidden();
			await this.#openSignInPage(pending.verificationUri, windowId);
			this.broadcast();
			void this.#waitForSignIn();
		} catch (error) {
			this.notice = error instanceof AuthError ? error.message : "Sign-in failed. Try again.";
			this.broadcast();
		}
	}

	async #waitForSignIn() {
		try {
			await this.auth.pollDeviceFlow();
			await this.#setStopped(false);
			await this.#updateForbidden();
			// A wake-up may have started the earlier link with the new sign-in.
			this.link?.stop();
			this.linkState = { state: "off" };
			this.link = null;
			await this.tick();
			await this.checkCereaSession();
			await this.#continueToCerea();
		} catch (error) {
			if (!(error instanceof AuthError) || error.code === "cancelled") return;
			this.notice = error.message;
		}
		this.broadcast();
	}

	async signOut() {
		const link = this.link;
		link?.stop();
		await this.#endSession();
		// A wake-up that still found the sign-in may have started the link again.
		await this.auth.signOut(() => link?.stop());
		this.notice = null;
		this.linkState = { state: "off" };
		await this.#updateForbidden();
		this.broadcast();
	}

	/**
	 * @param {string} reason
	 * @param {boolean} [removed] Cerea refused this machine id (4403), not the sign-in
	 */
	async #onRevoked(reason, removed) {
		if (removed) {
			// A new sign-in that reused the id of a browser removed meanwhile carries on with a new
			// one; a removal of a connected browser signs it out.
			if (await this.auth.replaceRefusedMachine()) {
				this.link = null;
				this.linkState = { state: "off" };
				await this.tick();
				return;
			}
		}
		await this.#signedOut(reason);
	}

	/** @param {string} reason */
	async #signedOut(reason) {
		await this.signOut();
		this.notice = reason || "Your sign-in ended. Sign in again.";
		this.broadcast();
	}

	/** Whether this browser is signed in to Cerea's web pages (the framed panel needs it). */
	async checkCereaSession() {
		const credential = await this.auth.credential();
		if (!this.config || !credential || (await this.#missingAccess(credential)).length) return;
		let signedIn = null;
		try {
			const response = await this.fetch(`${this.config.base}/api/v2/user`, {
				credentials: "include",
			});
			if (response.ok) signedIn = ((await response.json())?.json ?? null) !== null;
		} catch {
			signedIn = null;
		}
		if (signedIn !== this.cereaSession) {
			this.cereaSession = signedIn;
			this.broadcast();
		}
	}

	/** What the panel shows, for one window. No token is ever part of it. */
	async view(/** @type {number | undefined} */ windowId) {
		const credential = await this.auth.credential();
		const pending = await this.auth.pending();
		const groupWindow = await this.group.windowId();
		return {
			version: this.api.runtime.getManifest().version,
			phase: !this.config ? "setup" : credential ? "ready" : "signin",
			base: this.config?.base ?? null,
			name: this.config?.name ?? null,
			issuerPattern: this.config ? originPattern(this.config.issuer) : null,
			needsAccess: credential ? await this.#missingAccess(credential) : this.needsAccess,
			pending: pending
				? { userCode: pending.userCode, verificationUri: pending.verificationUri }
				: null,
			notice: this.notice,
			link: this.linkState,
			cereaSession: this.cereaSession,
			stopped: this.stopped,
			groupElsewhere: windowId !== undefined && groupWindow !== null && groupWindow !== windowId,
		};
	}

	broadcast() {
		for (const port of this.ports) {
			void this.view(this.windows.get(port))
				.then((state) => {
					if (this.ports.has(port)) port.postMessage({ type: "state", state });
				})
				.catch(logFailure);
		}
	}
}

/** Errors are logged by their message only; no request, response or token. */
function logFailure(/** @type {unknown} */ error) {
	console.warn("[cerea]", error instanceof Error ? error.message : String(error));
}
