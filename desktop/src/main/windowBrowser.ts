/**
 * The window browser (ADR 0122): the app runs the browser runtime itself, so the chat in this
 * window can drive the app's own embedded panel with no galopin and no paired computer.
 *
 * One `WindowBrowser` per profile, made when that profile's Cerea view loads and disposed when it
 * goes (a switch, a removal, quitting). It runs `cerea-browser` (the same runtime galopin runs)
 * as a child process of the app's own Node, connected to this profile's CDP bridge through the
 * endpoint file the bridge already writes (`--connect-file`), and speaks MCP to it over stdio.
 *
 * The page talks to it through the narrow preload API (`preload/cerea.ts`), one JSON string at a
 * time. Everything from the page is untrusted, whatever the page is: a message is parsed here, only
 * `tools/call` for the runtime's own tool names and the window announcement are relayed, sizes and rates are
 * capped, and the sender is checked in `fromCereaPage` on every message. This module has no
 * Electron imports: `main.ts` wires it, and the unit tests drive it with a fake child.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ensurePrivateDir, writeEndpointFile } from "./bridgeServer.ts";
import { BUSY_MESSAGE } from "./cdpBridge.ts";
import { bundledNode } from "./nodeRuntime.ts";
import { RateLimit } from "./rateLimit.ts";
import { redactSecretSegments } from "../shared/redactSecretSegments.ts";

/** The runtime's own tools (browser-runtime `RUNTIME_TOOLS`, kept equal by a test). The only methods relayed. */
export const RUNTIME_TOOLS = [
	"snapshot",
	"diff",
	"act",
	"extract",
	"query",
	"screenshot",
	"download",
	"file_read",
	"file_write",
	"tabs",
	"resume",
	"open",
	"control",
	"end_task",
] as const;

/** A request from the page: a call's arguments, never a file or a screenshot. */
export const MAX_REQUEST_CHARS = 256 * 1024;
/**
 * A `file_write` call carries one chunk of a file for an upload (ADR 0133): base64 of at most
 * `FILE_CHUNK_BYTES` (3 MiB) plus the call's own text. It is the only call that may be that large,
 * and a file moves in many of them, never in one call. (`FILE_CHUNK_BYTES` of the runtime's
 * contract, kept equal by a test.)
 */
export const FILE_CHUNK_BYTES = 3 * 1024 * 1024;
export const MAX_CHUNK_REQUEST_CHARS = Math.ceil((FILE_CHUNK_BYTES * 4) / 3) + 64 * 1024;
/** An answer to the page: bounded by what the server's socket takes (24 MiB); a little under. */
export const MAX_RESPONSE_CHARS = 20 * 1024 * 1024;
const MAX_IN_FLIGHT = 8;
/** A task makes a call every second or two at the most. */
const STDERR_LINE_CHARS = 500;
const STDERR_LINES_PER_WINDOW = 50;
const STDERR_WINDOW_MS = 10_000;
const CALLS_PER_WINDOW = 40;
/** File chunks have a count of their own: a 100 MB file is about 34 of them, one after the other. */
const CHUNKS_PER_WINDOW = 120;
const RATE_WINDOW_MS = 10_000;
/** The least time between two panel notices: a page that changes fast does not flood the server. */
const PANEL_INTERVAL_MS = 1000;
const CALL_TIMEOUT_MS = 200_000;
const WINDOW_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type PageMessage =
	| { kind: "call"; id: string; name: string; args: Record<string, unknown> }
	| { kind: "window"; windowId: string };
export type PageParse = PageMessage | { kind: "bad"; id?: string; why: string };

