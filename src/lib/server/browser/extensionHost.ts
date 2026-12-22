/**
 * Playwright MCP on the Cerea server, one process per connected browser extension (ADR 0149,
 * PROTOCOL.md §10.9).
 *
 * The pinned `@playwright/mcp` runs unmodified in its extension mode. It serves a relay on
 * loopback and starts a "browser executable" with the relay's address: that executable is a small
 * launcher written here, which hands the address to Cerea over a unix socket and exits. Cerea
 * dials the relay at once and carries its messages, as opaque strings, over the machine link to
 * the extension (`browser` frames). The MCP side is the process's stdio, offered to the rest of
 * Cerea as the machine's one local server, `cerea-playwright` (`machines.ts`), behind the ceiling
 * in `extensionCeiling.ts`.
 *
 * The child gets an environment built from scratch, a private folder for everything it writes and
 * Node's permission model (file reads: its package and that folder; writes: that folder). It may
 * start processes, which it needs for the launcher; Node applies the same model to Node children,
 * not to other programs, so the model guards against stray file access, not against code that has
 * already taken over the process.
 *
 * In-process like the machine registry: one chat replica holds the links.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
	BROWSER_PROTOCOL_VERSION,
	MAX_BROWSER_MESSAGE_BYTES,
	OpError,
	type BrowserClosedReason,
	type BrowserFrame,
	type McpClosedReason,
	type McpServer,
} from "#lib/types/machineProtocol.ts";
import { logger } from "#lib/server/logger.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { PLAYWRIGHT_BROWSER_SERVER } from "./contract";
import {
	EXTENSION_BROWSER_TOOLS,
	clientMethodAllowed,
	filterToolList,
	refuseToolCall,
	withoutMeta,
} from "./extensionCeiling";

export const MAX_PROCESSES_PER_USER = 3;
export const MAX_PROCESSES = 20;
const IDLE_MS = 10 * 60_000;
/** How long the extension has to answer `open`. */
const READY_TIMEOUT_MS = 15_000;
/** The most queued, unsent bytes toward either side before the session is given up. */
const MAX_BACKLOG_BYTES = 2 * MAX_BROWSER_MESSAGE_BYTES;
const DIR_PREFIX = "cerea-browser-";
/** The calls that are a page load of their own, which cancelling alone does not stop. */
const LOADING_TOOLS: ReadonlySet<unknown> = new Set(["browser_navigate", "browser_navigate_back"]);
/** In each process's folder: the pid of the Cerea it belongs to, and where that pid counts. */
const OWNER_FILE = "owner.pid";
/** Playwright listens on "localhost", which is ::1 on a host that prefers IPv6. */
export const RELAY_URL = /^ws:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/extension\/[0-9a-f-]{36}$/;

/** The machine link, as this module needs it. */
export interface PipeLink {
	/** The machine connection these go over: only its end stops the process. */
	connection: object;
	send(frame: BrowserFrame): void;
	bufferedAmount(): number;
}

export type ChannelEvent =
	| { kind: "message"; message: unknown }
	| { kind: "closed"; reason: McpClosedReason; detail: string | null };

/** Test seams. */
export interface HostOptions {
	packageRoot: string;
	execPath: string;
	idleMs: number;
}

const defaults: HostOptions = {
	packageRoot: path.join(process.cwd(), "pwmcp"),
	execPath: process.execPath,
	idleMs: IDLE_MS,
};
let options: HostOptions = { ...defaults };

export function setBrowserHostOptionsForTests(patch: Partial<HostOptions> | null): void {
	options = patch ? { ...defaults, ...patch } : { ...defaults };
}

/** The pinned package's `cli.js`, or null when this server has none. */
function cliPath(): string | null {
	const cli = path.join(options.packageRoot, "node_modules", "@playwright", "mcp", "cli.js");
	return existsSync(cli) ? cli : null;
}

/** What a connected browser "lists": one server, the browser itself. */
export function browserServerList(): McpServer[] {
	const ready = cliPath() !== null;
	return [
		{
			name: PLAYWRIGHT_BROWSER_SERVER,
			transport: "stdio",
			description: "Your browser, in its Cerea tab group.",
			state: ready ? "ready" : "invalid",
			...(ready ? {} : { detail: "This Cerea server is installed without its browser engine." }),
			allowedTools: [...EXTENSION_BROWSER_TOOLS],
		},
	];
}

