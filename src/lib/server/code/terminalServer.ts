/**
 * The browser-facing terminal WebSocket (ADR 0090 §5, PROTOCOL.md §9.6), and the one of
 * `/api/v3` (docs/dev/public-api-terminals.md): `${base}/api/v3/terminals/connect?ticket=…`,
 * and the older `${base}/api/v2/code/terminal?ticket=…`. Like the machine link
 * (`machineServer.ts`), this is a raw `http.Server` upgrade below
 * SvelteKit's routing — hooks, hence hooks-based auth, never run on it — so
 * every check here is deliberately self-contained: the `Origin` header
 * before anything else (an app's ticket may come without one on the `/api/v3` address), then the ticket (single use, 30s, bound at mint
 * time to `{userId, sessionId, deviceId, terminalId}` — see
 * `terminalTickets.ts`), then a fresh session/device check, repeated every
 * 60s on the open socket. An app's sign-in closes its sockets the moment it is removed, and an
 * app's socket ends after 30 minutes. A user and an app sign-in may hold only so many.
 *
 * One relay session = one browser tab's view of one terminal. It owns:
 * - the machine-side attach/re-attach cycle (a fresh viewer channel each
 *   time, since a machine-link reconnect may be a different galopin
 *   process instance with no memory of the old channel);
 * - binary relay in both directions (term.input/term.ack from the browser,
 *   term.output to it), reusing the exact wire codec the machine link uses
 *   so there is exactly one implementation of the framing in this process;
 * - the JSON control vocabulary (`resize` in, `reset`/`exit`/
 *   `machine-offline`/`machine-online` out);
 * - liveness (a 20s ping) and re-authorization (a 60s session/device
 *   check, closing 4403 on logout, revoke or unpair).
 */