/** What a page may ask for. Anything else is "bad" and never reaches the runtime. */
export function parsePageMessage(raw: unknown): PageParse {
	if (typeof raw !== "string") return { kind: "bad", why: "not text" };
	if (raw.length > MAX_CHUNK_REQUEST_CHARS) return { kind: "bad", why: "too large" };
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return { kind: "bad", why: "not JSON" };
	}
	if (typeof json !== "object" || json === null || Array.isArray(json))
		return { kind: "bad", why: "not an object" };
	const m = json as Record<string, unknown>;
	if (m.jsonrpc !== "2.0") return { kind: "bad", why: "not JSON-RPC 2.0" };
	const id = typeof m.id === "string" && ID_PATTERN.test(m.id) ? m.id : undefined;
	const params = m.params;
	if (m.method === "cerea/window") {
		// Only the window id: which cookie holds the session secret is the app's own knowledge
		// (the server's enroll.json, stored with the profile), never the page's to name.
		const { windowId } = (params ?? {}) as { windowId?: unknown };
		if (typeof windowId !== "string" || !WINDOW_ID_PATTERN.test(windowId))
			return { kind: "bad", why: "bad window" };
		return { kind: "window", windowId };
	}
	if (m.method !== "tools/call") return { kind: "bad", id, why: "method not allowed" };
	if (!id) return { kind: "bad", why: "a call needs an id" };
	if (typeof params !== "object" || params === null || Array.isArray(params))
		return { kind: "bad", id, why: "bad params" };
	const { name, arguments: args } = params as { name?: unknown; arguments?: unknown };
	if (typeof name !== "string" || !(RUNTIME_TOOLS as readonly string[]).includes(name))
		return { kind: "bad", id, why: "tool not allowed" };
	if (name !== "file_write" && raw.length > MAX_REQUEST_CHARS)
		return { kind: "bad", id, why: "too large" };
	if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args)))
		return { kind: "bad", id, why: "bad arguments" };
	return { kind: "call", id, name, args: (args as Record<string, unknown> | undefined) ?? {} };
}

function originOf(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

/**
 * The key that signs a window's approval grants, the same one the server derives
 * (`windowGrantKey` in the server's `browser/windowRegistry.ts`; a test keeps them equal): from the
 * session cookie's value, which is HttpOnly and so readable here and not by the page, and the
 * window id.
 */
export function windowGrantKey(sessionSecret: string, windowId: string): Buffer {
	return createHmac("sha256", sessionSecret).update(`cerea-window-grant-key|${windowId}`).digest();
}

/**
 * Whether an IPC message comes from the page that may drive the browser: the Cerea view of the
 * active profile, its main frame (not a subframe, not the panel, not the local UI), and the page's
 * address on that profile's server origin and under its base path. Checked on every message.
 */
export function fromCereaPage(
	e: { sender: unknown; senderFrame?: { url: string } | null },
	ctx: {
		view?: { webContents: { mainFrame: unknown } };
		origin: string;
		/** The profile's base path (`""` or `"/chat"`): the page must be under it. */
		basePath?: string;
		profileActive: boolean;
	}
): boolean {
	if (!ctx.view || !ctx.origin || !ctx.profileActive) return false;
	const wc = ctx.view.webContents;
	return (
		e.sender === wc &&
		!!e.senderFrame &&
		e.senderFrame === wc.mainFrame &&
		originOf(e.senderFrame.url) === ctx.origin &&
		underBasePath(e.senderFrame.url, ctx.basePath ?? "")
	);
}

/** Whether the URL's path is the base path or below it (`/chat`, `/chat/c/1`; not `/chatty`). */
export function underBasePath(url: string, basePath: string): boolean {
	if (!basePath) return true;
	try {
		const path = new URL(url).pathname;
		return path === basePath || path.startsWith(`${basePath}/`);
	} catch {
		return false;
	}
}

/** The only variables the runtime child gets: no NODE_OPTIONS, no proxy or loader variables. */
export function runtimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		if (
			["PATH", "HOME", "USER", "LANG", "LANGUAGE", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT"].includes(
				k
			) ||
			k.startsWith("LC_")
		)
			out[k] = v;
	}
	return out;
}

/** The answer, or a rejection when it takes longer than `ms`: no wait in the app is unbounded. */
function bounded<T>(work: T | Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
		Promise.resolve(work).then(
			(v) => (clearTimeout(timer), resolve(v)),
			(e) => (clearTimeout(timer), reject(e))
		);
	});
}

/** Where the runtime and the Node that runs it are, or undefined when this build has none. */
export interface RuntimeLocation {
	node: string;
	script: string;
}

