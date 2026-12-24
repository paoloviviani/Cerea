/**
 * Live dictation's server half: `GET ${base}/api/transcribe/live`, a WebSocket
 * the browser opens from the composer (ADR 0146).
 *
 * Like the machine link and the terminal it is a raw `http.Server` upgrade below
 * SvelteKit, so hooks never run: every check here stands alone. The session
 * cookie is the credential (same origin, the same `authenticateRequest` the
 * hooks use); the gateway is then dialled with that user's own token, the one
 * `/api/transcribe` sends to `/v1/audio/transcriptions`, so metering, groups
 * and bill-to are theirs.
 *
 * What it relays is the OpenAI Realtime transcription contract, narrowed: the
 * browser may send `input_audio_buffer.append|commit|clear` and nothing else (the
 * proxy writes the one `session.update` itself, with the model it resolved), and
 * the gateway's events come back untouched. Audio is never stored or logged;
 * only metadata (sizes, counts, durations, close codes) is.
 */
import { gatewayRequestHeaders } from "#lib/server/gatewayFetch.ts";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

type RawData = Buffer | string;
import { base } from "#lib/utils/base.ts";
import { authenticateRequest } from "#lib/server/auth.ts";
import { recorderAllowed } from "#lib/server/dictation.ts";
import { resolveLiveTranscriptionModel } from "#lib/server/transcription.ts";
import { logger } from "#lib/server/logger.ts";
import {
	LIVE_BYTES_PER_SECOND,
	LIVE_CLIENT_EVENTS,
	LIVE_MAX_FRAME_BYTES,
	LIVE_MAX_SESSION_MS,
	LIVE_TRANSCRIBE_PATH,
} from "#lib/types/liveTranscription.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/** Audio the browser may be ahead of real time by, and how fast it may stream on average. */
const BURST_SECONDS = 6;
const RATE_FACTOR = 1.5;
/** Frames a second: a worklet sends a few per second; this is a flood guard. */
const MAX_FRAMES_PER_SECOND = 40;
const UPSTREAM_OPEN_TIMEOUT_MS = 10_000;

const REASONS: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	409: "Conflict",
	503: "Service Unavailable",
};

function writeHttpRejection(socket: Duplex, status: number, message: string): void {
	socket.write(
		`HTTP/1.1 ${status} ${REASONS[status] ?? "Error"}\r\n` +
			"Connection: close\r\n" +
			"Content-Type: text/plain\r\n" +
			`Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`
	);
	socket.destroy();
}

/** The Cookie header as the slice of `Cookies` that `authenticateRequest` reads. */
function cookieReader(header: string | undefined) {
	const jar = new Map<string, string>();
	for (const part of (header ?? "").split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		const name = part.slice(0, eq).trim();
		if (!name || jar.has(name)) continue;
		try {
			jar.set(name, decodeURIComponent(part.slice(eq + 1).trim()));
		} catch {
			jar.set(name, part.slice(eq + 1).trim());
		}
	}
	return { get: (name: string) => jar.get(name) } as unknown as Parameters<
		typeof authenticateRequest
	>[0];
}

