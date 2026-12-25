/**
 * The whole surface between the local UI renderer and the main process. The preload exposes
 * exactly these channels; the main process validates every argument again (`validate*`), because a
 * compromised renderer is the case this exists for.
 */

export const TOOLS = ["opencode", "goose", "vibe", "claude"] as const;
export type Tool = (typeof TOOLS)[number];
/** The engines galopin keeps its own pinned copy of, beside its binary (`galopin engine install`). */
export type OwnEngine = "goose" | "vibe";
export const ENGINES = ["opencode", "goose", "vibe"] as const;
export type Engine = (typeof ENGINES)[number];
export const PANES = ["browser", "galopin", "server"] as const;
export type Pane = (typeof PANES)[number];

/** One-way calls the renderer may make, by channel; the value is the validated argument. */
export interface Calls {
	"server:probe": { address: string };
	"profile:add": { address: string; name?: string };
	"profile:switch": { id: string };
	"profile:rename": { id: string; name: string };
	"profile:remove": { id: string };
	"server:get": undefined;
	"galopin:status": undefined;
	"galopin:pair": PairOptions;
	"galopin:start": undefined;
	"galopin:stop": undefined;
	"galopin:launch": { tool: Tool; dir?: string };
	"galopin:setup": { tool: Tool; remove: boolean; makeDefault: boolean };
	/** The user's own request to use this app's browser where another one is set up (asks first). */
	"galopin:use-app-browser": undefined;
	/** Re-enrol this profile's computer with coding agents on (`agent` must be true). */
	"galopin:add-agents": PairOptions;
	/** Install the paired engine (goose or Vibe) again, when it is missing. */
	"galopin:install-engine": undefined;
	"files:list": undefined;
	/** The folder is chosen in a picker the main process opens: the renderer never names one to add. */
	"files:add": undefined;
	"files:remove": { path: string };
	"files:set": { path: string; write: boolean };
	"galopin:stop-other": { pid: number };
	"galopin:edit-connectors": undefined;
	"galopin:logs": undefined;
	"browser:layout": {
		x: number;
		y: number;
		width: number;
		height: number;
		visible: boolean;
	};
	"panel:set": { open?: boolean; pane?: Pane; width?: number };
	"panel:note-dismiss": undefined;
	"browser:open": { url: string };
	"browser:tab": { action: "activate" | "close"; id: string };
	"browser:nav": { action: "back" | "forward" | "reload" | "home" };
	"browser:control": { mode: "agent" | "user" };
	/** The user's "Clear data for this site"; `host` is what the confirmation named (checked against the active tab). */
	"browser:clear-site": { host: string };
	"app:open-cerea": undefined;
	"app:cerea-home": undefined;
	"app:state": undefined;
	"galopin:info": undefined;
	"galopin:signin": undefined;
	"app:copy": { text: string };
	"app:login": { enabled: boolean };
}
export type Channel = keyof Calls;

export interface PairOptions {
	/** Coding-agent computer (false: connectors only, the default). */
	agent: boolean;
	engine?: Engine;
	flow?: "auto" | "device" | "loopback";
	group?: string;
	defaultGroup?: boolean;
	noTerminal?: boolean;
	noFiles?: boolean;
	allowFileWrite?: boolean;
	allowProjectConfig?: boolean;
	workspaceRoots?: string[];
	safeDirs?: string[];
}

export interface FolderEntry {
	path: string;
	/** The folder allows changes (the chat may write, edit, create and move in it). */
	write: boolean;
	/** The folder is not there (an unplugged drive, a renamed folder). */
	missing: boolean;
	/** A workspace of a coding agent is listed read-only and cannot be removed here. */
	kind: "folder" | "workspace";
}

export type FilesResult =
	| { state: "ok"; folders: FolderEntry[] }
	| { state: "unsupported" }
	| { state: "error"; message: string };

export class IpcError extends Error {}