export function findRuntime(opts: {
	resources?: string;
	devRoot: string;
	packaged?: boolean;
	env?: NodeJS.ProcessEnv;
	exists?: (p: string) => boolean;
}): RuntimeLocation | undefined {
	const env = opts.env ?? process.env;
	const exists = opts.exists ?? existsSync;
	const bundled = bundledNode(opts.resources);
	if (opts.packaged) {
		const script = opts.resources && join(opts.resources, "browser-runtime", "cerea-browser.mjs");
		return bundled && script && exists(script)
			? { node: join(bundled.dir, "bin", "node"), script }
			: undefined;
	}
	const staged = join(opts.devRoot, "resources", "browser-runtime", "cerea-browser.mjs");
	const source = join(opts.devRoot, "..", "browser-runtime", "src", "main.ts");
	const script = exists(staged) ? staged : exists(source) ? source : undefined;
	if (!script) return undefined;
	// A development run has no shipped Node: the one on PATH (the runtime needs Node 22.18 or later).
	const node =
		bundled?.dir && exists(join(bundled.dir, "bin", "node"))
			? join(bundled.dir, "bin", "node")
			: (env.CEREA_DESKTOP_NODE ?? findOnPath("node", env, exists));
	return node ? { node, script } : undefined;
}

function findOnPath(
	bin: string,
	env: NodeJS.ProcessEnv,
	exists: (p: string) => boolean
): string | undefined {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (dir && exists(join(dir, bin))) return join(dir, bin);
	}
	return undefined;
}

export type SpawnFn = (command: string, args: string[]) => ChildProcess;

export const defaultSpawn: SpawnFn = (command, args) =>
	spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: runtimeEnv() });

interface Waiting {
	resolve(v: unknown): void;
	reject(e: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

/** MCP over a child's stdio: one JSON message per line, both ways. */
class McpStdio {
	private nextId = 1;
	private buffer = "";
	private waiting = new Map<number, Waiting>();
	closed = false;
	private endAll: (why: string) => void = () => {};

	constructor(
		readonly child: ChildProcess,
		private readonly onStderr: (line: string) => void
	) {
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.onData(chunk));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			for (const l of chunk.split(/\r?\n/)) if (l) this.logLine(l);
		});
		const end = (why: string) => {
			if (this.closed) return;
			this.closed = true;
			for (const w of this.waiting.values()) {
				clearTimeout(w.timer);
				w.reject(new Error(why));
			}
			this.waiting.clear();
		};
		this.endAll = end;
		child.on("exit", (code) => end(`The browser runtime stopped (exit ${code}).`));
		child.on("error", (err) => end(`The browser runtime could not start: ${err.message}`));
		child.stdin?.on("error", () => end("The browser runtime closed its input."));
	}

	private stderrWindowStart = 0;
	private stderrLines = 0;
	private stderrDropped = 0;

	/** The runtime's stderr goes to the app's log: each line cut short, and a flood of lines thinned out. */
	private logLine(line: string): void {
		const now = Date.now();
		if (now - this.stderrWindowStart >= STDERR_WINDOW_MS) {
			if (this.stderrDropped > 0)
				this.onStderr(`(${this.stderrDropped} more lines from the runtime were not logged)`);
			this.stderrWindowStart = now;
			this.stderrLines = 0;
			this.stderrDropped = 0;
		}
		if (this.stderrLines >= STDERR_LINES_PER_WINDOW) {
			this.stderrDropped += 1;
			return;
		}
		this.stderrLines += 1;
		this.onStderr(line.length > STDERR_LINE_CHARS ? `${line.slice(0, STDERR_LINE_CHARS)}…` : line);
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		// A runtime that never ends a line must not grow the buffer without bound.
		// Overflow ends the runtime, and every waiting call fails now, not at its timeout.
		if (this.buffer.length > MAX_RESPONSE_CHARS + 1024 * 1024) {
			this.buffer = "";
			this.endAll("The browser runtime sent more than the app accepts and was stopped.");
			this.child.kill("SIGKILL");
			return;
		}
		for (;;) {
			const at = this.buffer.indexOf("\n");
			if (at < 0) return;
			const line = this.buffer.slice(0, at);
			this.buffer = this.buffer.slice(at + 1);
			if (!line.trim()) continue;
			let msg: { id?: unknown; result?: unknown; error?: { message?: unknown } };
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (typeof msg.id !== "number") continue;
			const w = this.waiting.get(msg.id);
			if (!w) continue;
			this.waiting.delete(msg.id);
			clearTimeout(w.timer);
			if (msg.error)
				w.reject(new Error(String(msg.error.message ?? "The runtime reported an error.")));
			else w.resolve(msg.result);
		}
	}

	private write(message: unknown): void {
		this.child.stdin?.write(`${JSON.stringify(message)}\n`);
	}

	request(method: string, params: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
		return new Promise((resolve, reject) => {
			if (this.closed) return reject(new Error("The browser runtime is not running."));
			const id = this.nextId++;
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				reject(new Error("The browser runtime did not answer in time."));
			}, timeoutMs);
			this.waiting.set(id, { resolve, reject, timer });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params?: unknown): void {
		if (!this.closed) this.write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
	}
}

