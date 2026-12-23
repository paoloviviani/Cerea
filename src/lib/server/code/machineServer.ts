/**
 * The machine link's WebSocket endpoint: `GET /api/v2/code/machine`.
 *
 * SvelteKit's request handling (via adapter-node's `handler`) only speaks
 * HTTP; a WebSocket upgrade has to be intercepted one layer up, on the raw
 * `http.Server` polka creates. `server.js` owns that `upgrade` listener and
 * delegates to `registerMachineUpgrade`'s function, registered here on a
 * well-known global symbol from the server init hook — the same seam
 * `vite.config.ts`'s dev plugin uses so `npm run dev` gets the same endpoint.
 *
 * The handshake follows the spec (`reports/2026-09-24-thin-agent-protocol.md`
 * §3): the bearer is validated *before* the WebSocket upgrade completes where
 * possible (plain HTTP 401/403), so a bad credential never costs a socket.
 * Once upgraded, `machines.ts` owns the connection's whole lifecycle (hello,
 * welcome, registry, ops, events); this module is only the accept path.
 */

import type { IncomingMessage } from "node:http";
import { isIPv6 } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { base } from "#lib/utils/base.ts";
import {
	BROWSER_PATH,
	BROWSER_UNSUPPORTED_CONNECT,
	connectFrameSchema,
	MACHINE_PATH,
	MACHINE_PROTOCOL,
	MAX_BROWSER_MESSAGE_BYTES,
	TERMINAL_PATH,
} from "#lib/types/machineProtocol.ts";
import { BROWSER_EXTENSION_ID } from "#lib/types/browserExtension.ts";
import {
	authenticateMachineRequest,
	authenticateMachineToken,
	type MachineAuthResult,
} from "#lib/server/code/machineAuth.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import { handleTerminalUpgrade } from "#lib/server/code/terminalServer.ts";
import { TERMINAL_CONNECT_PATH } from "#lib/api/v3/terminalSocket.ts";
import { handleLiveTranscriptionUpgrade } from "#lib/server/liveTranscriptionProxy.ts";
import { LIVE_TRANSCRIBE_PATH } from "#lib/types/liveTranscription.ts";
import { logger } from "#lib/server/logger.ts";
import { upgradeAddress } from "#lib/server/code/upgradeAddress.ts";

const MACHINE_UPGRADE_SYMBOL = Symbol.for("cerea.machineUpgrade");

const STATUS_TEXT: Record<number, string> = {
	401: "Unauthorized",
	403: "Forbidden",
	503: "Service Unavailable",
};