/** A profile id as the main process generates them: 12 lower-case hex characters, nothing else. */
function profileId(v: unknown): string {
	if (typeof v !== "string" || !/^[a-f0-9]{12}$/.test(v)) throw new IpcError("bad profile id");
	return v;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(v: Record<string, unknown>, keys: string[]): void {
	for (const k of Object.keys(v)) if (!keys.includes(k)) throw new IpcError(`unknown field ${k}`);
}
function str(v: unknown, what: string, max = 2000): string {
	if (typeof v !== "string" || v.length > max || v.includes("\0"))
		throw new IpcError(`bad ${what}`);
	return v;
}
function bool(v: unknown, what: string): boolean {
	if (typeof v !== "boolean") throw new IpcError(`bad ${what}`);
	return v;
}
function oneOf<T extends string>(v: unknown, set: readonly T[], what: string): T {
	if (typeof v !== "string" || !(set as readonly string[]).includes(v))
		throw new IpcError(`bad ${what}`);
	return v as T;
}
/** A value that galopin gets as a flag argument: never starts with a dash, no control characters. */
function arg(v: unknown, what: string, max = 500): string {
	const s = str(v, what, max);
	// eslint-disable-next-line no-control-regex
	if (s.startsWith("-") || /[\u0000-\u001f]/.test(s) || s.length === 0)
		throw new IpcError(`bad ${what}`);
	return s;
}
/** A folder the user shares with the chat: an absolute path galopin gets as an argument. */
function folderPath(v: unknown, what: string): string {
	const s = arg(v, what, 4096);
	if (!s.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(s))
		throw new IpcError(`${what} must be an absolute path`);
	return s;
}
function pathList(v: unknown, what: string): string[] {
	if (!Array.isArray(v) || v.length > 20) throw new IpcError(`bad ${what}`);
	return v.map((p) => {
		const s = arg(p, what, 1000);
		if (!s.startsWith("/") && !/^~\//.test(s))
			throw new IpcError(`${what} must be an absolute path`);
		return s;
	});
}

export function validate<C extends Channel>(channel: C, raw: unknown): Calls[C] {
	const none = (): Calls[C] => {
		if (raw !== undefined && raw !== null) throw new IpcError("no argument expected");
		return undefined as Calls[C];
	};
	const obj = (keys: string[]): Record<string, unknown> => {
		if (!isObj(raw)) throw new IpcError("an object is expected");
		onlyKeys(raw, keys);
		return raw;
	};
	const out = (v: unknown) => v as Calls[C];
	switch (channel) {
		case "server:get":
		case "galopin:status":
		case "galopin:start":
		case "galopin:stop":
		case "galopin:use-app-browser":
		case "galopin:install-engine":
		case "files:list":
		case "files:add":
		case "galopin:edit-connectors":
		case "galopin:logs":
		case "app:open-cerea":
		case "app:cerea-home":
		case "galopin:info":
		case "galopin:signin":
		case "app:state":
		case "panel:note-dismiss":
			return none();
		case "app:login": {
			const o = obj(["enabled"]);
			return out({ enabled: bool(o.enabled, "enabled") });
		}
		case "server:probe": {
			const o = obj(["address"]);
			return out({ address: str(o.address, "address", 300) });
		}
		case "profile:add": {
			const o = obj(["address", "name"]);
			return out({
				address: str(o.address, "address", 300),
				...(o.name === undefined ? {} : { name: str(o.name, "name", 80) }),
			});
		}
		case "profile:switch":
		case "profile:remove": {
			const o = obj(["id"]);
			return out({ id: profileId(o.id) });
		}
		case "profile:rename": {
			const o = obj(["id", "name"]);
			return out({ id: profileId(o.id), name: str(o.name, "name", 80) });
		}
		case "galopin:launch": {
			const o = obj(["tool", "dir"]);
			return out({
				tool: oneOf(o.tool, TOOLS, "tool"),
				...(o.dir === undefined ? {} : { dir: pathList([o.dir], "dir")[0] }),
			});
		}
		case "galopin:setup": {
			const o = obj(["tool", "remove", "makeDefault"]);
			return out({
				tool: oneOf(o.tool, TOOLS, "tool"),
				remove: bool(o.remove, "remove"),
				makeDefault: bool(o.makeDefault, "makeDefault"),
			});
		}
		case "galopin:stop-other": {
			const o = obj(["pid"]);
			if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid < 2)
				throw new IpcError("bad pid");
			return out({ pid: o.pid });
		}
		case "files:remove": {
			const o = obj(["path"]);
			return out({ path: folderPath(o.path, "path") });
		}
		case "files:set": {
			const o = obj(["path", "write"]);
			return out({ path: folderPath(o.path, "path"), write: bool(o.write, "write") });
		}
		case "galopin:add-agents":
		case "galopin:pair": {
			const o = obj([
				"agent",
				"engine",
				"flow",
				"group",
				"defaultGroup",
				"noTerminal",
				"noFiles",
				"allowFileWrite",
				"allowProjectConfig",
				"workspaceRoots",
				"safeDirs",
			]);
			const p: PairOptions = { agent: bool(o.agent, "agent") };
			if (o.engine !== undefined) p.engine = oneOf(o.engine, ENGINES, "engine");
			if (o.flow !== undefined)
				p.flow = oneOf(o.flow, ["auto", "device", "loopback"] as const, "flow");
			if (o.group !== undefined) p.group = arg(o.group, "group", 200);
			for (const k of [
				"defaultGroup",
				"noTerminal",
				"noFiles",
				"allowFileWrite",
				"allowProjectConfig",
			] as const) {
				if (o[k] !== undefined) p[k] = bool(o[k], k);
			}
			if (o.workspaceRoots !== undefined)
				p.workspaceRoots = pathList(o.workspaceRoots, "workspaceRoots");
			if (o.safeDirs !== undefined) p.safeDirs = pathList(o.safeDirs, "safeDirs");
			if (channel === "galopin:add-agents" && !p.agent)
				throw new IpcError("adding coding agents needs agent: true");
			if (!p.agent) {
				// Connectors-only computers take none of the agent options.
				for (const k of Object.keys(p))
					if (k !== "agent" && k !== "flow")
						throw new IpcError(`${k} needs a coding-agent computer`);
			}
			return out(p);
		}
		case "browser:layout": {
			const o = obj(["x", "y", "width", "height", "visible"]);
			const n = (v: unknown, w: string) => {
				if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 20000)
					throw new IpcError(`bad ${w}`);
				return Math.round(v);
			};
			return out({
				x: n(o.x, "x"),
				y: n(o.y, "y"),
				width: n(o.width, "width"),
				height: n(o.height, "height"),
				visible: bool(o.visible, "visible"),
			});
		}
		case "app:copy": {
			const o = obj(["text"]);
			return out({ text: str(o.text, "text", 200_000) });
		}
		case "panel:set": {
			const o = obj(["open", "pane", "width"]);
			let width: number | undefined;
			if (o.width !== undefined) {
				if (
					typeof o.width !== "number" ||
					!Number.isFinite(o.width) ||
					o.width < 0 ||
					o.width > 20000
				) {
					throw new IpcError("bad width");
				}
				width = Math.round(o.width);
			}
			return out({
				...(o.open === undefined ? {} : { open: bool(o.open, "open") }),
				...(o.pane === undefined ? {} : { pane: oneOf(o.pane, PANES, "pane") }),
				...(width === undefined ? {} : { width }),
			});
		}
		case "browser:open": {
			const o = obj(["url"]);
			return out({ url: str(o.url, "url", 2000) });
		}
		case "browser:tab": {
			const o = obj(["action", "id"]);
			return out({
				action: oneOf(o.action, ["activate", "close"] as const, "action"),
				id: str(o.id, "id", 64),
			});
		}
		case "browser:nav": {
			const o = obj(["action"]);
			return out({
				action: oneOf(o.action, ["back", "forward", "reload", "home"] as const, "action"),
			});
		}
		case "browser:control": {
			const o = obj(["mode"]);
			return out({ mode: oneOf(o.mode, ["agent", "user"] as const, "mode") });
		}
		case "browser:clear-site": {
			const o = obj(["host"]);
			return out({ host: str(o.host, "host", 300) });
		}
		default:
			throw new IpcError("unknown channel");
	}
}

