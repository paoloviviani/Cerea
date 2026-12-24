/**
 * The one server-sent-events writer. Four endpoints stream SSE (the turn
 * tail, the generation liveness feed, the code agent's timeline, the file
 * explorer's change feed) and each used to hand-format its frames and keep
 * its own heartbeat, lifetime cap and abort handling. They share this now:
 * frame an event, send a heartbeat comment, cap the connection's life, close
 * once whatever ends it (abort, lifetime, a failed write, the caller).
 *
 * `sseResponse(request.signal, run, options)` builds the Response. `run`
 * gets an {@link SseWriter}. Two shapes:
 *
 * - a loop: `run` returns a promise; the stream closes when it settles
 *   (`closeOnReturn`, the default), and a write to a dead connection never
 *   throws — it closes the writer, so a loop only needs to test `sse.closed`;
 * - a subscription: `run` sets up listeners and returns; pass
 *   `closeOnReturn: false`, and register their teardown with `sse.onClose`.
 */

import { onExit } from "#lib/server/exitHandler.ts";
import { logger } from "#lib/server/logger.ts";
import { wellFormedJson } from "#lib/server/wellFormedJson.ts";

export interface SseFrame {
	/** `event:` name. Omitted, the client sees the default `message` event. */
	event?: string;
	/** `id:` — EventSource echoes it back as `Last-Event-ID` on reconnect. */
	id?: string | number;
	/** The payload, JSON-encoded (a string too, so the client's `JSON.parse` always works). */
	data?: unknown;
	/**
	 * Send a string `data` as it is, one `data:` line per line of it (the client
	 * joins them back with `\n`). For a non-JSON payload only; no endpoint needs
	 * it today.
	 */
	raw?: boolean;
	/** Write half a surrogate pair standing alone as U+FFFD (`wellFormedJson.ts`). */
	wellFormed?: boolean;
}

/** An SSE field value may not hold a line break: it would end the field. */
function oneLine(value: string): string {
	return value.replace(/[\r\n]+/g, " ");
}

/**
 * One frame, in the order EventSource clients expect: `id`, `event`, `data`,
 * then a blank line. `data` is always JSON (a string becomes a JSON string),
 * which never holds a raw line break; only `raw: true` sends a string as given,
 * one `data:` line per line of it.
 */
export function sseFrame({ event, id, data, raw, wellFormed }: SseFrame): string {
	let out = "";
	if (id !== undefined) out += `id: ${oneLine(String(id))}\n`;
	if (event !== undefined) out += `event: ${oneLine(event)}\n`;
	if (data !== undefined) {
		let text = raw === true && typeof data === "string" ? data : (JSON.stringify(data) ?? "null");
		if (wellFormed) text = wellFormedJson(text);
		for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
	}
	return `${out}\n`;
}

/** A comment line: ignored by EventSource, it keeps proxies from timing the connection out. */
export function sseComment(text: string): string {
	return `: ${oneLine(text)}\n\n`;
}

export interface SseOptions {
	/** Close the connection after this long; the client reconnects. */
	lifetimeMs: number;
	/** `Cache-Control` of the response. Default `no-cache, no-transform`. */
	cacheControl?: string;
	/**
	 * A heartbeat comment whenever nothing was written for `afterMs`, checked
	 * every `checkEveryMs` (default 1 s). Omit it where the endpoint sends its
	 * own heartbeats (`sse.heartbeat()`).
	 */
	idleHeartbeat?: { afterMs: number; checkEveryMs?: number };
	/**
	 * `send` writes strings that strict JSON readers take. Not for a stream whose reader joins the
	 * pieces of a text cut between a pair's halves, which this would replace.
	 */
	wellFormed?: boolean;
	/** Close when `run` settles. Default true; false for a listener-driven stream. */
	closeOnReturn?: boolean;
}

export interface SseWriter {
	readonly signal: AbortSignal;
	/** True once the stream has been closed, by whatever. */
	readonly closed: boolean;
	/** True while more is queued than the reader has taken: hold back what a later frame replaces. */
	readonly behind: boolean;
	/** Run `fn` once, when the reader has caught up. Never runs on a closed stream. */
	onDrain(fn: () => void): void;
	/**
	 * Write one frame, `data` as JSON (`undefined` is sent as `null`). Never
	 * throws: a dead connection closes the writer.
	 */
	send(event: string, data: unknown, id?: string | number): void;
	/** Write a frame as described (no `event:` name, or `raw` data). */
	sendFrame(frame: SseFrame): void;
	/** Write a comment line. */
	comment(text: string): void;
	/** `: heartbeat`. */
	heartbeat(): void;
	/** Resolves after `ms`, or at once when the stream closes. Never leaves a listener behind. */
	sleep(ms: number): Promise<void>;
	/** A timer cleared when the stream closes. Returns its canceller. */
	timeout(ms: number, fn: () => void): () => void;
	/** Run `fn` once, when the stream closes. Runs at once if it already has. */
	onClose(fn: () => void): void;
	/** Close the stream. Idempotent. */
	close(): void;
}

export const SSE_DEFAULT_CACHE_CONTROL = "no-cache, no-transform";

/** More than this queued and the reader is behind. */
export const SSE_BEHIND_BYTES = 64 * 1024;
/**
 * More than this queued and the stream is dropped, so that a reader that stopped cannot make the
 * server hold its frames without end: the client reconnects from the last event it got. Meant to be
 * well above what a long reply replays (its log is one document per event, so nothing else bounds
 * it), so that a slow reader still finishes.
 */