/** Same origin only (a cross-site page must not spend the visitor's cookie on a socket). */
function originAllowed(req: IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (!origin) return false;
	let allowed: string | null = null;
	if (appConfig.PUBLIC_ORIGIN) {
		try {
			allowed = new URL(appConfig.PUBLIC_ORIGIN).origin;
		} catch {
			return false;
		}
	}
	if (allowed) return origin === allowed;
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

/**
 * `https://gateway/v1` -> `wss://gateway/v1/realtime?intent=transcription&model=<model>`. The model is
 * required: the gateway decides access and quota on it before it accepts the socket.
 */
function upstreamUrl(model: string): string | null {
	const root = appConfig.OPENAI_BASE_URL?.trim().replace(/\/+$/, "");
	if (!root) return null;
	return `${root.replace(/^http/i, "ws")}/realtime?intent=transcription&model=${encodeURIComponent(model)}`;
}

const wss = new WebSocketServer({ noServer: true, maxPayload: LIVE_MAX_FRAME_BYTES });

/** A close code a peer may be sent (1005/1006 are reserved and cannot be). */
function sendableCode(code: number | undefined): number {
	if (code === undefined || code === 1005 || code === 1006 || code === 1015) return 1000;
	if (code < 1000 || code >= 5000) return 1011;
	return code;
}

export async function handleLiveTranscriptionUpgrade(
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer
): Promise<void> {
	// A client that resets while the checks below are awaited must not become an unhandled 'error'.
	socket.on("error", () => socket.destroy());
	const url = new URL(req.url ?? "/", "http://internal");
	if (url.pathname !== `${base}${LIVE_TRANSCRIBE_PATH}`) {
		socket.destroy();
		return;
	}
	if (!originAllowed(req)) {
		logger.warn({ origin: req.headers.origin }, "live transcription: origin refused");
		writeHttpRejection(socket, 403, "Origin not allowed.");
		return;
	}

	const auth = await authenticateRequest(
		cookieReader(req.headers.cookie),
		new URL(`${appConfig.PUBLIC_ORIGIN || "http://internal"}${req.url ?? "/"}`)
	).catch((err) => {
		logger.warn({ err }, "live transcription: auth check failed");
		return null;
	});
	if (!auth) {
		writeHttpRejection(socket, 503, "Could not check your sign-in.");
		return;
	}
	if (auth.gatewayUnavailable || auth.unverified) {
		writeHttpRejection(socket, 503, "The service is unavailable right now.");
		return;
	}
	if (!auth.user || !auth.token) {
		writeHttpRejection(socket, 401, "Authentication required.");
		return;
	}
	if (!recorderAllowed()) {
		writeHttpRejection(socket, 403, "Dictation by a transcription model is not turned on.");
		return;
	}
	const model = await resolveLiveTranscriptionModel(auth.token).catch(() => null);
	const target = model ? upstreamUrl(model) : null;
	if (!target || !model) {
		// The composer falls back to recording a file when this is the answer.
		writeHttpRejection(socket, 409, "The transcription model has no live mode.");
		return;
	}

	const language = url.searchParams.get("language")?.trim().slice(0, 16) || undefined;
	const opts: RelayOptions = {
		target,
		token: auth.token,
		model,
		language,
		userId: String(auth.user._id),
	};

	// The gateway is dialled first and the browser's upgrade completes only once it is open: a
	// refusal (quota, groups, no live mode behind the model) is then a plain HTTP answer the
	// composer reads as "record a file instead", never a socket that opens and dies.
	const upstream = new WebSocket(opts.target, {
		headers: { Authorization: `Bearer ${opts.token}`, ...gatewayRequestHeaders() },
		maxPayload: 1024 * 1024,
		handshakeTimeout: UPSTREAM_OPEN_TIMEOUT_MS,
	});
	let settled = false;
	const refuse = (status: number, message: string) => {
		if (settled) return;
		settled = true;
		upstream.terminate();
		writeHttpRejection(socket, status, message);
	};
	socket.on("close", () => {
		if (!settled) {
			settled = true;
			upstream.terminate();
		}
	});
	upstream.once("error", (err) => {
		logger.warn({ message: err.message, userId: opts.userId }, "live transcription: no gateway");
		refuse(503, "The live transcription service could not be reached.");
	});
	upstream.once("unexpected-response", (_req, res) => {
		logger.warn({ status: res.statusCode, userId: opts.userId }, "live transcription: refused");
		// Whatever the gateway refuses with before it accepts (401, 400, 403, 404, 409, 429) the
		// composer treats as "record a file instead"; too many sessions is told apart as busy.
		if (res.statusCode === 429) refuse(429, "Live transcription is busy.");
		else refuse(409, "The live transcription service refused this.");
	});
	upstream.once("open", () => {
		if (settled) return;
		settled = true;
		wss.handleUpgrade(req, socket, head, (client) => relay(client, upstream, opts));
	});
}

interface RelayOptions {
	target: string;
	token: string;
	model: string;
	language: string | undefined;
	userId: string;
}

function relay(client: WebSocket, upstream: WebSocket, opts: RelayOptions): void {
	const started = Date.now();
	let audioBytes = 0;
	let frames = 0;
	let dropped = 0;
	let finished = false;

	// A token bucket on decoded audio bytes, and a per-second frame count.
	let credit = BURST_SECONDS * LIVE_BYTES_PER_SECOND;
	let creditAt = Date.now();
	let windowStart = Date.now();
	let windowFrames = 0;

	const cap = setTimeout(() => end(1000, "session time limit"), LIVE_MAX_SESSION_MS);

	function end(code: number, reason: string, notify?: string): void {
		if (finished) return;
		finished = true;
		clearTimeout(cap);
		if (notify && client.readyState === WebSocket.OPEN) {
			try {
				client.send(JSON.stringify({ type: "error", error: { message: notify } }));
			} catch {
				/* going away */
			}
		}
		const safe = sendableCode(code);
		// Reasons are fixed strings of ours, never the peer's text.
		for (const ws of [client, upstream]) {
			try {
				if (ws.readyState === WebSocket.OPEN) ws.close(safe, reason);
				else if (ws.readyState === 0) ws.terminate();
			} catch {
				ws.terminate();
			}
		}
		// Neither side may linger if the other's close handshake stalls.
		setTimeout(() => {
			client.terminate();
			upstream.terminate();
		}, 2000).unref();
		logger.info(
			{
				userId: opts.userId,
				model: opts.model,
				code: safe,
				reason,
				audioBytes,
				frames,
				dropped,
				durationMs: Date.now() - started,
			},
			"live transcription: closed"
		);
	}

	upstream.send(
		JSON.stringify({
			type: "session.update",
			session: {
				input_audio_format: "pcm16",
				input_audio_transcription: {
					model: opts.model,
					...(opts.language ? { language: opts.language } : {}),
				},
				// The composer commits on Stop; no server-side turn detection.
				turn_detection: null,
			},
		})
	);

	upstream.on("message", (data: RawData, isBinary: boolean) => {
		if (finished || client.readyState !== WebSocket.OPEN) return;
		client.send(isBinary ? data : data.toString());
	});
	upstream.on("close", (code) => end(code, "gateway closed"));
	upstream.on("error", (err) => {
		logger.warn({ message: err.message, userId: opts.userId }, "live transcription: gateway error");
		end(1011, "gateway error", "The live transcription service stopped.");
	});

	client.on("message", (data: RawData, isBinary: boolean) => {
		if (finished) return;
		if (isBinary) {
			end(1003, "text frames only");
			return;
		}
		const now = Date.now();
		if (now - windowStart >= 1000) {
			windowStart = now;
			windowFrames = 0;
		}
		if (++windowFrames > MAX_FRAMES_PER_SECOND) {
			end(1008, "too many frames", "Audio is arriving too fast.");
			return;
		}
		const text = data.toString();
		let event: { type?: unknown; audio?: unknown };
		try {
			event = JSON.parse(text);
		} catch {
			dropped++;
			return;
		}
		if (!LIVE_CLIENT_EVENTS.includes(event.type as (typeof LIVE_CLIENT_EVENTS)[number])) {
			dropped++;
			return;
		}
		if (event.type === "input_audio_buffer.append") {
			if (typeof event.audio !== "string") {
				dropped++;
				return;
			}
			const bytes = Math.floor((event.audio.length * 3) / 4);
			credit = Math.min(
				BURST_SECONDS * LIVE_BYTES_PER_SECOND,
				credit + ((now - creditAt) / 1000) * LIVE_BYTES_PER_SECOND * RATE_FACTOR
			);
			creditAt = now;
			if (bytes > credit) {
				end(1008, "audio too fast", "Audio is arriving faster than it is spoken.");
				return;
			}
			credit -= bytes;
			audioBytes += bytes;
		}
		frames++;
		upstream.send(text);
	});
	client.on("close", (code) => end(code, "browser closed"));
	client.on("error", () => end(1011, "browser error"));
}