export const CHANNELS: Channel[] = [
	"server:probe",
	"profile:add",
	"profile:switch",
	"profile:rename",
	"profile:remove",
	"server:get",
	"galopin:status",
	"galopin:pair",
	"galopin:start",
	"galopin:stop",
	"galopin:launch",
	"galopin:setup",
	"galopin:use-app-browser",
	"galopin:add-agents",
	"galopin:install-engine",
	"files:list",
	"files:add",
	"files:remove",
	"files:set",
	"galopin:stop-other",
	"galopin:edit-connectors",
	"galopin:logs",
	"browser:layout",
	"panel:set",
	"panel:note-dismiss",
	"galopin:info",
	"galopin:signin",
	"app:copy",
	"browser:open",
	"browser:tab",
	"browser:nav",
	"browser:control",
	"browser:clear-site",
	"app:open-cerea",
	"app:cerea-home",
	"app:state",
	"app:login",
];

/** Events main pushes to the renderer. */
export const EVENTS = ["state", "output", "agent-active"] as const;
export type EventName = (typeof EVENTS)[number];

export interface BrowserState {
	tabs: {
		id: string;
		title: string;
		url: string;
		active: boolean;
		/** The page's renderer died or hung: the panel says "This page stopped working" with Reload. */
		fault?: "crashed" | "unresponsive";
	}[];
	mode: "agent" | "user";
	/** The runtime sent a command in the last few seconds. */
	agentBusy: boolean;
	connected: boolean;
}
export interface ServerInfo {
	/** The identity provider's origin, from the server's own sign-in settings: the one other origin the window may reach. */
	idp: string;
	issuer?: string;
	clientId?: string;
	origin: string;
	address: string;
	name: string;
	icon?: string;
	/** The server's session cookie name (public), for the window browser's key; see `main/server.ts`. */
	sessionCookie?: string;
}
export interface GalopinInfo {
	version: string;
	pairing: "none" | "ok" | "other";
	otherAddress: string;
	/** galopin said the sign-in expired or was revoked. */
	signIn: "ok" | "expired" | "revoked";
	/** This profile owns galopin's default directory: the shims `setup` writes follow its pairing. */
	ownsDefault: boolean;
	defaultOwner: string;
	running: boolean;
	profileName: string;
	serverName: string;
	tools: { tool: Tool; label: string; installed: boolean; byDefault: boolean }[];
	shimDir: string;
	/** Whose browser mcp.json holds: the app's (drives this profile's panel), another profile's or install's, the user's own server under that name, or none. */
	browser: { owner: "app" | "other" | "custom" | "none" };
	connectors: number;
	/** How this computer was paired: connectors only, or with coding agents. Unknown until it is paired. */
	mode: "connectors" | "agent" | "unknown";
	/** The coding agent's engine, on an agent pairing. */
	engine: string;
	/** False only when that engine is known to be missing: galopin's own goose or Vibe is not there. */
	engineInstalled: boolean;
	/** The engine being installed or checked, "" when none is. */
	preparing: OwnEngine | "";
	/** A pairing or an engine install is under way: no other one can be asked for. */
	working: boolean;
	/** Whether the account may use coding agents (read from the server; unknown when it cannot be). */
	codeAgents: "allowed" | "not-allowed" | "unknown";
	/** An agent computer: waiting for confirmation under Computers, confirmed there, or not known. */
	confirmation: "pending" | "confirmed" | "unknown";
	/** The name this computer registers under. */
	computerName: string;
	/** Other galopin copies of this user (started in a terminal or a service), not the app's own. */
	otherGalopins: { pid: number; command: string; fromConnector: boolean }[];

	/** Why the app has no tray icon, for the galopin tab: undefined when it has one. */
	trayNote?: string;
}

export interface ProfileSummary {
	id: string;
	name: string;
	address: string;
	icon?: string;
	active: boolean;
}
export interface AppState {
	server: ServerInfo | null;
	profiles: ProfileSummary[];
	galopin: { available: boolean; paired: boolean; pairedAddress: string; running: boolean };
	browser: BrowserState;
	platform: string;
	startAtLogin: boolean;
	/** The tool panel at the right: closed at every start; the browser opens it when a task begins. */
	panel: {
		open: boolean;
		pane: Pane;
		width: number;
		working: boolean;
		/** Show the one-time note about sites that block anonymous browsers (until it is dismissed on this profile). */
		note: boolean;
	};
	version: string;
	packaged: boolean;
	/** The Cerea view is on another page of the server, outside the chat (the console): "Back to chat" shows. */
	cereaAway: boolean;
	/** The window is full screen (macOS then hides the traffic lights the header leaves room for). */
	fullScreen: boolean;
	/** The window is shown and not minimised (the main process's own view): animations run only then. */
	windowShowing: boolean;
}