import { hasOwnerKey, ownerKeysFor, ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { ObjectId } from "mongodb";
import { base } from "#lib/utils/base.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { authTimeFresh } from "#lib/server/code/stepUp.ts";
import { codeAgentsAllowedForOwner } from "#lib/server/codeEnabled.ts";
import { signInActive } from "#lib/server/appSignIn/active.ts";
import { onAppSignInEnded } from "#lib/server/appSignIn/ended.ts";
import { grantStands } from "#lib/server/appSignIn/grantStands.ts";
import { APP_SESSION_PREFIX, isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import {
	TERMINAL_CLOSE_ACCESS_ENDED,
	TERMINAL_CLOSE_RECONNECT,
	TERMINAL_CONNECT_PATH,
	terminalClientMessage,
	type TerminalServerMessage,
} from "#lib/api/v3/terminalSocket.ts";
import {
	redeemTerminalTicket,
	type TerminalTicketBinding,
} from "#lib/server/code/terminalTickets.ts";
import {
	MachineLink,
	registerTerminalChannel,
	sendTerminalInput,
	sendTerminalAck,
	subscribeDeviceConnection,
	subscribeTerminalNotices,
} from "#lib/server/code/machines.ts";
import {
	TERMINAL_PATH,
	OpError,
	decodeBinaryFrame,
	encodeBinaryFrame,
	BIN_TERM_OUTPUT,
	BIN_TERM_INPUT,
	BIN_TERM_ACK,
	MAX_INPUT_FRAME_PAYLOAD,
} from "#lib/types/machineProtocol.ts";
import { appConfig } from "#lib/server/appConfig.ts";

const PING_INTERVAL_MS = 20_000;
const PONG_DEAD_AFTER_MS = 60_000;
/** The most a socket may hold unsent. A client that reads stays near the 256 KiB output window. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** The most input kept while an attach is under way, so that a client may type as soon as the
 * socket is open. */
const MAX_HELD_INPUT_BYTES = 64 * 1024;
/** The 60s session/device re-check (spec §9.6). A `let`, not a `const`, only
 * so a test can shrink it — real callers never touch the setter below. */
let recheckIntervalMs = 60_000;
/** Test-only: waiting out a real 60s to prove the re-check closes a socket
 * on logout/revoke isn't something a fast suite should do; this shrinks the
 * interval for the duration of one test. Always paired with a reset back to
 * the real value in that test's cleanup. */
export function _setRecheckIntervalMsForTests(ms: number): void {
	recheckIntervalMs = ms;
}
/** How long an app's socket lives. The re-check only knows what this process last heard about the
 * right to agents; the next ticket asks the gateway. */
export const APP_SOCKET_LIFETIME_MS = 30 * 60_000;
let appSocketLifetimeMs = APP_SOCKET_LIFETIME_MS;
/** Test-only, as above. */
export function _setAppSocketLifetimeMsForTests(ms: number | null): void {
	appSocketLifetimeMs = ms ?? APP_SOCKET_LIFETIME_MS;
}

/** Open terminal connections at most, counted apart from the streams of `/api/v3`, per process. */
export const MAX_TERMINALS_PER_USER = 32;
export const MAX_TERMINALS_PER_SIGN_IN = 16;
/** All of a user's app sign-ins together, under the user's limit so the web always has room. */
export const MAX_APP_TERMINALS_PER_USER = 24;
const openTerminals = new Map<string, number>();

/** A place for one connection, or null. The function returned gives it back, once. */
function takeTerminalSlot(binding: TerminalTicketBinding): (() => void) | null {
	const limits: [string, number][] = [[`u:${binding.userId}`, MAX_TERMINALS_PER_USER]];
	if (isAppSessionId(binding.sessionId)) {
		limits.push([binding.sessionId, MAX_TERMINALS_PER_SIGN_IN]);
		limits.push([`a:${binding.userId}`, MAX_APP_TERMINALS_PER_USER]);
	}
	if (limits.some(([key, max]) => (openTerminals.get(key) ?? 0) >= max)) return null;
	for (const [key] of limits) openTerminals.set(key, (openTerminals.get(key) ?? 0) + 1);
	let taken = true;
	return () => {
		if (!taken) return;
		taken = false;
		for (const [key] of limits) {
			const left = (openTerminals.get(key) ?? 1) - 1;
			if (left > 0) openTerminals.set(key, left);
			else openTerminals.delete(key);
		}
	};
}

/** A single fixed placeholder on this leg of the relay: the browser only
 * ever sees one terminal per socket, so the real per-viewer channel id
 * (chosen fresh on every machine attach/re-attach) never needs to reach it. */
const BROWSER_CHANNEL = "b";

const STATUS_TEXT: Record<number, string> = {
	401: "Unauthorized",
	403: "Forbidden",
	429: "Too Many Requests",
};

function writeHttpRejection(socket: Duplex, status: number, message: string, headers = ""): void {
	const body = message;
	socket.write(
		`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Bad Request"}\r\n` +
			headers +
			"Connection: close\r\n" +
			"Content-Type: text/plain\r\n" +
			`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
	);
	socket.destroy();
}

/** The one origin this deployment answers as, from `PUBLIC_ORIGIN`. `null`
 * when unset or unparsable — deliberately refuses every connection rather
 * than silently skipping the CSWSH check, since there is no safe default
 * origin to compare against. */
function expectedOrigin(): string | null {
	if (!appConfig.PUBLIC_ORIGIN) return null;
	try {
		return new URL(appConfig.PUBLIC_ORIGIN).origin;
	} catch {
		return null;
	}
}

interface Authorization {
	ok: true;
	userId: ObjectId;
	deviceId: ObjectId;
}
interface AuthorizationFailure {
	ok: false;
	message: string;
}

/** The sign-in a ticket was made in: a web session, or an app's sign-in still usable. */
async function signInBehind(sessionId: string) {
	if (!isAppSessionId(sessionId)) {
		const session = await collections.sessions.findOne({
			sessionId,
			expiresAt: { $gt: new Date() },
		});
		return session && { userId: session.userId, authTime: session.authTime, app: null };
	}
	const id = sessionId.slice(APP_SESSION_PREFIX.length);
	if (!ObjectId.isValid(id)) return null;
	const signIn = await collections.appSignIns.findOne(
		{ _id: new ObjectId(id), ...signInActive() },
		{ projection: { userId: 1, authTime: 1, boundUntil: 1, grantGeneration: 1 } }
	);
	return signIn && { userId: signIn.userId, authTime: signIn.authTime, app: signIn };
}

/** The re-check both the initial upgrade and the 60s loop run: the Cerea
 * session still exists, unexpired, (not logged out), or the app's sign-in is
 * still active with its grant and the right to agents, its sign-in is still
 * within the 7-day window (`stepUp.ts`), and the device is still this user's
 * own paired row (not revoked, not unpaired).
 *
 * Freshness is checked HERE because a WebSocket upgrade never passes
 * through `hooks/handle.ts`'s /code guard, and a ticket is minted once: a
 * terminal opened just before the window closes would otherwise live as long
 * as its socket. With it in the loop, that terminal closes at the next
 * re-check (within a minute of the lapse).
 *
 * `expiresAt` is filtered here rather than trusted to the collection's own
 * TTL index (`database.ts`, `expireAfterSeconds: 0`): Mongo's TTL sweep
 * runs on its own background cadence (about once a minute), not the
 * instant a session crosses its expiry, so the document can still exist —
 * and answer this query — for a real window after it should count as
 * gone. The same `{ expiresAt: { $gt: now } }` freshness filter other
 * TTL-backed collections in this codebase use at read time (e.g. the
 * export-link and conversation-share routes), not a Cerea-session-specific
 * rule. */
async function checkAuthorized(
	binding: Pick<TerminalTicketBinding, "userId" | "sessionId" | "deviceId">
): Promise<Authorization | AuthorizationFailure> {
	const session = await signInBehind(binding.sessionId);
	if (!session) return { ok: false, message: "signed out" };
	if (!authTimeFresh(session.authTime)) return { ok: false, message: "sign-in too old" };
	let userId: ObjectId;
	let deviceId: ObjectId;
	try {
		userId = new ObjectId(binding.userId);
		deviceId = new ObjectId(binding.deviceId);
	} catch {
		return { ok: false, message: "malformed id" };
	}
	if (!hasOwnerKey(await ownerKeysFor(userId), session.userId))
		return { ok: false, message: "session/user mismatch" };
	if (session.app) {
		if (!(await grantStands(session.app, userId))) return { ok: false, message: "signed out" };
		if (!codeAgentsAllowedForOwner(userId)) return { ok: false, message: "no right to agents" };
	}
	const device = await collections.codeDevices.findOne({
		_id: deviceId,
		userId: await ownerFilterValue(userId),
	});
	if (!device || device.status !== "paired") return { ok: false, message: "device not paired" };
	if (isConnectorsDevice(device)) return { ok: false, message: "device offers connectors only" };
	return { ok: true, userId, deviceId };
}

/** Test-only: the authorization a terminal upgrade is held to, without a socket. */
export const _checkAuthorizedForTests = checkAuthorized;

// Well above MAX_INPUT_FRAME_PAYLOAD (16 KiB) plus the binary header (≤42
// bytes), with slack for a resize JSON message — and well below `ws`'s own
// 100 MiB default, which would otherwise let a signed-in browser make this
// process buffer an enormous frame before the application-level payload
// check (terminalServer.ts's own message handler) ever gets to reject it.
const MAX_WS_PAYLOAD = 64 * 1024;

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });

export async function handleTerminalUpgrade(
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer
): Promise<void> {
	// A client that resets the connection while the checks below are awaited must not become an
	// unhandled 'error' event on the socket.
	socket.on("error", () => socket.destroy());
	const url = new URL(req.url ?? "/", "http://internal");
	const v3 = url.pathname === `${base}${TERMINAL_CONNECT_PATH}`;
	if (!v3 && url.pathname !== `${base}${TERMINAL_PATH}`) {
		socket.destroy();
		return;
	}

	// CSWSH (ADR 0090 §5, PROTOCOL.md §9.6): refused before the ticket is
	// even looked at, so a foreign origin never gets to spend it. A native app
	// sends no Origin; whether the ticket is an app's is only known once it is
	// redeemed, so that case is decided below, on the `/api/v3` address alone.
	const expected = expectedOrigin();
	const origin = req.headers.origin;
	if (!expected || (origin === undefined ? !v3 : origin !== expected)) {
		logger.warn({ origin }, "terminal ws: origin refused");
		writeHttpRejection(socket, 403, "Origin not allowed.");
		return;
	}

	const ticket = url.searchParams.get("ticket");
	if (!ticket) {
		writeHttpRejection(socket, 401, "A ticket is required.");
		return;
	}
	const binding = redeemTerminalTicket(ticket);
	if (!binding) {
		logger.warn("terminal ws: ticket redeem failed (missing, expired or already used)");
		writeHttpRejection(socket, 401, "Invalid or expired ticket.");
		return;
	}

	if (origin === undefined && !isAppSessionId(binding.sessionId)) {
		logger.warn("terminal ws: a web ticket without an origin");
		writeHttpRejection(socket, 403, "Origin not allowed.");
		return;
	}

	const release = takeTerminalSlot(binding);
	if (!release) {
		writeHttpRejection(socket, 429, "Too many terminals are open.", "Retry-After: 10\r\n");
		return;
	}
	// Given back however this ends: refused, failed or dropped here, the socket closes.
	socket.once("close", release);

	const authorized = await checkAuthorized(binding);
	if (!authorized.ok) {
		await recordCodeAuditRow(new ObjectId(binding.userId), {
			action: "terminal.refused",
			deviceId: binding.deviceId,
			terminalId: binding.terminalId,
		});
		writeHttpRejection(socket, 403, "Not authorized for this device.");
		return;
	}

	const fromParam = url.searchParams.get("from");
	const initialFrom =
		fromParam !== null && /^\d+$/.test(fromParam) && Number(fromParam) <= Number.MAX_SAFE_INTEGER
			? Number(fromParam)
			: undefined;

	wss.handleUpgrade(req, socket, head, (client) => {
		acceptTerminalConnection(client, binding, initialFrom, release);
	});
}

interface OutputFrame {
	frame: Buffer;
	/** The offset after its last byte. */
	end: number;
}

function acceptTerminalConnection(
	ws: WebSocket,
	binding: TerminalTicketBinding,
	initialFrom: number | undefined,
	release: () => void
): void {
	const { sessionId, deviceId, terminalId } = binding;
	const userObjectId = new ObjectId(binding.userId);
	const link = new MachineLink(deviceId);
	let closed = false;
	let currentChannel: string | null = null;
	let teardownAttach: (() => void) | null = null;
	/** Counts attaches: the answer of one that has been replaced or given up is ignored. */
	let attachAttempt = 0;
	/** Input waiting for the attach under way; null when there is none. */
	let heldInput: { payloads: Buffer[]; bytes: number; full: boolean } | null = null;
	// From the resume point: the computer may be away when this socket opens.
	let lastOffset = initialFrom ?? 0;
	let sentOffset = 0;
	let lastPongAt = Date.now();

	/** Drops the connection of a client that is not reading what it is sent. */
	function boundBuffered(): void {
		if (ws.bufferedAmount > MAX_BUFFERED_BYTES) ws.terminate();
	}

	function send(payload: Buffer | string): void {
		if (ws.readyState !== ws.OPEN) return;
		try {
			ws.send(payload);
		} catch {
			/* socket already going away */
		}
		boundBuffered();
	}

	/** One output frame, and how far this socket has now been sent. */
	function sendOutput({ frame, end }: OutputFrame): void {
		if (ws.readyState !== ws.OPEN) return;
		sentOffset = end;
		send(frame);
	}

	function sendJson(payload: TerminalServerMessage): void {
		send(JSON.stringify(payload));
	}

	function audit(action: string): void {
		void recordCodeAuditRow(userObjectId, { action, deviceId, terminalId });
	}

	function holdInput(payload: Buffer): void {
		if (!heldInput || heldInput.full) return;
		// Once one frame does not fit, no later one is taken: what is kept has no gap.
		if (heldInput.bytes + payload.length > MAX_HELD_INPUT_BYTES) {
			heldInput.full = true;
			return;
		}
		heldInput.payloads.push(payload);
		heldInput.bytes += payload.length;
	}

	async function attachToMachine(from: number | undefined): Promise<void> {
		const attempt = ++attachAttempt;
		// An attach that replaces one under way takes over what was held for it.
		heldInput ??= { payloads: [], bytes: 0, full: false };
		teardownAttach?.();
		teardownAttach = null;
		currentChannel = null;
		const channel = randomUUID().replace(/-/g, "");
		// Registered before the op is even sent: existing ring content is
		// delivered asynchronously as ordinary term.output frames right after
		// the machine answers attach (PROTOCOL.md §9.3), and control frames
		// (this op's own `res`) always precede stream frames on the wire
		// (§9.2's two-lane scheduler) — but there is no reason to depend on
		// that ordering surviving a future change when registering first
		// costs nothing.
		// Output can reach us before this attach's own reply is handled: `ws`
		// emits every frame already buffered synchronously, so the reply
		// and the first backlog frame arriving together would relay the
		// backlog before the awaited continuation below sends `reset`, and
		// the browser's reset would then wipe it. Hold the channel's output
		// until the reply is handled (reset first, then the backlog).
		let held: OutputFrame[] | null = [];
		const unregisterChannel = registerTerminalChannel(deviceId, channel, (offset, payload) => {
			lastOffset = offset + payload.length;
			const frame = encodeBinaryFrame({
				kind: BIN_TERM_OUTPUT,
				channel: BROWSER_CHANNEL,
				offset,
				payload,
			});
			const output = { frame, end: offset + payload.length };
			if (held) held.push(output);
			else sendOutput(output);
		});
		const unsubscribeNotices = subscribeTerminalNotices(deviceId, terminalId, (notice) => {
			if (notice.kind === "terminal.exit") {
				heldInput = null;
				sendJson({ t: "exit", code: notice.exitCode ?? 0 });
			}
		});
		teardownAttach = () => {
			unregisterChannel();
			unsubscribeNotices();
		};
		try {
			const result = await link.terminalAttach({
				terminalId,
				channel,
				...(from !== undefined ? { from } : {}),
			});
			if (closed) {
				teardownAttach?.();
				teardownAttach = null;
				return;
			}
			if (attempt !== attachAttempt) return;
			currentChannel = channel;
			const waiting = heldInput?.payloads ?? [];
			heldInput = null;
			if (result.terminal.state !== "exited") {
				for (const payload of waiting) sendTerminalInput(deviceId, channel, payload);
			}
			if (result.reset) {
				sendJson({ t: "reset", prelude: result.prelude ?? "" });
			}
			const backlog = held ?? [];
			held = null;
			for (const output of backlog) sendOutput(output);
			if (backlog.length === 0) lastOffset = result.from;
			audit("terminal.attach");
			if (result.terminal.state === "exited") {
				// Already dead by the time this attach landed (a stale tab
				// reopened during ExitRetention): no live terminal.exit notice
				// is coming for a transition that already happened, so this is
				// the one place left to tell the browser — otherwise it would
				// sit "attached" forever with a shell that will never answer.
				sendJson({ t: "exit", code: result.terminal.exitCode ?? 0 });
				teardownAttach?.();
				teardownAttach = null;
				currentChannel = null;
			}
		} catch (err) {
			if (attempt !== attachAttempt) return;
			heldInput = null;
			teardownAttach?.();
			teardownAttach = null;
			if (err instanceof OpError && err.code === "not_found") {
				// galopin restarted, or the terminal was closed elsewhere: there
				// is nothing to reattach to.
				sendJson({ t: "exit", code: 0 });
				return;
			}
			logger.warn({ err }, "terminal ws: attach failed");
		}
	}

	const unsubscribeConnection = subscribeDeviceConnection(deviceId, (online) => {
		if (closed) return;
		if (!online) {
			attachAttempt++;
			heldInput = null;
			teardownAttach?.();
			teardownAttach = null;
			currentChannel = null;
			sendJson({ t: "machine-offline" });
			return;
		}
		sendJson({ t: "machine-online" });
		void attachToMachine(lastOffset);
	});

	const pingInterval = setInterval(() => {
		if (Date.now() - lastPongAt > PONG_DEAD_AFTER_MS) {
			ws.terminate();
			return;
		}
		try {
			ws.ping();
		} catch {
			/* already going away */
		}
	}, PING_INTERVAL_MS);

	const recheckInterval = setInterval(() => {
		checkAuthorized({ userId: binding.userId, sessionId, deviceId: binding.deviceId })
			.then((result) => {
				if (closed) return;
				if (!result.ok) {
					cut(
						result.message === "sign-in too old"
							? "reauth_required"
							: "logged out, revoked or unpaired"
					);
				}
			})
			.catch((err: unknown) => {
				// A transient DB error is not "logged out, revoked or
				// unpaired" — closing on one would drop a live terminal over
				// a blip Mongo itself will likely recover from before the
				// next tick. Keep the socket; the next recheck tries again.
				logger.warn({ err }, "terminal ws: recheck failed");
			});
	}, recheckIntervalMs);

	const offSignInEnded = isAppSessionId(sessionId)
		? onAppSignInEnded(sessionId.slice(APP_SESSION_PREFIX.length), () =>
				cut("logged out, revoked or unpaired")
			)
		: null;

	const lifetime = isAppSessionId(sessionId)
		? setTimeout(() => {
				if (closed) return;
				ws.close(TERMINAL_CLOSE_RECONNECT, "reconnect");
				teardown();
			}, appSocketLifetimeMs)
		: null;

	/** Closes for lost access. Nothing more is relayed, whatever the other end does with the close. */
	function cut(reason: string): void {
		if (closed) return;
		audit("terminal.refused");
		ws.close(TERMINAL_CLOSE_ACCESS_ENDED, reason);
		teardown();
	}

	// A ping is answered by `ws` itself, so those answers are bounded here.
	ws.on("ping", boundBuffered);
	ws.on("pong", () => {
		lastPongAt = Date.now();
	});

	ws.on("message", (raw: Buffer | string, isBinary: boolean) => {
		if (closed) return;
		if (isBinary) {
			if (!Buffer.isBuffer(raw)) return;
			const frame = decodeBinaryFrame(raw);
			if (!frame) return;
			if (frame.kind === BIN_TERM_INPUT) {
				if (frame.payload.length > MAX_INPUT_FRAME_PAYLOAD) return;
				if (currentChannel) sendTerminalInput(deviceId, currentChannel, frame.payload);
				else holdInput(frame.payload);
			} else if (frame.kind === BIN_TERM_ACK && currentChannel) {
				// Never further than what was sent: the window is what bounds the output.
				sendTerminalAck(deviceId, currentChannel, Math.min(frame.offset, sentOffset));
			}
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString());
		} catch {
			return;
		}
		const message = terminalClientMessage.safeParse(parsed);
		if (!message.success) return;
		const { cols, rows, claim } = message.data;
		void link
			.terminalResize({ terminalId, cols, rows, ...(claim !== undefined ? { claim } : {}) })
			.catch(() => {
				/* the terminal may already be gone; the notice/exit path covers it */
			});
	});

	function teardown(): void {
		if (closed) return;
		closed = true;
		heldInput = null;
		clearInterval(pingInterval);
		clearInterval(recheckInterval);
		if (lifetime) clearTimeout(lifetime);
		release();
		offSignInEnded?.();
		unsubscribeConnection();
		// Best effort, and only worth trying here: the browser tab is going
		// away on its own (close, navigate, crash) while the machine is very
		// likely still connected, so this is the one teardown path where a
		// real `terminal.detach` releases the machine-side viewer promptly
		// rather than leaving it to whatever reaps stale viewers there. The
		// other paths that tear down an attach (a machine reconnect, or the
		// machine going offline) have no live connection worth detaching on.
		if (currentChannel) {
			link.terminalDetach({ terminalId, channel: currentChannel }).catch(() => {
				/* the machine may already be gone; nothing to clean up then */
			});
		}
		teardownAttach?.();
		teardownAttach = null;
	}

	ws.on("close", teardown);
	ws.on("error", (err) => {
		logger.warn({ err }, "terminal ws: socket error");
	});

	void attachToMachine(initialFrom);
}