export const SSE_MAX_QUEUED_BYTES = 32 * 1024 * 1024;

/** The longest delay `setTimeout` accepts; larger values fire at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export function sseResponse(
	signal: AbortSignal,
	run: (sse: SseWriter) => void | Promise<void>,
	options: SseOptions
): Response {
	const encoder = new TextEncoder();
	let closeStream: () => void = () => undefined;
	const drained = new Set<() => void>();
	const source: UnderlyingDefaultSource<Uint8Array> = {
		start(controller) {
			let closed = false;
			let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
			let lastWrite = Date.now();
			const closers: Array<() => void> = [];
			const timers = new Set<ReturnType<typeof setTimeout>>();
			const waiters = new Set<() => void>();

			const close = () => {
				if (closed) return;
				closed = true;
				signal.removeEventListener("abort", close);
				for (const t of timers) clearTimeout(t);
				timers.clear();
				clearInterval(heartbeatTimer);
				drained.clear();
				for (const w of [...waiters]) w();
				for (const fn of closers.splice(0)) {
					try {
						fn();
					} catch {
						// a teardown must not stop the others
					}
				}
				try {
					controller.close();
				} catch {
					// already closed
				}
			};

			closeStream = close;

			const queued = () => SSE_BEHIND_BYTES - (controller.desiredSize ?? SSE_BEHIND_BYTES);

			// The frame is built inside the try: a payload that cannot be encoded (a
			// BigInt, a cycle) closes the stream instead of throwing into an emitter.
			const write = (frame: () => string) => {
				if (closed) return;
				try {
					// Checked before the frame: one large frame on an empty queue always goes.
					if (queued() > SSE_MAX_QUEUED_BYTES) {
						logger.warn({}, "SSE reader fell too far behind; dropping the stream");
						// An error, not a close: it also throws away what is queued.
						controller.error(new Error("The reader fell too far behind."));
						close();
						return;
					}
					controller.enqueue(encoder.encode(frame()));
					lastWrite = Date.now();
				} catch (err) {
					logger.warn(err, "SSE write failed; closing the stream");
					close();
				}
			};

			const writer: SseWriter = {
				signal,
				get closed() {
					return closed;
				},
				get behind() {
					return !closed && queued() >= SSE_BEHIND_BYTES;
				},
				onDrain: (fn) => {
					if (closed) return;
					if (writer.behind) drained.add(fn);
					else queueMicrotask(fn);
				},
				send: (event, data, id) =>
					write(() => sseFrame({ event, data: data ?? null, id, wellFormed: options.wellFormed })),
				sendFrame: (frame) => write(() => sseFrame(frame)),
				comment: (text) => write(() => sseComment(text)),
				heartbeat: () => write(() => sseComment("heartbeat")),
				sleep: (ms) =>
					new Promise<void>((resolve) => {
						if (closed) return resolve();
						const done = () => {
							clearTimeout(t);
							waiters.delete(done);
							resolve();
						};
						const t = setTimeout(done, ms);
						waiters.add(done);
					}),
				timeout: (ms, fn) => {
					if (closed) return () => undefined;
					const t = setTimeout(
						() => {
							timers.delete(t);
							fn();
						},
						Math.min(MAX_TIMER_MS, Math.max(0, ms))
					);
					timers.add(t);
					return () => {
						clearTimeout(t);
						timers.delete(t);
					};
				},
				onClose: (fn) => {
					if (closed) fn();
					else closers.push(fn);
				},
				close,
			};

			// A stream left open would hold the stopping server until its drain deadline.
			closers.push(onExit(close, { last: true }));

			const idle = options.idleHeartbeat;
			if (idle) {
				heartbeatTimer = setInterval(() => {
					if (!closed && Date.now() - lastWrite >= idle.afterMs) writer.heartbeat();
				}, idle.checkEveryMs ?? 1000);
			}
			writer.timeout(options.lifetimeMs, close);

			// Already aborted: `run` still goes (an endpoint may hold a subscription its
			// `onClose` must release), on a writer that is closed.
			if (signal.aborted) close();
			else signal.addEventListener("abort", close, { once: true });

			let result: void | Promise<void>;
			try {
				result = run(writer);
			} catch (err) {
				close();
				throw err;
			}
			if (options.closeOnReturn === false) {
				// A rejecting run is not an unhandled rejection: log it and close.
				if (result instanceof Promise) {
					result.catch((err) => {
						logger.error(err, "SSE run rejected");
						close();
					});
				}
				return;
			}
			// A loop's own errors are its to handle; whatever escapes still closes the stream.
			// Not returned: `pull` is not called before `start` settles.
			void Promise.resolve(result).then(close, close);
		},
		pull() {
			for (const fn of [...drained]) {
				drained.delete(fn);
				fn();
			}
		},
		// The consumer went away (a proxy dropped it, the runtime cancelled the body).
		cancel() {
			closeStream();
		},
	};
	const stream = new ReadableStream(
		source,
		new ByteLengthQueuingStrategy({ highWaterMark: SSE_BEHIND_BYTES })
	);

	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": options.cacheControl ?? SSE_DEFAULT_CACHE_CONTROL,
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		},
	});
}