function writeHttpRejection(socket: Duplex, status: number, message: string): void {
	const body = message;
	socket.write(
		`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Forbidden"}\r\n` +
			"Connection: close\r\n" +
			"Content-Type: text/plain\r\n" +
			`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
	);
	socket.destroy();
}

const wss = new WebSocketServer({ noServer: true });

async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
	// A client that resets the connection while the checks below are awaited must not become an
	// unhandled 'error' event on the socket.
	socket.on("error", () => socket.destroy());
	const url = new URL(req.url ?? "/", "http://internal");
	// The upgrade arrives below SvelteKit, so the app's base path is still on
	// it: behind the Pystino stack (APP_BASE=/chat) the machine dials
	// /chat/api/v2/code/machine, and comparing against the bare path dropped
	// every machine socket.
	if (url.pathname !== `${base}${MACHINE_PATH}`) {
		socket.destroy();
		return;
	}

	// Rejections happen before the upgrade completes when possible (§3): a
	// bad or missing bearer, or a token whose `sub` maps to no Cerea user,
	// is a plain HTTP response, never a socket the machine has to open and
	// then watch close.
	const auth = await authenticateMachineRequest(req.headers).catch((err) => {
		logger.warn({ err }, "machine link: auth check failed");
		return { ok: false as const, status: 401 as const, message: "authentication failed" };
	});
	if (!auth.ok) {
		writeHttpRejection(socket, auth.status, auth.message);
		return;
	}

	wss.handleUpgrade(req, socket, head, (client) => {
		acceptMachineConnection(client, req, auth.principal, auth.token);
	});
}

// -- the browser extension's endpoint (§10.9, ADR 0149) ------------------------------------

/** The only page that may open it. A browser sets `Origin` itself. */
const EXTENSION_ORIGIN = `chrome-extension://${BROWSER_EXTENSION_ID}`;
/** Sockets upgraded but not yet authenticated, at most: in all, and from one client address (IPv6:
 * one /64). An office behind one address reconnecting at once stays under it. */
export const MAX_UNAUTHENTICATED_BROWSERS = 256;
export const MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS = 32;
/** The most the first frame may weigh: a token and two short fields. */
const MAX_CONNECT_BYTES = 64 * 1024;
/** A pipe message in a JSON frame, escaping included. */
const MAX_BROWSER_FRAME_BYTES = 2 * MAX_BROWSER_MESSAGE_BYTES;
const CONNECT_TIMEOUT_MS = 5_000;
let connectTimeoutMs = CONNECT_TIMEOUT_MS;

/** Test seam. */
export function setBrowserConnectTimeoutForTests(ms: number | null): void {
	connectTimeoutMs = ms ?? CONNECT_TIMEOUT_MS;
}

const browserWss = new WebSocketServer({ noServer: true, maxPayload: MAX_CONNECT_BYTES });
let unauthenticated = 0;
const unauthenticatedByAddress = new Map<string, number>();

/**
 * The client's address, read as adapter-node reads it for every HTTP request (the upgrade arrives
 * below it): behind a proxy, `ADDRESS_HEADER` (the deploy kit sets `X-Forwarded-For`, which its
 * proxy writes) counted `XFF_DEPTH` from the right; else the socket's own.
 */
function clientAddress(req: IncomingMessage): string {
	const header = process.env.ADDRESS_HEADER?.toLowerCase();
	const value = header ? req.headers[header] : undefined;
	if (typeof value === "string") {
		if (header !== "x-forwarded-for") return value;
		const depth = Number(process.env.XFF_DEPTH ?? 1);
		const address = value.split(",").at(-depth)?.trim();
		if (depth >= 1 && address) return address;
	}
	return req.socket.remoteAddress ?? "";
}

/**
 * What the per-address cap counts by: a whole IPv6 /64, which one client has to itself, and the
 * IPv4 address inside an IPv4-mapped one.
 */
function addressBucket(address: string): string {
	const bare = address.split("%")[0];
	if (!isIPv6(bare)) return address;
	// The URL parser writes every group in hex and the longest run of zeros as "::".
	const [head, tail = ""] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
	if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
		const [high, low] = groups.slice(6).map((g) => parseInt(g, 16));
		return [high >> 8, high & 255, low >> 8, low & 255].join(".");
	}
	return `${groups.slice(0, 4).join(":")}::/64`;
}

/** A socket's payload limit, raised once its owner is known (`ws` sets it per server only). */
function raisePayloadLimit(client: WebSocket, bytes: number): void {
	const { _receiver: receiver } = client as unknown as { _receiver: { _maxPayload: number } };
	receiver._maxPayload = bytes;
}

function closeQuietly(client: WebSocket, code: number, reason: string): void {
	try {
		client.close(code, Buffer.from(reason).subarray(0, 120).toString());
	} catch {
		/* already gone */
	}
}

/** The first frame: `connect`, with the token a browser cannot put in a header. */
function awaitConnect(client: WebSocket, req: IncomingMessage): void {
	const address = addressBucket(clientAddress(req));
	unauthenticated++;
	unauthenticatedByAddress.set(address, (unauthenticatedByAddress.get(address) ?? 0) + 1);
	let waiting = true;
	let received = false;
	const settle = () => {
		if (!waiting) return;
		waiting = false;
		unauthenticated--;
		const left = (unauthenticatedByAddress.get(address) ?? 1) - 1;
		if (left) unauthenticatedByAddress.set(address, left);
		else unauthenticatedByAddress.delete(address);
		clearTimeout(timer);
	};
	const timer = setTimeout(() => {
		settle();
		// With the frame in, it is the token check that is slow: not the extension's fault.
		if (received) closeQuietly(client, 1013, "could not check the token; reconnect shortly");
		else closeQuietly(client, 4000, "expected a connect frame");
	}, connectTimeoutMs);
	const onClose = () => settle();
	const onError = (err: Error) => logger.debug({ err: String(err) }, "browser link: socket error");
	const onMessage = (raw: Buffer | string, isBinary: boolean) => {
		if (received) {
			// Nothing else is accepted until the token has been checked.
			settle();
			closeQuietly(client, 4000, "wait for connected");
			return;
		}
		received = true;
		let parsed: unknown;
		try {
			parsed = isBinary ? null : JSON.parse(raw.toString());
		} catch {
			parsed = null;
		}
		const frame = connectFrameSchema.safeParse(parsed);
		if (!frame.success) {
			settle();
			closeQuietly(client, 4000, BROWSER_UNSUPPORTED_CONNECT);
			return;
		}
		const { token, machineId, machineName } = frame.data;
		void authenticateMachineToken(token, machineId, machineName.trim() || "Browser")
			.catch((err): MachineAuthResult => {
				logger.warn({ err }, "browser link: auth check failed");
				return { ok: false, status: 401, message: "Authentication failed.", unavailable: true };
			})
			.then((auth) => {
				if (!waiting) return; // timed out, closed or already refused
				settle();
				if (!auth.ok) {
					const gated = auth.code === "agents_not_allowed" || auth.code === "outside_access_groups";
					closeQuietly(
						client,
						auth.unavailable ? 1013 : gated ? 4404 : auth.status === 401 ? 4401 : 4403,
						auth.message
					);
					return;
				}
				client.off("message", onMessage);
				client.off("close", onClose);
				raisePayloadLimit(client, MAX_BROWSER_FRAME_BYTES);
				acceptMachineConnection(client, req, auth.principal, auth.token, "browser");
				client.send(JSON.stringify({ type: "connected" }));
			});
	};
	client.on("message", onMessage);
	client.on("close", onClose);
	client.on("error", onError);
}

function handleBrowserUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
	socket.on("error", () => socket.destroy());
	if (req.headers.origin !== EXTENSION_ORIGIN) {
		writeHttpRejection(socket, 403, "Only the Cerea browser extension may connect here.");
		return;
	}
	if (
		unauthenticated >= MAX_UNAUTHENTICATED_BROWSERS ||
		(unauthenticatedByAddress.get(addressBucket(clientAddress(req))) ?? 0) >=
			MAX_UNAUTHENTICATED_BROWSERS_PER_ADDRESS
	) {
		writeHttpRejection(socket, 503, "Too many connections are waiting. Try again shortly.");
		return;
	}
	browserWss.handleUpgrade(req, socket, head, (client) => awaitConnect(client, req));
}