/** A cookie of the jar, as Electron reports it (`hostOnly`, `domain` and `path` are what tell who set it). */
export interface SessionCookie {
	value: string;
	httpOnly: boolean;
	secure: boolean;
	hostOnly: boolean;
	domain: string;
	path: string;
}

/**
 * The checks a cookie must pass to be the server's session cookie, by name, or an empty list when
 * it passes them all. The cookie's value is never part of the answer, and never logged.
 */
export function cookieCheckFailures(c: SessionCookie, host: string, https: boolean): string[] {
	const failures: string[] = [];
	if (!c.value) failures.push("value");
	if (!c.httpOnly) failures.push("httpOnly");
	if (https && !c.secure) failures.push("secure");
	if (!c.hostOnly) failures.push("hostOnly");
	if (c.domain.replace(/^\./, "").toLowerCase() !== host.toLowerCase()) failures.push("domain");
	if (c.path !== "/") failures.push("path");
	return failures;
}

/**
 * Whether a cookie can be the server's session cookie: set by the server itself for exactly its own
 * host (no `Domain=` attribute, so a sibling host or a parent domain cannot have planted it) at the
 * root path, HttpOnly, and Secure on https. Anything else is a cookie somebody else could have set.
 */
export function isServerSessionCookie(c: SessionCookie, host: string, https: boolean): boolean {
	return cookieCheckFailures(c, host, https).length === 0;
}

export { redactSecretSegments };

/**
 * What the app tells the server its browser panel shows (`cerea/panel`), so "this page" is never a
 * guess: the active tab's title and address, but only while the panel is open, and the address
 * without query or fragment, nor any secret-looking path segment (the owner's choice: no tokens or
 * searches leave). Null otherwise.
 */
export function openPageOf(
	panelOpen: boolean,
	tabs: ReadonlyArray<{ active: boolean; url: string; title: string }>
): { title: string; url: string } | null {
	if (!panelOpen) return null;
	const t = tabs.find((x) => x.active);
	if (!t) return null;
	try {
		const u = new URL(t.url);
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		return { title: t.title.slice(0, 300), url: `${u.origin}${redactSecretSegments(u.pathname)}` };
	} catch {
		return null;
	}
}

export interface WindowBrowserDeps {
	/** Where this profile's key and spent approvals are kept (private, outside galopin's directory). */
	dir: string;
	/** This profile's CDP endpoint file (`bridgeServer.endpointFile`), when its bridge is up. */
	endpointFile: () => string | undefined;
	/** The page linked this window to the server (again): what the panel shows is told anew. */
	onLinked?: () => void;
	runtime: RuntimeLocation | undefined;
	/** The NAME of the profile's session cookie, from the server's own enroll.json (never from the page). */
	cookieName: () => string | undefined | Promise<string | undefined>;
	/** The session cookies of that name visible at the profile's address (with its base path). */
	readCookies: (name: string) => Promise<SessionCookie[]>;
	/** The profile's server is on https: its session cookie must then be Secure too. */
	https: boolean;
	/** The server's own host name (`new URL(origin).hostname`): the only domain its cookie may be on. */
	host: string;
	/**
	 * The bridge refused THIS app's own runtime a moment ago because another task has the panel
	 * (`BUSY_MESSAGE`). A refused galopin runtime is not this one's business.
	 */
	busyRefused?: () => boolean;
	/** One JSON string to the page (the preload's `onMessage`). */
	postToPage: (json: string) => void;
	/** A task is using the browser: the app shows the panel (`control.touch()`). */
	onTask: () => void;
	/** The page's task ended (its `end_task` call came back): a newcomer may use the browser at once. */
	taskEnded?: () => void;
	log: (line: string) => void;
	spawnFn?: SpawnFn;
	uid?: number;
	now?: () => number;
	/** How long the cookie name and the cookie jar may take before there is simply no key (default 10 s). */
	keyWaitMs?: number;
}