// ----- the permission model ---------------------------------------------------------------

/** Files the package looks at to learn what system it is on; none holds anything of Cerea's. */
const SYSTEM_PROBES = [
	"/proc/sys/fs/binfmt_misc/WSLInterop",
	"/run/WSL",
	"/proc/version",
	"/proc/self/cgroup",
	"/etc/os-release",
	"/.dockerenv",
	"/run/.containerenv",
];

/** The permission flags this Node knows (22 and 24 differ only in what else they offer). */
export function permissionArgs(
	readable: string[],
	writable: string,
	known: ReadonlySet<string> = process.allowedNodeEnvironmentFlags
): string[] {
	const permission = known.has("--permission") ? "--permission" : "--experimental-permission";
	return [
		permission,
		...[...readable, ...SYSTEM_PROBES].map((p) => `--allow-fs-read=${p}`),
		`--allow-fs-write=${writable}`,
		"--allow-child-process",
		// Node 25 and later also gate the network; the relay is on loopback.
		...(known.has("--allow-net") ? ["--allow-net"] : []),
	];
}

// ----- what a crashed Cerea left ----------------------------------------------------------

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Where a pid means something: the host and, on Linux, the pid namespace. Containers sharing a
 * temporary folder may each have a pid 1, and none can see whether another's is alive.
 */
export async function ownerIdentity(): Promise<string> {
	const namespace = await readlink("/proc/self/ns/pid").catch(() => "");
	return `${hostname()} ${namespace}`;
}

/**
 * Removes the temporary folders of Cerea processes that are gone: only this user's, and only
 * those whose owner file names this host and pid namespace and no live process. One with this
 * process's own pid is from before a
 * restart (in a container the pid repeats), so this must run before any folder is made here.
 */
export async function removeLeftoverFolders(root = tmpdir()): Promise<void> {
	const identity = await ownerIdentity();
	for (const name of await readdir(root).catch(() => [] as string[])) {
		if (!name.startsWith(DIR_PREFIX)) continue;
		const dir = path.join(root, name);
		try {
			const info = await lstat(dir);
			if (!info.isDirectory() || info.uid !== process.getuid?.()) continue;
			const [first, where] = (await readFile(path.join(dir, OWNER_FILE), "utf8")).split("\n");
			if (where !== identity) continue;
			const pid = Number(first);
			if (!Number.isInteger(pid) || pid <= 0 || (pid !== process.pid && alive(pid))) continue;
			await rm(dir, { recursive: true, force: true });
		} catch {
			/* no owner file, or gone meanwhile: left alone */
		}
	}
}

let swept: Promise<void> | null = null;

// ----- one process --------------------------------------------------------------------------

interface Channel {
	id: string;
	sink: (event: ChannelEvent) => void;
}

interface Pending {
	channelId: string;
	clientId: string | number;
	method: string;
	/** The tool of a `tools/call`. */
	tool?: unknown;
}

type Rpc = {
	jsonrpc?: unknown;
	id?: string | number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: unknown;
};

const processes = new Map<string, BrowserProcess>();
let exitHooked = false;

/** The extension's words when the user pressed Cancel on the debugging bar (`STOPPED_DETAIL`). */
const USER_STOPPED = /user stopped browser control/i;
const userStops = new Map<string, AbortController>();

/**
 * Aborts when the user of this browser next stops browser control, with the extension's sentence
 * as its reason. A dropped link, an idle stop or a replaced session never aborts it. Take it before
 * the work it guards: a stop that already happened is answered by the extension on the next `open`.
 */
export function browserStopSignal(deviceId: string): AbortSignal {
	let stop = userStops.get(deviceId);
	if (!stop) userStops.set(deviceId, (stop = new AbortController()));
	return stop.signal;
}

class BrowserProcess {
	readonly sessionId = `bs_${randomUUID()}`;
	private channel: Channel | null = null;
	private child: ChildProcess | null = null;
	private announce: Server | null = null;
	private relay: WebSocket | null = null;
	private dir: string | null = null;
	private announced = false;
	private opened = false;
	private ready = false;
	private toExtension: string[] = [];
	private toRelay: string[] = [];
	private toChild: string[] = [];
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private stopped = false;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private readyTimer: ReturnType<typeof setTimeout> | null = null;
	private stderr = "";

