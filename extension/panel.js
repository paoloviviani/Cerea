/**
 * The side panel. It holds no token: it shows what the service worker says and asks it to act.
 * Host permissions are asked here, from the user's click.
 */

import { originPattern, parseCereaAddress } from "./shared/url.js";

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

const STATUS = {
	off: "",
	connecting: "Connecting…",
	online: "Connected",
	waiting: "Reconnecting…",
	update: "Update needed",
	replaced: "Not connected",
	not_allowed: "Not allowed",
	removed: "Not connected",
};
const VIEWS = ["loading", "setup", "signin", "access", "session", "chat"];

/** @type {chrome.runtime.Port} */
let port;
/** @type {any} */
let state = null;
/** @type {number | undefined} */
let windowId;
let shown = "loading";

function connect() {
	port = chrome.runtime.connect({ name: "panel" });
	port.onMessage.addListener((message) => {
		if (message?.type === "state") render(message.state);
	});
	// The service worker was stopped: a new port wakes it.
	port.onDisconnect.addListener(() => setTimeout(connect, 300));
	port.postMessage({ type: "hello", windowId });
}

const send = (/** @type {Record<string, unknown>} */ message) => port.postMessage(message);

function setText(/** @type {HTMLElement} */ element, /** @type {string} */ text) {
	if (element.textContent !== text) element.textContent = text;
}

function showError(/** @type {string} */ view, /** @type {string | null} */ text) {
	const error = /** @type {HTMLElement} */ ($(`view-${view}`).querySelector(".error"));
	setText(error, text ?? "");
	error.hidden = !text;
}

function render(/** @type {any} */ next) {
	state = next;
	let view = next.phase;
	if (view === "ready") view = next.cereaSession ? "chat" : "session";
	if (next.phase === "ready" && next.needsAccess.length) view = "access";
	if (view === "session" && next.cereaSession === null) view = "loading";

	for (const name of VIEWS) {
		const element = name === "chat" ? $("cerea") : $(`view-${name}`);
		element.hidden = name !== view;
	}
	const frame = /** @type {HTMLIFrameElement} */ ($("cerea"));
	if (view === "chat") {
		const url = `${next.base}/`;
		if (frame.dataset.url !== url) {
			frame.dataset.url = url;
			frame.src = url;
		}
	} else if (frame.dataset.url) {
		delete frame.dataset.url;
		frame.removeAttribute("src");
	}

	const ready = next.phase === "ready";
	const status = $("status");
	status.dataset.state = ready ? next.link.state : "";
	setText(
		status,
		ready ? (STATUS[/** @type {keyof typeof STATUS} */ (next.link.state)] ?? "") : ""
	);
	$("menu-button").hidden = next.phase === "setup";
	if (next.phase === "setup") closeMenu();
	$("open-tab").hidden = !ready;
	$("sign-out").hidden = !ready;
	setText($("version"), `Version ${next.version}`);
	$("group-bar").hidden = !next.groupElsewhere;
	$("stopped-bar").hidden = !(ready && next.stopped);

	// The access view says why itself.
	const detail = ready && view !== "access" ? (next.link.detail ?? "") : "";
	$("link-bar").hidden = !detail;
	setText($("link-detail"), detail);
	$("reconnect").hidden = !["replaced", "update", "not_allowed", "waiting"].includes(
		next.link.state
	);

	if (view === "setup") showError("setup", next.notice);
	if (view === "signin") {
		showError("signin", next.notice);
		setText($("signin-title"), next.name ? `Sign in to ${next.name}` : "Sign in");
		setText($("signin-address"), next.base);
		$("signin-start").hidden = !!next.pending;
		$("signin-wait").hidden = !next.pending;
		setText($("sign-in"), next.needsAccess.length ? "Allow access and sign in" : "Sign in");
		setText($("user-code"), next.pending?.userCode ?? "");
	}

	if (view === "access") {
		const addresses = next.needsAccess.map((/** @type {string} */ p) => p.replace(/\/\*$/, ""));
		setText($("blocked-address"), addresses.join("\n"));
	}

	const key = view === "signin" && next.pending ? "wait" : view;
	if (key !== shown) {
		shown = key;
		if (key === "access") showError("access", null);
		const focus = {
			setup: "address",
			signin: "sign-in",
			wait: "open-sign-in",
			access: "allow-access",
			session: "open-cerea",
		}[/** @type {"setup"} */ (key)];
		if (focus) $(focus).focus();
	}
}

function closeMenu() {
	$("menu").hidden = true;
	$("menu-button").setAttribute("aria-expanded", "false");
}

$("menu-button").addEventListener("click", () => {
	const open = $("menu").hidden;
	$("menu").hidden = !open;
	$("menu-button").setAttribute("aria-expanded", String(open));
	if (open) {
		const first = /** @type {HTMLElement | null} */ (
			$("menu").querySelector("button:not([hidden])")
		);
		first?.focus();
	}
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && !$("menu").hidden) {
		closeMenu();
		$("menu-button").focus();
	}
});
document.addEventListener("click", (event) => {
	const target = /** @type {Node} */ (event.target);
	if (!$("menu").contains(target) && !$("menu-button").contains(target)) closeMenu();
});
// A click in the framed page does not reach this document.
window.addEventListener("blur", closeMenu);

$("address-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const input = /** @type {HTMLInputElement} */ ($("address")).value;
	const parsed = parseCereaAddress(input);
	if (!parsed.ok) {
		showError("setup", parsed.error);
		return;
	}
	// Asked first, while the click still counts as the user's.
	const granted = await chrome.permissions.request({ origins: [originPattern(parsed.base)] });
	if (!granted) {
		showError("setup", "Cerea needs access to that address to connect. Try again and allow it.");
		return;
	}
	showError("setup", null);
	send({ type: "setAddress", input });
});

$("sign-in").addEventListener("click", async () => {
	const origins = [...new Set([state.issuerPattern, ...state.needsAccess])];
	const granted = await chrome.permissions.request({ origins });
	if (!granted) {
		showError("signin", "Cerea needs access to the sign-in page. Try again and allow it.");
		return;
	}
	send({ type: "signIn" });
});

$("allow-access").addEventListener("click", async () => {
	const granted = await chrome.permissions.request({ origins: state.needsAccess });
	if (!granted) {
		showError("access", "Cerea needs that access to work here. Try again and allow it.");
		return;
	}
	showError("access", null);
	send({ type: "check" });
});

for (const [id, type] of [
	["open-tab", "openCerea"],
	["open-cerea", "openCerea"],
	["sign-out", "signOut"],
	["change-address", "changeAddress"],
	["other-address", "changeAddress"],
	["open-sign-in", "openSignIn"],
	["cancel-sign-in", "cancelSignIn"],
	["show-group", "showGroup"],
	["reconnect", "reconnect"],
	["resume", "resume"],
]) {
	$(id).addEventListener("click", () => {
		closeMenu();
		send({ type });
	});
}

// Back from the tab where the user signed in to Cerea.
document.addEventListener("visibilitychange", () => {
	if (!document.hidden) send({ type: "check" });
});
window.addEventListener("focus", () => send({ type: "check" }));

windowId = (await chrome.windows.getCurrent()).id;
connect();
