import { dedupeLog } from "../shared/dedupe.ts";
import { homeButtonVisible } from "../shared/home.ts";
import type { AppState, Calls, FilesResult, GalopinInfo, ServerInfo } from "../shared/ipc.ts";

declare global {
	interface Window {
		cerea: {
			call(channel: string, arg?: unknown): Promise<unknown>;
			on(event: string, cb: (data: unknown) => void): () => void;
		};
	}
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const call = <C extends keyof Calls>(c: C, arg?: Calls[C]) => window.cerea.call(c, arg);
const msg = (e: unknown) =>
	e instanceof Error
		? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
		: String(e);

let state: AppState | undefined;
let candidate: ServerInfo | undefined;
let switchCandidate: ServerInfo | undefined;

/** The host of the active tab when it is a web page (what "Clear data for this site" acts on), else null. */
function activeSiteHost(b: AppState["browser"]): string | null {
	const t = b.tabs.find((x) => x.active);
	if (!t) return null;
	try {
		const u = new URL(t.url);
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		return u.hostname.replace(/^\[|\]$/g, "").toLowerCase() || null;
	} catch {
		return null;
	}
}
/** The host the open "Clear data" confirmation names, if one is open. */
let clearing: string | null = null;

function show(el: HTMLElement, on: boolean) {
	el.hidden = !on;
}

/** A Lucide icon from the sprite in index.html. */
function icon(name: string): SVGSVGElement {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("class", "icon");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
	use.setAttribute("href", `#i-${name}`);
	svg.append(use);
	return svg;
}

let logProfile = "";
function render() {
	if (!state) return;
	const s = state;
	// Each profile has its own log: another profile's lines are not shown or read for its sign-in.
	const activeId = s.profiles.find((p) => p.active)?.id ?? "";
	if (activeId !== logProfile) {
		logProfile = activeId;
		files = undefined;
		filesAt = 0;
		workingLine = "";
		void call("galopin:logs").then((t) => {
			logLines = String(t).split("\n").filter(Boolean);
			if (logShown) renderLog();
		});
	}
	// macOS: the header is the title bar (C177); its left edge leaves room for the traffic lights.
	document.documentElement.dataset.platform = s.platform;
	document.documentElement.toggleAttribute("data-fullscreen", s.fullScreen);
	const first = !s.server;
	const open = !first && s.panel.open;
	const pane = s.panel.pane;
	show($("setup"), first);
	show($("side"), open);
	document.documentElement.style.setProperty("--side-w", `${s.panel.width}px`);
	for (const b of document.querySelectorAll<HTMLButtonElement>("#bar [data-pane]")) {
		b.hidden = first;
		b.setAttribute("aria-pressed", String(open && b.dataset.pane === pane));
	}
	const working = !first && s.panel.working;
	$("tab-browser").classList.toggle("working", working);
	// The dot pulses only while the window can be seen, by the main process's own word.
	$("tab-browser").classList.toggle("pulsing", working && s.windowShowing);
	$("tab-browser-label").textContent = working ? "Browser working\u2026" : "Browser";
	$("open-cerea").hidden = first;
	// The empty group would draw as a speck at the edge of the header on the first-run screen.
	$("tools").hidden = first;
	$("cerea-home").hidden = first || !s.cereaAway;
	// The profile box is the title once there is a profile; the plain name only before that.
	$("server-name").textContent = s.server?.name ?? "Cerea";
	show($("server-name"), s.profiles.length === 0);
	const logo = $<HTMLImageElement>("logo");
	logo.hidden = !s.server?.icon;
	if (s.server?.icon) logo.src = s.server.icon;
	for (const p of ["browser", "galopin", "server"] as const)
		show($(`pane-${p}`), open && pane === p);

	// galopin: the card is drawn from `galopin:info`, fetched when this tab is showing
	if (open && pane === "galopin") {
		if (!info) renderGalopinLoading();
		scheduleInfo();
	}
	$<HTMLInputElement>("s-login").checked = s.startAtLogin;
	$("s-about").textContent =
		`Cerea desktop ${s.version}${s.packaged ? "" : " (development build)"}. ${
			s.platform === "darwin"
				? "This Mac build is not signed or notarised by Apple, so macOS asks you to confirm the first time you open it, and the app does not update itself: download a new version to update."
				: "The app does not update itself yet: install a new version to update."
		}`;
	renderProfiles(s);

	// browser
	show($("panel-note"), s.panel.note);
	const b = s.browser;
	// The Home button: the panel's pages are not home, the profile has a home to go back to.
	const active = b.tabs.find((t) => t.active);
	show($("nav-home"), homeButtonVisible(active?.url, s.server?.address));
	// A page whose renderer died or hung: the panel says so and offers Reload (the tab keeps its address).
	show($("page-stopped"), !!active?.fault);
	$("page-stopped-url").textContent = active?.fault ? active.url : "";
	const tabs = $("tabs");
	tabs.replaceChildren(
		...b.tabs.map((t) => {
			// A tab: its title activates it; the cross, a middle click or a right click closes it.
			const name = t.title || t.url || "New tab";
			const close = () => void call("browser:tab", { action: "close", id: t.id });
			const el = document.createElement("span");
			el.className = "tab";
			el.classList.toggle("active", t.active);
			el.classList.toggle("stopped", !!t.fault);
			const label = document.createElement("button");
			label.className = "tab-label";
			const title = document.createElement("span");
			title.textContent = name;
			label.append(icon("globe"), title);
			label.title = t.url;
			label.setAttribute("aria-pressed", String(t.active));
			label.onclick = () => void call("browser:tab", { action: "activate", id: t.id });
			const x = document.createElement("button");
			x.className = "tab-close";
			x.append(icon("x"));
			x.title = "Close tab";
			x.setAttribute("aria-label", `Close ${name}`);
			x.onclick = close;
			el.onauxclick = (ev) => {
				if (ev.button === 1) (ev.preventDefault(), close());
			};
			el.oncontextmenu = (ev) => (ev.preventDefault(), close());
			el.append(label, x);
			return el;
		})
	);
	// A tab that is off to the side of a long strip scrolls into view.
	tabs.querySelector(".tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
	markTabOverflow(tabs);
	// "Clear data for this site": acts on the active web page's site; the confirmation closes when
	// that page is gone or has moved to another site.
	const siteHost = activeSiteHost(b);
	$<HTMLButtonElement>("nav-clear").disabled = !siteHost;
	if (clearing && clearing !== siteHost) clearing = null;
	show($("clear-confirm"), clearing !== null);
	if (clearing)
		$("clear-text").textContent =
			`Clear cookies and stored data for ${clearing.replace(/^www\./, "")} in this profile? You'll be signed out of it.`;
	// No pages: say what this area is for, and nothing to go back or forward to.
	show($("browser-empty"), b.tabs.length === 0);
	for (const id of ["nav-back", "nav-forward", "nav-reload"])
		$<HTMLButtonElement>(id).disabled = b.tabs.length === 0;
	const text = $("control-text");
	const btn = $<HTMLButtonElement>("control-button");
	// The status bar's dot: idle (grey), Cerea working (green, pulsing while the window shows), you in control (amber).
	const control = $("control");
	control.classList.toggle("user", b.mode === "user");
	control.classList.toggle("working", b.mode !== "user" && b.agentBusy);
	control.classList.toggle("idle", b.mode !== "user" && !b.agentBusy);
	control.classList.toggle("pulsing", b.mode !== "user" && b.agentBusy && s.windowShowing);
	if (b.mode === "user") {
		text.textContent = "You are in control. Cerea waits.";
		btn.textContent = "Hand back to Cerea";
	} else if (b.agentBusy) {
		text.textContent = "Cerea is browsing. Watch, or take over.";
		btn.textContent = "Take over";
	} else {
		text.textContent = b.connected
			? "Cerea can use this browser."
			: "Cerea uses this browser for its tasks.";
		btn.textContent = "Take over";
	}
	btn.onclick = () => void call("browser:control", { mode: b.mode === "user" ? "agent" : "user" });
	reportLayout();
}

function renderProfiles(s: AppState) {
	const sel = $<HTMLSelectElement>("profile-select");
	sel.hidden = s.profiles.length === 0;
	sel.replaceChildren(
		...s.profiles.map((p) => {
			const o = document.createElement("option");
			o.value = p.id;
			o.textContent = p.name;
			o.selected = p.active;
			return o;
		}),
		Object.assign(document.createElement("option"), {
			value: "__add",
			textContent: "Add profile\u2026",
		})
	);
	const list = $("profile-list");
	// Not rebuilt while a name is being typed.
	if (list.contains(document.activeElement)) return;
	list.replaceChildren(
		...s.profiles.map((p) => {
			const li = document.createElement("li");
			const name = document.createElement("input");
			name.type = "text";
			name.value = p.name;
			name.maxLength = 40;
			name.setAttribute("aria-label", "Profile name");
			name.onchange = () => void call("profile:rename", { id: p.id, name: name.value });
			li.classList.toggle("active", p.active);
			const addr = document.createElement("span");
			addr.className = "addr muted";
			if (p.active) {
				const badge = document.createElement("span");
				badge.className = "badge";
				badge.textContent = "Active";
				addr.append(badge);
			}
			addr.append(p.address);
			const use = document.createElement("button");
			use.textContent = "Switch";
			use.disabled = p.active;
			use.onclick = () => void call("profile:switch", { id: p.id });
			const rm = document.createElement("button");
			rm.textContent = "Remove\u2026";
			rm.onclick = () => void call("profile:remove", { id: p.id });
			li.append(name, addr, use, rm);
			return li;
		})
	);
}

function reportLayout() {
	if (!state || !state.panel.open) return;
	const r = $("browser-rect").getBoundingClientRect();
	void call("browser:layout", {
		x: Math.round(r.x),
		y: Math.round(r.y),
		width: Math.round(r.width),
		height: Math.round(r.height),
		visible: state.panel.pane === "browser" && r.width > 0,
	});
}

/** galopin's output, kept whole; shown de-duplicated (a repeated line once, with a count). */
let logLines: string[] = [];
let logShown = false;
let busy: string | null = null;
/** A pairing or install asked here and not yet answered; `info.working` covers the rest. */
let asked = false;
/** galopin's last line while it works: it can hold the sign-in link or code, so a redraw keeps it. */
let workingLine = "";
function log(line: string) {
	logLines = [...logLines.slice(-499), line];
	// While pairing or signing in, galopin's own words (a link to open, a code to type) are the news.
	if (
		(busy === "pair" ||
			busy === "sign in" ||
			busy === "add coding agents" ||
			busy === "install engine") &&
		!line.startsWith("$")
	)
		$("g-detail").textContent = workingLine = line;
	if (logShown) renderLog();
	scheduleInfo();
}
function renderLog() {
	const out = $("g-out");
	out.textContent = dedupeLog(logLines)
		.map((l) => (l.count > 1 ? `${l.text}  (x${l.count})` : l.text))
		.join("\n");
	out.scrollTop = out.scrollHeight;
}
async function run(label: string, p: Promise<unknown>) {
	busy = label;
	try {
		const r = await p;
		if (typeof r === "string" && r) log(r);
	} catch (e) {
		log(`${label}: ${msg(e)}`);
	} finally {
		busy = null;
	}
	scheduleInfo();
}

let info: GalopinInfo | undefined;
let files: FilesResult | undefined;
let filesAt = 0;
/** One `files:list` at a time: it waits its turn behind a pairing or an install, which can be minutes. */
let filesPending = false;
let filesStale = false;
let infoTimer: ReturnType<typeof setTimeout> | undefined;
/** The user chose "Add coding agents": the pairing options show, with a button that re-pairs. */
let addingAgents = false;
let recordedEngine = "";
/** One fetch for any burst of changes, and only while the This computer tab is showing. */
function scheduleInfo(forceFiles = false) {
	if (forceFiles) filesStale = true;
	if (!state?.panel.open || state.panel.pane !== "galopin") return;
	clearTimeout(infoTimer);
	infoTimer = setTimeout(async () => {
		try {
			info = (await call("galopin:info")) as GalopinInfo;
			if (info.pairing !== "ok") files = undefined;
			// Drawn before the folder list is in: see `filesPending`.
			renderGalopin();
			if (info.pairing === "ok") await loadFiles();
		} catch {
			// the tab shows what it had
		}
	}, 250);
}

/** The folder list is galopin's to read: asked again after a change and now and then, not on every log line. */
async function loadFiles() {
	if (filesPending || (!filesStale && Date.now() - filesAt <= 5000)) return;
	filesPending = true;
	const profile = logProfile;
	try {
		do {
			filesStale = false;
			files = (await call("files:list").catch(() => undefined)) as FilesResult | undefined;
		} while (filesStale);
	} finally {
		filesPending = false;
	}
	// The answer for a profile that was left meanwhile is not this one's.
	if (profile !== logProfile || info?.pairing !== "ok") {
		files = undefined;
		filesAt = 0;
		if (profile !== logProfile) scheduleInfo(true);
		return;
	}
	filesAt = Date.now();
	renderGalopin();
}

/** Before the first answer from the main process: a line saying so, not an empty card. */
function renderGalopinLoading() {
	$("g-card").className = "panel status idle";
	$("g-headline").textContent = "Checking this computer…";
	$("g-detail").textContent = "";
	$("g-primary").hidden = true;
	$("g-pair-options").hidden = true;
	$("g-add-agents").hidden = true;
	for (const id of ["g-caps-title", "g-caps", "g-folders", "g-tools"]) $(id).hidden = true;
}

interface CapRow {
	on: boolean;
	/** A cross the user cannot fix stays grey instead of red. */
	neutral?: boolean;
	title: string;
	text: string;
	/** A second line, in the muted style (a state that is not the row's main fact). */
	note?: string;
	action?: { label: string; run: () => void; disabled?: boolean };
}

function capRow(r: CapRow): HTMLLIElement {
	const li = document.createElement("li");
	const mark = document.createElement("span");
	mark.className = `mark ${r.on ? "on" : "off"}${r.neutral ? " neutral" : ""}`;
	mark.setAttribute("role", "img");
	mark.setAttribute("aria-label", r.on ? "On" : "Off");
	const body = document.createElement("div");
	const t = document.createElement("strong");
	t.textContent = r.title;
	const d = document.createElement("div");
	d.className = "muted";
	d.textContent = r.text;
	body.append(t, d);
	if (r.note) {
		const n = document.createElement("div");
		n.className = "muted";
		n.textContent = r.note;
		body.append(n);
	}
	li.append(mark, body);
	if (r.action) {
		const b = document.createElement("button");
		b.textContent = r.action.label;
		b.onclick = r.action.run;
		b.disabled = !!r.action.disabled;
		li.append(b);
	}
	return li;
}

/** The paired engine as the user reads it ("Vibe", not "vibe"). */
const engineLabel = (i: GalopinInfo, engine = i.engine) =>
	i.tools.find((t) => t.tool === engine)?.label ?? (engine || "opencode");

const isWorking = (i: GalopinInfo) => i.working || asked;

/** The capability rows, one per thing this computer can give the server, from facts the main process reads. */
function capabilityRows(i: GalopinInfo, files: FilesResult | undefined): CapRow[] {
	const rows: CapRow[] = [];
	rows.push({
		on: true,
		title: "Connectors",
		text:
			i.connectors === 0
				? "No connectors yet."
				: `${i.connectors} connector${i.connectors === 1 ? "" : "s"}.`,
		action: {
			label: "Edit connectors…",
			run: () => void run("connectors", call("galopin:edit-connectors")),
		},
	});
	if (i.mode === "agent") {
		const label = engineLabel(i);
		rows.push({
			on: i.engineInstalled,
			title: "Coding agents",
			text: i.engineInstalled
				? `On, with ${label}.`
				: i.preparing
					? `Installing ${label}…`
					: `${label} is not installed, so coding agents cannot start.`,
			...(i.engineInstalled || i.preparing
				? {}
				: {
						action: {
							label: `Install ${label}`,
							run: () => void setUp("install engine", () => call("galopin:install-engine")),
							disabled: isWorking(i),
						},
					}),
			note:
				i.confirmation === "pending"
					? "Waiting for confirmation under Computers in the chat."
					: i.confirmation === "confirmed"
						? "Confirmed under Computers in the chat."
						: undefined,
		});
	} else if (i.codeAgents === "not-allowed") {
		rows.push({
			on: false,
			neutral: true,
			title: "Coding agents",
			text: "Not available on your account.",
		});
	} else {
		rows.push({
			on: false,
			title: "Coding agents",
			text: `Not added. This computer is paired with ${i.serverName} for connectors only.`,
			action: { label: "Add coding agents", run: startAddingAgents, disabled: isWorking(i) },
		});
	}
	rows.push(
		i.browser.owner === "app"
			? {
					on: true,
					title: "Browser",
					text: `This app's browser. ${i.serverName} can use it while the app is open.`,
				}
			: i.browser.owner === "other" || i.browser.owner === "custom"
				? {
						on: false,
						title: "Browser",
						text:
							i.browser.owner === "other"
								? "The browser of another app profile or install on this computer is used instead of this one."
								: "Your own cerea-playwright entry is used instead of this app's browser.",
						action: {
							label: "Use this app's browser",
							run: () => void run("browser", call("galopin:use-app-browser")),
						},
					}
				: { on: false, title: "Browser", text: "Being set up with this app's browser." }
	);
	const list = files?.state === "ok" ? files.folders : [];
	const shared = list.filter((f) => f.kind === "folder").length;
	// Not known yet (the first list is still on its way): no row, rather than "none shared".
	if (!files && filesPending) return rows;
	rows.push(
		files?.state === "unsupported"
			? {
					on: false,
					title: "Folders",
					text: "Sharing folders needs a newer version of this app.",
				}
			: {
					on: shared > 0,
					title: "Folders",
					text:
						shared === 0
							? "No folders shared yet"
							: `${shared} folder${shared === 1 ? "" : "s"} shared with the chat.`,
				}
	);
	return rows;
}

function startAddingAgents() {
	addingAgents = true;
	renderGalopin();
}

function renderFolders(i: GalopinInfo) {
	const box = $("g-folders");
	const f = files;
	show(box, i.pairing === "ok" && !!f && f.state !== "error");
	if (i.pairing !== "ok" || !f || f.state === "error") return;
	const list = f.state === "ok" ? f.folders : [];
	show($("g-folders-old"), f.state === "unsupported");
	show($("g-folders-empty"), f.state === "ok" && list.length === 0);
	show($("g-folders-list"), list.length > 0);
	show($("g-folder-add"), f.state === "ok");
	$("g-folders-help").textContent =
		`The chat on ${i.serverName} (profile ${i.profileName}) can use these folders while this profile is active and the app is open.`;
	$("g-folders-list").replaceChildren(
		...list.map((d) => {
			const li = document.createElement("li");
			const name = document.createElement("strong");
			name.textContent = d.path;
			name.className = "path";
			li.append(name);
			const flag = document.createElement("span");
			flag.className = "muted";
			flag.textContent = d.missing
				? "Not found"
				: d.kind === "workspace"
					? "Workspace, read only"
					: "";
			if (d.kind === "folder") {
				const rm = document.createElement("button");
				rm.textContent = "Remove";
				rm.onclick = () =>
					void run("folders", call("files:remove", { path: d.path })).then(() =>
						scheduleInfo(true)
					);
				li.append(rm);
				if (flag.textContent) li.append(flag);
				const label = document.createElement("label");
				const box = document.createElement("input");
				box.type = "checkbox";
				box.checked = d.write;
				box.onchange = () =>
					void run("folders", call("files:set", { path: d.path, write: box.checked })).then(() =>
						scheduleInfo(true)
					);
				label.append(box, " Allow changes");
				li.append(label);
			} else if (flag.textContent) li.append(flag);
			return li;
		})
	);
}

function renderGalopin() {
	const i = info;
	if (!i || !state) return;
	const available = state.galopin.available;
	const headline = $("g-headline");
	const detail = $("g-detail");
	const primary = $<HTMLButtonElement>("g-primary");
	const options = $<HTMLDetailsElement>("g-pair-options");
	let action: (() => void) | undefined;
	/** The card's action pairs: it waits while something is being set up. */
	let pairs = false;
	const working = isWorking(i);
	// The card's dot: green when Cerea can reach this computer, amber when something needs the user, grey otherwise.
	let tone: "ok" | "warn" | "idle" = "idle";
	options.hidden = true;
	primary.hidden = false;
	primary.disabled = false;
	if (i.pairing !== "ok") addingAgents = false;
	// Pairing sends the chosen engine, so the choice starts on the one this computer already uses
	// (set again only when that changes, so the user's own choice stays).
	if ((i.engine || "opencode") !== recordedEngine) {
		recordedEngine = i.engine || "opencode";
		const select = $<HTMLSelectElement>("p-engine");
		if ([...select.options].some((o) => o.value === recordedEngine)) select.value = recordedEngine;
	}
	const profileLine = i.profileName ? `Profile ${i.profileName}. ` : "";
	if (!available) {
		headline.textContent = "This app cannot pair this computer.";
		detail.textContent =
			"This build of the app does not include what pairing needs. Install a build that does.";
		primary.hidden = true;
	} else if (i.preparing && !i.running) {
		const label = engineLabel(i, i.preparing);
		headline.textContent =
			i.pairing === "ok" ? `Connecting to ${i.serverName}` : `Getting ${label} ready`;
		detail.textContent =
			i.pairing === "ok"
				? `${profileLine}Getting ${label} ready. The first time can take a few minutes.`
				: `${profileLine}This computer is paired once ${label} is installed. The first time can take a few minutes.`;
		primary.textContent = "Stop";
		action = () => void run("stop", call("galopin:stop"));
	} else if (i.pairing === "other") {
		tone = "warn";
		headline.textContent = `Not paired with ${i.serverName} yet`;
		detail.textContent = `${profileLine}This computer is paired with ${i.otherAddress}, not with ${i.serverName}. That pairing is left as it is.`;
		primary.textContent = "Pair for this profile";
		options.hidden = false;
		action = () => pair(false);
		pairs = true;
	} else if (i.pairing === "none") {
		headline.textContent = `Not paired with ${i.serverName} yet`;
		detail.textContent = `${profileLine}Pairing lets ${i.serverName} reach your connectors, use this app's browser and work with the folders you share. Coding agents can be added in the options.`;
		primary.textContent = "Pair this computer";
		options.hidden = false;
		action = () => pair(false);
		pairs = true;
	} else if (i.signIn === "revoked") {
		tone = "warn";
		headline.textContent = `Removed from ${i.serverName}`;
		detail.textContent = `${profileLine}This computer was removed in the chat's /code panel, so ${i.serverName} refuses it for good and signing in again cannot bring it back. Pair it again: it appears as a new computer that you confirm.`;
		primary.textContent = "Pair this computer again";
		options.hidden = false;
		action = () => pair(false);
		pairs = true;
	} else if (i.signIn === "expired") {
		tone = "warn";
		headline.textContent = "Sign-in expired";
		detail.textContent = `This computer's sign-in to ${i.serverName} ended. Sign in again to carry on; nothing else changes.`;
		primary.textContent = "Sign in again";
		action = () => void run("sign in", call("galopin:signin"));
	} else if (i.running) {
		tone = "ok";
		headline.textContent = `Connected to ${i.serverName}`;
		detail.textContent = i.preparing
			? `${profileLine}Getting ${engineLabel(i, i.preparing)} ready. The first time can take a few minutes.`
			: `${profileLine}While this app is open, ${i.serverName} can use what is checked below. Stop cuts the connection; the pairing is kept.`;
		primary.textContent = "Stop";
		action = () => void run("stop", call("galopin:stop"));
	} else {
		headline.textContent = `Paired with ${i.serverName}, not connected`;
		detail.textContent = `${profileLine}${i.serverName} cannot use this computer until you start the connection.`;
		primary.textContent = "Start";
		action = () => void run("start", call("galopin:start"));
	}
	// Adding coding agents re-uses the pairing options; its own button replaces the card's action.
	const adding = addingAgents && i.pairing === "ok" && i.mode === "connectors";
	if (adding) {
		options.hidden = false;
		options.open = true;
		$("g-pair-summary").textContent = "Coding agents";
		$<HTMLInputElement>("p-agent").checked = true;
		show($("p-agent-opts"), true);
	} else {
		$("g-pair-summary").textContent = "Pairing options";
		$<HTMLInputElement>("p-agent").disabled = false;
		show($("p-agent-opts"), $<HTMLInputElement>("p-agent").checked && !options.hidden);
	}
	show($("p-agent-label"), !adding);
	show($("g-add-agents"), adding);
	$<HTMLButtonElement>("g-add-agents-go").disabled = working;
	primary.disabled = pairs && working;
	// While it works and nothing is being downloaded, galopin's own words are the news.
	if (working && !i.preparing && workingLine) detail.textContent = workingLine;
	$("g-card").className = `panel status ${tone}`;
	// Only the card's one action is the primary button: Stop is a quiet one.
	primary.classList.toggle("primary", !i.running || i.signIn !== "ok");
	primary.onclick = () => action?.();

	const paired = available && i.pairing === "ok";
	show($("g-caps-title"), paired);
	show($("g-caps"), paired);
	$("g-caps-title").textContent = `What this computer gives ${i.serverName}`;
	$("g-caps").replaceChildren(...(paired ? capabilityRows(i, files).map(capRow) : []));
	renderFolders(i);

	// Coding tools start a coding agent, so they show only when coding agents are on.
	const agentOn = paired && i.mode === "agent";
	show($("g-tools"), agentOn);
	$("g-tools-help").textContent =
		`Open a coding tool in a terminal, already set up to use ${i.serverName}.`;
	const list = $("g-tools-list");
	list.replaceChildren(
		...i.tools.map((t) => {
			const li = document.createElement("li");
			li.className = t.installed ? "" : "absent";
			const name = document.createElement("strong");
			name.textContent = t.label;
			li.append(name);
			if (!t.installed) {
				const missing = document.createElement("span");
				missing.className = "muted";
				missing.textContent = "Not installed";
				li.append(missing);
			} else {
				const launch = document.createElement("button");
				launch.textContent = "Launch";
				launch.onclick = () => void run("launch", call("galopin:launch", { tool: t.tool }));
				li.append(launch);
				const label = document.createElement("label");
				label.hidden = !i.ownsDefault; // the shims follow the default pairing: only its owner switches them
				const sw = document.createElement("input");
				sw.type = "checkbox";
				sw.checked = t.byDefault;
				sw.onchange = () =>
					void run(
						"setup",
						call("galopin:setup", { tool: t.tool, remove: !sw.checked, makeDefault: sw.checked })
					);
				label.append(sw, " Use it through this computer's pairing by default");
				li.append(label);
				if (t.byDefault && i.ownsDefault) {
					const note = document.createElement("span");
					note.className = "muted note";
					note.textContent = `To use it, put ${i.shimDir} first on your PATH.`;
					li.append(note);
				}
			}
			return li;
		})
	);

	const note = $("g-tools-note");
	note.hidden = i.ownsDefault;
	note.textContent = i.ownsDefault
		? ""
		: i.defaultOwner
			? `Coding tools started by default use the pairing of ${i.defaultOwner}, not this profile's.`
			: "Coding tools started by default use galopin's own pairing, not this profile's.";
	// Another galopin on this computer (a terminal or a service): the warning, and a stop when its command is known.
	const other = i.otherGalopins[0];
	show($("g-other"), !!other);
	if (other) {
		$("g-other-text").textContent =
			`Another galopin is running on this computer (PID ${other.pid}${other.command ? `: ${other.command}` : ""}${other.fromConnector ? ", started by the Cerea connector app" : ""}). ` +
			"Cerea may be talking to that copy, and galopin here cannot start with this pairing while it runs. " +
			"Stop it in its terminal (Ctrl-C), or stop it here.";
		const stop = $<HTMLButtonElement>("g-other-stop");
		show(stop, !!other.command);
		stop.dataset.pid = String(other.pid);
	}
	// No tray icon on this desktop (or it could not be created): one line says where closing the window leaves the app.
	$("g-tray-note").textContent = i.trayNote ?? "";
	show($("g-tray-note"), !!i.trayNote);
	$("g-version").textContent = `galopin updates with the app (${i.version || "version unknown"}).`;
}

/** The pairing options as the user set them: a new pairing, or (`replace`) coding agents added to an existing one. */
function pairArg() {
	const agent = $<HTMLInputElement>("p-agent");
	const checked = (id: string) => $<HTMLInputElement>(id).checked || undefined;
	const roots = $<HTMLTextAreaElement>("p-roots")
		.value.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	// No sign-in choice in the app: galopin picks the flow (the browser here, the code where the
	// identity provider needs it). `galopin enroll --device|--loopback` stays for the command line.
	const arg = agent.checked
		? {
				agent: true,
				engine: $<HTMLSelectElement>("p-engine").value as "opencode" | "goose" | "vibe",
				defaultGroup: checked("p-default-group"),
				noTerminal: checked("p-no-terminal"),
				noFiles: checked("p-no-files"),
				allowFileWrite: checked("p-file-write"),
				allowProjectConfig: checked("p-project-config"),
				...(roots.length ? { workspaceRoots: roots } : {}),
			}
		: { agent: false };
	return JSON.parse(JSON.stringify(arg));
}

function pair(addAgents: boolean) {
	if (addAgents) {
		addingAgents = false;
		const arg = { ...pairArg(), agent: true };
		void setUp("add coding agents", () => call("galopin:add-agents", arg));
		return;
	}
	const arg = pairArg();
	void setUp("pair", () => call("galopin:pair", arg));
}

/** A pairing or an engine install: its buttons are off from the click until the answer. */
async function setUp(label: string, start: () => Promise<unknown>) {
	if (asked) return;
	asked = true;
	workingLine = "";
	const done = run(label, start());
	renderGalopin();
	await done;
	asked = false;
	renderGalopin();
}

function card(prefix: "setup" | "switch", info: ServerInfo | undefined) {
	show($(`${prefix}-card`), !!info);
	if (!info) return;
	$(`${prefix}-name`).textContent = info.name;
	$(`${prefix}-url`).textContent = info.address;
	if (prefix === "setup") {
		const img = $<HTMLImageElement>("setup-icon");
		img.hidden = !info.icon;
		if (info.icon) img.src = info.icon;
	}
}

/** While a server is being checked (it can take seconds), the form's button says so and cannot be pressed twice. */
function busyButton(form: HTMLElement): () => void {
	const b = form.querySelector("button")!;
	const label = b.textContent;
	b.disabled = true;
	b.textContent = "Checking\u2026";
	return () => {
		b.disabled = false;
		b.textContent = label;
	};
}

function wire() {
	for (const b of document.querySelectorAll<HTMLButtonElement>("#bar [data-pane]")) {
		b.onclick = () => {
			const want = b.dataset.pane as "browser" | "galopin" | "server";
			const showing = !!state?.panel.open && state.panel.pane === want;
			void call("panel:set", { open: !showing, pane: want });
		};
	}
	$<HTMLInputElement>("s-login").onchange = (e) =>
		void call("app:login", { enabled: (e.target as HTMLInputElement).checked });
	$("open-cerea").onclick = () => void call("app:open-cerea");
	$("cerea-home").onclick = () => void call("app:cerea-home");
	$("setup-form").onsubmit = async (e) => {
		e.preventDefault();
		const done = busyButton($("setup-form"));
		$("setup-error").textContent = "";
		candidate = undefined;
		card("setup", undefined);
		try {
			candidate = (await call("server:probe", {
				address: $<HTMLInputElement>("setup-address").value,
			})) as ServerInfo;
			card("setup", candidate);
		} catch (err) {
			$("setup-error").textContent = msg(err);
		} finally {
			done();
		}
	};
	$("setup-use").onclick = async () => {
		if (!candidate) return;
		try {
			await call("profile:add", { address: candidate.address });
		} catch (err) {
			$("setup-error").textContent = msg(err);
		}
	};
	$("switch-form").onsubmit = async (e) => {
		e.preventDefault();
		const done = busyButton($("switch-form"));
		$("switch-error").textContent = "";
		switchCandidate = undefined;
		card("switch", undefined);
		try {
			switchCandidate = (await call("server:probe", {
				address: $<HTMLInputElement>("switch-address").value,
			})) as ServerInfo;
			card("switch", switchCandidate);
		} catch (err) {
			$("switch-error").textContent = msg(err);
		} finally {
			done();
		}
	};
	$("switch-go").onclick = async () => {
		if (!switchCandidate) return;
		try {
			await call("profile:add", { address: switchCandidate.address });
			card("switch", undefined);
			$<HTMLInputElement>("switch-address").value = "";
		} catch (err) {
			$("switch-error").textContent = msg(err);
		}
	};
	const sel = $<HTMLSelectElement>("profile-select");
	sel.onchange = () => {
		if (sel.value === "__add") {
			void call("panel:set", { open: true, pane: "server" }).then(() =>
				$<HTMLInputElement>("switch-address").focus()
			);
			return;
		}
		void call("profile:switch", { id: sel.value }).catch((err) => log(`switch: ${msg(err)}`));
	};
	$("nav-home").onclick = () => void call("browser:nav", { action: "home" });
	$("nav-back").onclick = () => void call("browser:nav", { action: "back" });
	$("nav-forward").onclick = () => void call("browser:nav", { action: "forward" });
	$("nav-reload").onclick = () => void call("browser:nav", { action: "reload" });
	$("nav-clear").onclick = () => {
		const st = state;
		clearing = st ? activeSiteHost(st.browser) : null;
		if (st) render();
		if (clearing) $("clear-yes").focus();
	};
	$("clear-no").onclick = () => {
		clearing = null;
		if (state) render();
		$("nav-clear").focus();
	};
	$("clear-yes").onclick = () => {
		const host = clearing;
		clearing = null;
		if (state) render();
		if (host) void call("browser:clear-site", { host }).catch((err) => log(`clear: ${msg(err)}`));
	};
	$("panel-note-dismiss").onclick = () => void call("panel:note-dismiss");
	$("page-reload").onclick = () => void call("browser:nav", { action: "reload" });
	$("browser-form").onsubmit = (e) => {
		e.preventDefault();
		const input = $<HTMLInputElement>("browser-address");
		if (input.value.trim()) void call("browser:open", { url: input.value });
		input.value = "";
	};
	$("g-folder-add").onclick = () =>
		void run("folders", call("files:add")).then(() => scheduleInfo(true));
	$("g-add-agents-go").onclick = () => pair(true);
	$("g-add-agents-cancel").onclick = () => {
		addingAgents = false;
		renderGalopin();
	};
	$("g-other-stop").onclick = () =>
		void run(
			"stop-other",
			call("galopin:stop-other", { pid: Number($("g-other-stop").dataset.pid) })
		).then(() => scheduleInfo());
	const agent = $<HTMLInputElement>("p-agent");
	agent.onchange = () => show($("p-agent-opts"), agent.checked);
	$("g-showlog").onclick = () => {
		logShown = !logShown;
		$("g-showlog").textContent = logShown ? "Hide log" : "Show log";
		$("g-showlog").setAttribute("aria-expanded", String(logShown));
		show($("g-out"), logShown);
		show($("g-copylog"), logShown);
		if (logShown) renderLog();
	};
	$("g-copylog").onclick = () =>
		void call("app:copy", {
			text: dedupeLog(logLines)
				.map((l) => (l.count > 1 ? `${l.text}  (x${l.count})` : l.text))
				.join("\n"),
		});
	window.addEventListener("resize", reportLayout);
	$("side-close").onclick = () => void call("panel:set", { open: false });
	// The divider between the chat and the side area: drag to resize, double-click for the default
	// width, arrow keys when it is focused. The HTML panel follows the pointer at once; main moves the
	// native views to the same width right after.
	const handle = $("side-handle");
	let dragging = false;
	let startX = 0;
	let startWidth = 0;
	const setWidth = (w: number) => {
		document.documentElement.style.setProperty("--side-w", `${Math.round(w)}px`);
		void call("panel:set", { width: w });
	};
	handle.onpointerdown = (e) => {
		dragging = true;
		startX = e.clientX;
		startWidth = state?.panel.width ?? 440;
		// Captured: the moves keep coming here even over the native views beside it.
		handle.setPointerCapture(e.pointerId);
		handle.classList.add("dragging");
		e.preventDefault();
	};
	handle.onpointermove = (e) => {
		if (dragging) setWidth(startWidth + (startX - e.clientX));
	};
	handle.ondblclick = () => void call("panel:set", { width: 0 });
	handle.onkeydown = (e) => {
		const w = state?.panel.width ?? 440;
		const step = e.shiftKey ? 80 : 20;
		if (e.key === "ArrowLeft") (e.preventDefault(), setWidth(w + step));
		else if (e.key === "ArrowRight") (e.preventDefault(), setWidth(w - step));
		else if (e.key === "Home") (e.preventDefault(), void call("panel:set", { width: 0 }));
	};
	handle.onpointerup = handle.onpointercancel = (e) => {
		dragging = false;
		handle.releasePointerCapture(e.pointerId);
		handle.classList.remove("dragging");
	};
	// Hidden: nothing animates, and nothing is asked for. Shown again: look once.
	document.addEventListener("visibilitychange", () => {
		document.body.classList.toggle("hidden", document.hidden);
		if (!document.hidden)
			void call("app:state").then((s) => {
				state = s as AppState;
				render();
			});
	});
	new ResizeObserver(reportLayout).observe($("browser-rect"));
	window.cerea.on("state", (s) => {
		state = s as AppState;
		render();
	});
	window.cerea.on("output", (l) => log(String(l)));
}

wire();
void call("app:state").then((s) => {
	state = s as AppState;
	render();
});

/** Fades the edge of the tab strip that hides tabs, so a cut tab reads as "more this way". */
function markTabOverflow(tabs: HTMLElement): void {
	const left = tabs.scrollLeft > 1;
	const right = tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1;
	tabs.classList.toggle("more-left", left);
	tabs.classList.toggle("more-right", right);
	if (!tabs.dataset.overflowWatch) {
		tabs.dataset.overflowWatch = "1";
		tabs.addEventListener("scroll", () => markTabOverflow(tabs), { passive: true });
	}
}