	constructor(
		readonly deviceId: string,
		readonly userId: string,
		readonly link: PipeLink,
		private readonly cli: string
	) {}

	// -- start --------------------------------------------------------------------------------

	async start(): Promise<void> {
		await (swept ??= removeLeftoverFolders());
		const dir = realpathSync(await mkdtemp(path.join(tmpdir(), DIR_PREFIX)));
		this.dir = dir;
		const owner = `${process.pid}\n${await ownerIdentity()}`;
		await writeFile(path.join(dir, OWNER_FILE), owner, { mode: 0o600 });
		if (this.stopped) return this.removeDir();
		const out = path.join(dir, "out");
		await mkdir(out, { mode: 0o700 });
		const socket = path.join(dir, "a.sock");
		const launcher = path.join(dir, "launcher.mjs");
		await writeFile(
			launcher,
			`#!${options.execPath}\nimport net from "node:net";\nnet.connect(${JSON.stringify(socket)}).end(process.argv.at(-1));\n`,
			{ mode: 0o700 }
		);
		await this.listen(socket);
		if (this.stopped) return;

		const nodeModules = realpathSync(path.join(options.packageRoot, "node_modules"));
		const child = spawn(
			options.execPath,
			[
				...permissionArgs([nodeModules, dir], dir),
				"--max-old-space-size=256",
				realpathSync(this.cli),
				"--extension",
				"--executable-path",
				launcher,
				"--no-webmcp",
				"--output-dir",
				out,
			],
			{
				cwd: out,
				env: {
					PATH: path.dirname(options.execPath),
					HOME: dir,
					TMPDIR: dir,
					// A placeholder: with it, Playwright's extension mode asks for no click of its own.
					PLAYWRIGHT_MCP_EXTENSION_TOKEN: randomUUID(),
				},
				stdio: ["pipe", "pipe", "pipe"],
				shell: false,
			}
		);
		this.child = child;
		child.on("error", (err) => this.stop("error", `It could not be started: ${err.message}`));
		child.on("exit", (code) =>
			this.stop("exited", `The browser engine stopped (${code ?? "killed"}).`)
		);
		child.stdin?.on("error", () => {});
		child.stderr?.on("data", (data: Buffer) => {
			this.stderr = (this.stderr + data.toString()).slice(-2000);
		});
		this.readStdout(child);
		for (const line of this.toChild.splice(0)) this.writeChild(line);
		this.touch();
	}