export class WindowBrowser {
	private mcp?: McpStdio;
	private child?: ChildProcess;
	private starting?: Promise<McpStdio>;
	private disposed = false;
	private inFlight = 0;
	private readonly rate: RateLimit;
	private readonly chunkRate: RateLimit;
	private readonly windowRate: RateLimit;
	private failures: number[] = [];
	/** The key being written for the page's window: calls wait for it. */
	private keyReady: Promise<void> = Promise.resolve();
	/** Which announcement is the latest: an older one still reading the cookie jar must not write. */
	private keyGeneration = 0;
	private lastTaskPush = Number.NEGATIVE_INFINITY;

	constructor(private readonly deps: WindowBrowserDeps) {
		this.rate = new RateLimit(CALLS_PER_WINDOW, RATE_WINDOW_MS, deps.now);
		this.chunkRate = new RateLimit(CHUNKS_PER_WINDOW, RATE_WINDOW_MS, deps.now);
		this.windowRate = new RateLimit(5, 60_000, deps.now);
	}

	private keyFile(): string {
		return join(this.deps.dir, "approval-key");
	}

	/** Whether the app can run a browser for the page: a runtime is shipped and the bridge is up. */
	get available(): boolean {
		return !this.disposed && !!this.deps.runtime && !!this.deps.endpointFile();
	}

	get running(): boolean {
		return !!this.mcp && !this.mcp.closed;
	}

	/** Why the app cannot run a browser for this profile, or nothing when it can. */
	get unavailableWhy(): string {
		if (this.disposed) return "the window browser was disposed";
		if (!this.deps.runtime)
			return "the browser runtime is not in the app bundle (a packaging or installation problem)";
		if (!this.deps.endpointFile())
			return "the panel's endpoint file does not exist for this profile";
		return "";
	}

	private linked = false;
	/** The latest value asked for (its repeats are not sent again), and the value last sent. */
	private lastPanel?: string;
	private sentPanel?: string;
	/** When a panel notice was last sent: the server closes a link that sends too many messages. */
	private sentPanelAt = Number.NEGATIVE_INFINITY;
	private panelTimer?: ReturnType<typeof setTimeout>;

	/**
	 * Tells the server what the panel shows now (`openPageOf`), once per change, while linked. A
	 * page that changes fast (a title rewritten every 100 ms) is sent at most once a second: the
	 * latest value goes out when the second is over, so the server always ends with it. A closed
	 * panel (null) is sent at once.
	 */
	panel(page: { title: string; url: string } | null): void {
		if (this.disposed || !this.linked) return;
		const json = JSON.stringify({ jsonrpc: "2.0", method: "cerea/panel", params: { page } });
		if (json === this.lastPanel) return;
		this.lastPanel = json;
		if (page === null) return this.sendPanel(json);
		if (this.panelTimer) return; // the trailing notice carries this value
		const wait = this.sentPanelAt + PANEL_INTERVAL_MS - (this.deps.now ?? Date.now)();
		if (wait <= 0) return this.sendPanel(json);
		this.panelTimer = setTimeout(() => {
			this.panelTimer = undefined;
			if (this.lastPanel !== this.sentPanel) this.sendPanel(this.lastPanel as string);
		}, wait);
	}

	private sendPanel(json: string): void {
		clearTimeout(this.panelTimer);
		this.panelTimer = undefined;
		this.sentPanelAt = (this.deps.now ?? Date.now)();
		this.sentPanel = json;
		this.deps.postToPage(json);
	}