/**
 * Register the upgrade function on the global symbol `server.js` (and the
 * dev plugin) call. Idempotent: called once from `initServer()`.
 *
 * `server.js`/the dev plugin forward every upgrade on the raw `http.Server`
 * to whatever single function is registered here — there is one seam, not
 * one per endpoint — so this dispatches by pathname between the machine
 * link (`MACHINE_PATH`), the terminal socket (`TERMINAL_PATH` and
 * `TERMINAL_CONNECT_PATH`, `terminalServer.ts`) and live dictation (`LIVE_TRANSCRIBE_PATH`,
 * `liveTranscriptionProxy.ts`) rather than either module registering its own.
 */
export function registerMachineUpgrade(): void {
	(globalThis as Record<symbol, unknown>)[MACHINE_UPGRADE_SYMBOL] = (
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer
	) => {
		const url = upgradeAddress(req.url);
		if (!url) {
			socket.destroy();
			return;
		}
		// Nothing else watches these: a handler that fails answers 503 and closes its socket. The
		// address is logged without its query, which may carry a ticket.
		void dispatchUpgrade(url.pathname, req, socket, head).catch((err) => {
			logger.warn({ path: url.pathname, error: String(err) }, "websocket upgrade failed");
			if (!socket.destroyed) writeHttpRejection(socket, 503, "Could not open the connection.");
		});
	};
}

async function dispatchUpgrade(
	pathname: string,
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer
): Promise<void> {
	if (pathname === `${base}${TERMINAL_PATH}` || pathname === `${base}${TERMINAL_CONNECT_PATH}`) {
		return handleTerminalUpgrade(req, socket, head);
	}
	if (pathname === `${base}${BROWSER_PATH}`) return handleBrowserUpgrade(req, socket, head);
	if (pathname === `${base}${LIVE_TRANSCRIBE_PATH}`) {
		return handleLiveTranscriptionUpgrade(req, socket, head);
	}
	return handleUpgrade(req, socket, head);
}

/** The subprotocol this endpoint advertises, exported for the dev plugin and tests. */
export const machineWebSocketProtocol = MACHINE_PROTOCOL;