	/** Takes exactly one address from the launcher. */
	private async listen(socket: string): Promise<void> {
		const server = createServer((conn) => {
			let body = "";
			conn.on("error", () => {});
			conn.on("data", (data) => {
				body += data.toString();
				if (body.length > 16_384) conn.destroy();
			});
			conn.on("end", () => this.onAnnounce(body));
		});
		this.announce = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socket, resolve);
		});
	}

	private onAnnounce(url: string): void {
		if (this.stopped || this.announced) {
			logger.warn({ deviceId: this.deviceId }, "browser_engine_second_announce_refused");
			return;
		}
		this.announced = true;
		this.announce?.close();
		this.announce = null;
		let relayUrl: string | null = null;
		let version = BROWSER_PROTOCOL_VERSION;
		try {
			const query = new URL(url).searchParams;
			relayUrl = query.get("mcpRelayUrl");
			version = Number(query.get("protocolVersion") ?? BROWSER_PROTOCOL_VERSION);
		} catch {
			/* refused below */
		}
		if (!relayUrl || !RELAY_URL.test(relayUrl)) {
			this.stop("error", "The browser engine gave an address Cerea does not accept.");
			return;
		}
		const relay = new WebSocket(relayUrl, { maxPayload: MAX_BROWSER_MESSAGE_BYTES });
		this.relay = relay;
		relay.on("open", () => {
			for (const message of this.toRelay.splice(0)) relay.send(message);
		});
		relay.on("message", (data) => this.fromRelay(data.toString()));
		relay.on("error", (err) =>
			logger.warn({ err: String(err), deviceId: this.deviceId }, "browser_relay_error")
		);
		relay.on("close", () => this.stop("exited", "The browser engine closed the connection."));
		this.opened = true;
		this.toLink({ open: { protocolVersion: version } });
		this.readyTimer = setTimeout(
			() =>
				this.stop("error", "The browser did not answer. Check that the extension is up to date."),
			READY_TIMEOUT_MS
		);
	}

	// -- the pipe ----------------------------------------------------------------------------

	private toLink(body: Omit<BrowserFrame, "type" | "sessionId">): void {
		try {
			this.link.send({ type: "browser", sessionId: this.sessionId, ...body });
		} catch (err) {
			logger.debug({ err: String(err), deviceId: this.deviceId }, "browser_link_send_failed");
		}
	}

	private sendToExtension(message: string): void {
		if (this.link.bufferedAmount() + message.length > MAX_BACKLOG_BYTES) {
			this.stop("error", "The browser is not keeping up.");
			return;
		}
		this.toLink({ message });
	}

	private fromRelay(message: string): void {
		if (this.stopped) return;
		if (!this.ready) {
			this.toExtension.push(message);
			if (this.toExtension.length > 100) this.stop("error", "The browser did not answer.");
			return;
		}
		this.sendToExtension(message);
	}

	onFrame(frame: BrowserFrame): void {
		if (this.stopped || frame.sessionId !== this.sessionId || !this.opened) return;
		if (frame.closed) {
			// Before the calls in flight hear of it, so whoever made them already sees the stop.
			const said = frame.closed.detail;
			if (said && USER_STOPPED.test(said)) {
				userStops.get(this.deviceId)?.abort(said);
				userStops.delete(this.deviceId);
			}
			// The calls in flight hear why, in the extension's words, not "connection closed".
			if (frame.closed.detail) this.failToolCalls(frame.closed.detail);
			const unsupported = frame.closed.reason === "unsupported";
			this.stop(
				unsupported ? "unsupported" : "exited",
				frame.closed.detail ??
					(unsupported ? "Update the Cerea browser extension." : "The browser ended the session."),
				{ tellExtension: false }
			);
			return;
		}
		if (frame.ready && !this.ready) {
			this.ready = true;
			if (this.readyTimer) clearTimeout(this.readyTimer);
			for (const message of this.toExtension.splice(0)) this.sendToExtension(message);
			return;
		}
		if (frame.message === undefined) return;
		if (Buffer.byteLength(frame.message) > MAX_BROWSER_MESSAGE_BYTES) {
			this.stop("error", "The browser sent a message that is too large.");
			return;
		}
		// No touch(): a page sends events for as long as it is open, used or not.
		const relay = this.relay;
		if (relay?.readyState === WebSocket.OPEN) {
			if (relay.bufferedAmount > MAX_BACKLOG_BYTES) {
				this.stop("error", "The browser engine is not keeping up.");
				return;
			}
			relay.send(frame.message);
		} else if (relay?.readyState === WebSocket.CONNECTING) {
			this.toRelay.push(frame.message);
		}
	}

	// -- the MCP side --------------------------------------------------------------------------

	private failToolCalls(text: string): void {
		const channel = this.channel;
		if (!channel) return;
		for (const [own, pending] of this.pending) {
			if (pending.channelId !== channel.id || pending.method !== "tools/call") continue;
			this.pending.delete(own);
			channel.sink({
				kind: "message",
				message: {
					jsonrpc: "2.0",
					id: pending.clientId,
					result: { content: [{ type: "text", text }], isError: true },
				},
			});
		}
	}

	/** A new channel; the one before it ends. Each client initializes the server for itself. */
	open(sink: (channelId: string, event: ChannelEvent) => void): string {
		const previous = this.channel;
		const id = `bc_${randomUUID()}`;
		this.channel = { id, sink: (event) => sink(id, event) };
		previous?.sink({
			kind: "closed",
			reason: "closed",
			detail: "A newer connection to this browser replaced this one.",
		});
		this.touch();
		return id;
	}

	close(channelId: string): void {
		if (this.channel?.id === channelId) this.channel = null;
	}

	/** One JSON-RPC message of the current channel, toward the process. */
	send(channelId: string, raw: unknown): void {
		const channel = this.channel;
		if (this.stopped || channel?.id !== channelId) {
			throw new OpError("unavailable", "The connection to the browser is closed.");
		}
		for (const message of Array.isArray(raw) ? raw : [raw]) this.sendOne(channel, message as Rpc);
	}

	private sendOne(channel: Channel, message: Rpc): void {
		if (typeof message !== "object" || message === null) return;
		this.touch();
		const { method, id } = message;
		if (method === undefined) {
			// An answer to the process's own request.
			this.writeChild(JSON.stringify(message));
			return;
		}
		if (!clientMethodAllowed(method)) {
			if (id !== undefined) {
				this.reply(channel, { id, error: { code: -32601, message: "Method not found" } });
			}
			return;
		}
		if (id === undefined) {
			let stopLoading = false;
			if (method === "notifications/cancelled") {
				const cancelled = [...this.pending].find(
					([, p]) => p.channelId === channel.id && p.clientId === message.params?.requestId
				);
				if (!cancelled) return;
				// No answer follows a cancellation: left pending, the call would count as running.
				this.pending.delete(cancelled[0]);
				stopLoading = LOADING_TOOLS.has(cancelled[1].tool);
				message = { ...message, params: { ...message.params, requestId: cancelled[0] } };
			}
			this.writeChild(JSON.stringify(message));
			if (stopLoading) this.stopLoading();
			return;
		}
		if (method === "tools/call") {
			const refused = refuseToolCall(message.params);
			if (refused) {
				this.reply(channel, {
					id,
					result: { content: [{ type: "text", text: refused }], isError: true },
				});
				return;
			}
		}
		// Ids are Cerea's own toward the process, so an answer to a replaced channel's request can
		// never be read as an answer to the new channel's.
		const own = this.nextId++;
		this.pending.set(own, {
			channelId: channel.id,
			clientId: id,
			method,
			...(method === "tools/call" ? { tool: message.params?.name } : {}),
		});
		const params = method === "tools/call" ? { params: withoutMeta(message.params) } : {};
		this.writeChild(JSON.stringify({ ...message, ...params, id: own }));
	}

	/**
	 * Playwright hears a cancellation and loads the page anyway: its navigation takes no abort
	 * signal. A second navigation, to a blank page, is what ends the load with the tools there are;
	 * the extension has no command for the browser's own Stop. The page that was open is one Back
	 * away. No answer is awaited: it is not pending, so it is dropped when it comes.
	 */
	private stopLoading(): void {
		this.writeChild(
			JSON.stringify({
				jsonrpc: "2.0",
				id: this.nextId++,
				method: "tools/call",
				params: { name: "browser_navigate", arguments: { url: "about:blank" } },
			})
		);
	}

	private reply(channel: Channel, body: Rpc): void {
		queueMicrotask(() => {
			if (this.channel?.id === channel.id) {
				channel.sink({ kind: "message", message: { jsonrpc: "2.0", ...body } });
			}
		});
	}

	private writeChild(line: string): void {
		const stdin = this.child?.stdin;
		if (!stdin) {
			this.toChild.push(line);
			return;
		}
		if (stdin.writableLength > MAX_BACKLOG_BYTES) {
			this.stop("error", "The browser engine is not keeping up.");
			return;
		}
		stdin.write(`${line}\n`);
	}

	private readStdout(child: ChildProcess): void {
		let chunks: string[] = [];
		let size = 0;
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (data: string) => {
			let rest = data;
			for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
				chunks.push(rest.slice(0, end));
				this.fromChild(chunks.join(""));
				chunks = [];
				size = 0;
				rest = rest.slice(end + 1);
			}
			if (rest) {
				chunks.push(rest);
				size += rest.length;
				if (size > MAX_BACKLOG_BYTES) this.stop("error", "The browser engine sent too much.");
			}
		});
	}

	private fromChild(line: string): void {
		let message: Rpc;
		try {
			message = JSON.parse(line) as Rpc;
		} catch {
			return;
		}
		if (message.method !== undefined) {
			if (this.channel) this.channel.sink({ kind: "message", message });
			return;
		}
		const pending = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
		if (!pending) return;
		this.pending.delete(message.id as number);
		this.touch();
		if (this.channel?.id !== pending.channelId) return;
		const result =
			pending.method === "tools/list" && message.result !== undefined
				? { result: filterToolList(message.result) }
				: {};
		this.channel.sink({
			kind: "message",
			message: { ...message, ...result, id: pending.clientId },
		});
	}

	// -- end ------------------------------------------------------------------------------------

	private touch(): void {
		if (this.stopped) return;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			// A call still running (a long wait) is not idleness.
			const busy = [...this.pending.values()].some((p) => p.channelId === this.channel?.id);
			if (busy) this.touch();
			else this.stop("idle", "The browser was not used for a while.");
		}, options.idleMs);
		this.idleTimer.unref?.();
	}

	stop(
		reason: BrowserClosedReason,
		detail: string,
		{ tellExtension = true }: { tellExtension?: boolean } = {}
	): void {
		if (this.stopped) return;
		this.stopped = true;
		if (processes.get(this.deviceId) === this) processes.delete(this.deviceId);
		if (this.idleTimer) clearTimeout(this.idleTimer);
		if (this.readyTimer) clearTimeout(this.readyTimer);
		if (reason !== "idle") {
			logger.info(
				{ deviceId: this.deviceId, reason, detail, stderr: this.stderr.slice(-500) },
				"browser_engine_stopped"
			);
		}
		if (tellExtension && this.opened) this.toLink({ closed: { reason, detail } });
		this.announce?.close();
		this.relay?.terminate();
		const channel = this.channel;
		this.channel = null;
		channel?.sink({
			kind: "closed",
			reason: reason === "idle" ? "idle" : reason === "replaced" ? "closed" : "exited",
			detail,
		});
		const child = this.child;
		if (child && child.exitCode === null && child.signalCode === null) {
			child.once("exit", () => void this.removeDir());
			child.kill("SIGKILL");
		} else {
			void this.removeDir();
		}
	}

	private async removeDir(): Promise<void> {
		if (this.dir) await rm(this.dir, { recursive: true, force: true }).catch(() => {});
	}
}