	/** Starts the runtime (with no approval key: nothing commit-class runs until the server sends one). */
	start(): void {
		if (!this.available) {
			this.deps.log(`[window browser] not available: ${this.unavailableWhy}`);
			return;
		}
		try {
			ensurePrivateDir(this.deps.dir, this.deps.uid ?? process.getuid?.() ?? 0);
			rmSync(this.keyFile(), { force: true });
		} catch (err) {
			this.deps.log(`[window browser] ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		void this.ensure().catch((err) =>
			this.deps.log(`[window browser] ${err instanceof Error ? err.message : String(err)}`)
		);
	}

	private ensure(): Promise<McpStdio> {
		if (this.disposed) return Promise.reject(new Error("The browser is closed."));
		if (this.mcp && !this.mcp.closed) return Promise.resolve(this.mcp);
		if (this.starting) return this.starting;
		const t = (this.deps.now ?? Date.now)();
		this.failures = this.failures.filter((x) => t - x < 30_000);
		if (this.failures.length >= 3)
			return Promise.reject(new Error("The browser runtime keeps stopping; it is not restarted."));
		const endpoint = this.deps.endpointFile();
		const rt = this.deps.runtime;
		if (!rt || !endpoint) return Promise.reject(new Error("The app's browser is not ready."));
		this.starting = (async () => {
			mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
			const child = (this.deps.spawnFn ?? defaultSpawn)(rt.node, [
				rt.script,
				"--connect-file",
				endpoint,
				"--key-file",
				this.keyFile(),
				"--state-dir",
				join(this.deps.dir, "state"),
			]);
			this.child = child;
			const mcp = new McpStdio(child, (l) => this.deps.log(`[window browser] ${l}`));
			child.on("exit", () => {
				if (this.mcp === mcp) this.mcp = undefined;
				if (this.child === child) this.child = undefined;
				if (!this.disposed) this.failures.push((this.deps.now ?? Date.now)());
			});
			try {
				await mcp.request(
					"initialize",
					{
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "cerea-desktop", version: "1" },
					},
					30_000
				);
				mcp.notify("notifications/initialized");
			} catch (err) {
				child.kill("SIGKILL");
				throw err;
			}
			if (this.disposed) {
				child.kill("SIGKILL");
				throw new Error("The browser is closed.");
			}
			this.mcp = mcp;
			return mcp;
		})().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	/** One message from the page (already known to come from the right page: `fromCereaPage`). */
	handleFromPage(raw: unknown): void {
		if (this.disposed) return;
		const msg = parsePageMessage(raw);
		if (msg.kind === "bad") {
			if (msg.id) this.reply(msg.id, undefined, `Refused: ${msg.why}.`);
			return;
		}
		if (msg.kind === "window") {
			if (!this.windowRate.take()) return;
			this.keyReady = this.storeKey(msg.windowId, ++this.keyGeneration);
			this.linked = true;
			// A new link starts afresh: what the panel shows is told again, at once.
			clearTimeout(this.panelTimer);
			this.panelTimer = undefined;
			this.lastPanel = undefined;
			this.sentPanel = undefined;
			this.sentPanelAt = Number.NEGATIVE_INFINITY;
			this.deps.onLinked?.();
			return;
		}
		const chunk = msg.name === "file_read" || msg.name === "file_write";
		if (!(chunk ? this.chunkRate : this.rate).take()) {
			return this.reply(msg.id, undefined, "Too many requests; slow down.");
		}
		if (this.inFlight >= MAX_IN_FLIGHT)
			return this.reply(msg.id, undefined, "Too many requests at once.");
		this.inFlight += 1;
		this.pushTask();
		// `end_task` ends the task, whether the runtime answered or not: the browser is free after it.
		const ended = msg.name === "end_task";
		void this.keyReady
			.then(() => this.ensure())
			.then((mcp) => mcp.request("tools/call", { name: msg.name, arguments: msg.args }))
			.then(
				(result) => {
					if (ended) this.deps.taskEnded?.();
					this.replyResult(msg.id, result);
				},
				(err: unknown) => {
					if (ended) this.deps.taskEnded?.();
					this.reply(msg.id, undefined, err instanceof Error ? err.message : String(err));
				}
			)
			.finally(() => {
				this.inFlight -= 1;
			});
	}

	/**
	 * Derives this window's grant key from the session cookie and writes it where the runtime reads
	 * it. The cookie is the one the SERVER named (stored with the profile); it counts only if every
	 * cookie of that name visible at the profile's address is HttpOnly (and Secure on https), and
	 * there is exactly one: a cookie script on the page could have set is none of these. Otherwise
	 * no key is written, an old one is removed, and the runtime accepts no approval.
	 */
	private async storeKey(windowId: string, generation: number): Promise<void> {
		// Only the latest announcement may write, and nothing after dispose: checked right before the write.
		const stale = () => this.disposed || generation !== this.keyGeneration;
		try {
			rmSync(this.keyFile(), { force: true });
			const wait = this.deps.keyWaitMs ?? 10_000;
			const name = await bounded(this.deps.cookieName(), wait, "the cookie name");
			if (!name) {
				this.deps.log("[window browser] no key: no cookie name from the server's enroll.json");
				return;
			}
			if (stale()) return;
			const found = await bounded(this.deps.readCookies(name), wait, "the cookie jar");
			if (stale()) return;
			if (found.length === 0) {
				this.deps.log(`[window browser] no key: no cookie named ${name} found`);
				return;
			}
			if (found.length > 1) {
				this.deps.log(
					`[window browser] no key: more than one cookie named ${name} found (${found.length})`
				);
				return;
			}
			const failures = cookieCheckFailures(found[0], this.deps.host, this.deps.https);
			if (failures.length > 0) {
				// Never the cookie's value: the failures are names of checks, not of a secret.
				this.deps.log(
					`[window browser] no key: cookie ${name} does not pass the server-cookie check: ${failures.join(", ")}`
				);
				return;
			}
			if (stale()) return;
			ensurePrivateDir(this.deps.dir, this.deps.uid ?? process.getuid?.() ?? 0);
			writeEndpointFile(
				this.keyFile(),
				`${windowGrantKey(found[0].value, windowId).toString("base64url")}\n`
			);
		} catch (err) {
			// Something went wrong before the key was written: that is a no-key case too.
			this.deps.log(`[window browser] no key: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** At most one `onTask` in two seconds: the panel opens when work starts, not on every call. */
	private pushTask(): void {
		const t = (this.deps.now ?? Date.now)();
		if (t - this.lastTaskPush < 2000) return;
		this.lastTaskPush = t;
		this.deps.onTask();
	}

	private replyResult(id: string, result: unknown): void {
		const r = (typeof result === "object" && result !== null ? result : {}) as {
			content?: unknown;
			structuredContent?: unknown;
			isError?: unknown;
		};
		// Our runtime could not get the panel because another task has it: the runtime's own message
		// ("not reachable, open the app") would mislead, so the chat is told what is true.
		if (r.isError === true && this.deps.busyRefused?.())
			return this.reply(id, undefined, BUSY_MESSAGE, "busy");
		// Only these fields cross, whatever else the runtime put in the message.
		const body = {
			jsonrpc: "2.0",
			id,
			result: {
				content: Array.isArray(r.content) ? r.content : [],
				...(r.structuredContent && typeof r.structuredContent === "object"
					? { structuredContent: r.structuredContent }
					: {}),
				...(r.isError === true ? { isError: true } : {}),
			},
		};
		const text = JSON.stringify(body);
		if (text.length > MAX_RESPONSE_CHARS) {
			return this.reply(
				id,
				undefined,
				"The result was too large to send to the chat.",
				"too_large"
			);
		}
		this.deps.postToPage(text);
	}

	private reply(id: string, _result: undefined, message: string, code?: string): void {
		this.deps.postToPage(
			JSON.stringify({
				jsonrpc: "2.0",
				id,
				// `data.code` is the machine-readable half (ADR 0116 contract); an older client ignores
				// it, and the message stays the sentence a person reads.
				error: { code: -32000, message, ...(code ? { data: { code } } : {}) },
			})
		);
	}

	/** Stops the runtime and forgets the key: the page is gone or another profile is active. */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.panelTimer);
		this.panelTimer = undefined;
		// A key being written finishes (or sees `disposed` and does not), and only then is the file removed.
		await this.keyReady.catch(() => undefined);
		try {
			rmSync(this.keyFile(), { force: true });
		} catch {
			// the directory may be gone with its profile
		}
		this.mcp = undefined;
		const child = this.child;
		this.child = undefined;
		await new Promise<void>((resolve) => {
			if (!child || child.exitCode !== null) return resolve();
			const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
			child.once("exit", () => {
				clearTimeout(kill);
				resolve();
			});
			child.kill("SIGTERM");
		});
	}
}