// ----- what the machine link calls ----------------------------------------------------------

/** `mcp.open` on a browser: its process, started if need be, and a new channel to it. */
export function openBrowserChannel(args: {
	deviceId: string;
	userId: string;
	link: PipeLink;
	sink: (channelId: string, event: ChannelEvent) => void;
}): { channelId: string } {
	let browser = processes.get(args.deviceId);
	if (!browser) {
		const cli = cliPath();
		if (!cli) {
			throw new OpError(
				"unavailable",
				"This Cerea server is installed without its browser engine."
			);
		}
		const mine = [...processes.values()].filter((p) => p.userId === args.userId).length;
		if (mine >= MAX_PROCESSES_PER_USER) {
			throw new OpError(
				"unavailable",
				`You already have ${MAX_PROCESSES_PER_USER} browsers in use. Try again when one has been idle for a few minutes.`
			);
		}
		if (processes.size >= MAX_PROCESSES) {
			throw new OpError("unavailable", "Too many browsers are in use right now. Try again later.");
		}
		if (!exitHooked) {
			exitHooked = true;
			onExit(() => stopAllBrowserProcesses());
		}
		const started = new BrowserProcess(args.deviceId, args.userId, args.link, cli);
		processes.set(args.deviceId, started);
		started.start().catch((err) => {
			logger.warn({ err, deviceId: args.deviceId }, "browser_engine_start_failed");
			started.stop("error", "The browser engine could not be started.");
		});
		browser = started;
	}
	return { channelId: browser.open(args.sink) };
}

export function sendBrowserMessage(deviceId: string, channelId: string, message: unknown): void {
	const browser = processes.get(deviceId);
	if (!browser) throw new OpError("unavailable", "The connection to the browser is closed.");
	browser.send(channelId, message);
}

export function closeBrowserChannel(deviceId: string, channelId: string): void {
	processes.get(deviceId)?.close(channelId);
}

export function handleBrowserFrame(deviceId: string, frame: BrowserFrame): void {
	processes.get(deviceId)?.onFrame(frame);
}

/** A connection of the browser ended: its process goes, not one a newer connection started. */
export function stopBrowserProcess(deviceId: string, connection: object): void {
	const browser = processes.get(deviceId);
	if (browser?.link.connection !== connection) return;
	browser.stop("exited", "The browser disconnected.", { tellExtension: false });
}

export function stopAllBrowserProcesses(): void {
	for (const browser of [...processes.values()]) browser.stop("exited", "Cerea is restarting.");
}

export function browserProcessCount(): number {
	return processes.size;
}
