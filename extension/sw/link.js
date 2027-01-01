/**
 * The link to Cerea (PROTOCOL.md §10.9): connect, hello, welcome, keepalive, reconnect.
 */

import { AuthError } from "./auth.js";

export const BROWSER_PIPE_VERSION = 1;
const SUBPROTOCOL = "pystino-machine.v1";
/** The reason of a 4000 that is a real refusal of our `connect` (§10.9). */
export const UNSUPPORTED_CONNECT = "unsupported connect frame";
/** The reason of a 4000 for a `hello` that did not arrive in time: a slow line, not a refusal. */
const LATE_HELLO = "expected a hello frame";
export const PING_MS = 20_000;
export const SILENCE_MS = 60_000;
const HANDSHAKE_MS = 15_000;
/** A connection that lasted this long starts the next wait from one second again. */
const STABLE_MS = 60_000;

/**
 * @typedef {"off" | "connecting" | "online" | "waiting" | "update" | "replaced" | "not_allowed" | "removed"} LinkState
 *
 * @typedef {object} LinkDeps
 * @property {string} url
 * @property {import("./auth.js").Auth} auth
 * @property {() => Promise<{ name: string, hello: Record<string, unknown> }>} describe
 * @property {(state: LinkState, detail?: string) => void} onState
 * @property {(frame: any) => void} onBrowserFrame
 * @property {() => void} onDown the connection is gone: every session ends
 * @property {(reason: string, removed?: boolean) => void} onRevoked `removed`: Cerea refused
 *   this machine (4403), not only the sign-in
 * @property {any} [WebSocket]
 * @property {() => number} [random]
 * @property {typeof setTimeout} [setTimeout]
 * @property {typeof clearTimeout} [clearTimeout]
 * @property {() => number} [now]
 */

/** @param {number} attempt @param {() => number} random ms: 1 s doubling to 30 s, with jitter */
export function backoffMs(attempt, random) {
	const base = Math.min(30_000, 1000 * 2 ** attempt);
	return Math.round(base / 2 + (base / 2) * random());
}

export class Link {
	/** @param {LinkDeps} deps */
	constructor(deps) {
		this.deps = deps;
		this.Socket = deps.WebSocket ?? globalThis.WebSocket;
		this.random = deps.random ?? Math.random;
		this.later = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
		this.cancel = deps.clearTimeout ?? ((id) => clearTimeout(id));
		this.now = deps.now ?? (() => Date.now());
		/** @type {LinkState} */
		this.state = "off";
		/** @type {any} */
		this.socket = null;
		this.connecting = false;
		this.stopped = true;
		this.attempt = 0;
		this.refused = 0;
		/** @type {any} */
		this.timers = {};
		/** @type {string | undefined} */
		this.sentToken = undefined;
		this.upSince = 0;
		/** Cerea accepted this connection's `connect`. */
		this.connected = false;
	}

	/** Connects, and keeps the link up until `stop()`. */
	start() {
		if (!this.stopped && (this.socket || this.connecting || this.timers.retry)) return;
		this.stopped = false;
		this.attempt = 0;
		void this.#connect();
	}

	/** What a pending retry waits for has happened: connect now. */
	retryNow() {
		if (this.stopped) return;
		// Refusals counted while the token could not be renewed say nothing about the next one.
		this.refused = 0;
		if (!this.timers.retry) return;
		this.cancel(this.timers.retry);
		delete this.timers.retry;
		this.attempt = 0;
		void this.#connect();
	}

	stop() {
		this.stopped = true;
		this.#drop();
		this.#set("off");
	}

	/** True when a reconnect should be attempted by the periodic wake-up. */
	get idle() {
		return !this.stopped && !this.socket && !this.connecting && !this.timers.retry;
	}

	/** @param {LinkState} state @param {string} [detail] */
	#set(state, detail) {
		this.state = state;
		this.deps.onState(state, detail);
	}

	/** @param {Record<string, unknown>} frame */
	send(frame) {
		if (this.socket?.readyState === 1 && this.state === "online") {
			this.socket.send(JSON.stringify(frame));
			return true;
		}
		return false;
	}

	/** A token was renewed: Cerea gets it over the open connection (§3). */
	sendAuth(/** @type {string} */ token) {
		if (this.state !== "online" || token === this.sentToken) return;
		if (this.send({ type: "auth", token })) this.sentToken = token;
	}

	async #connect({ newerThan } = /** @type {{ newerThan?: string }} */ ({})) {
		if (this.stopped || this.connecting || this.socket) return;
		this.connecting = true;
		this.#set("connecting");
		let credential;
		let described;
		try {
			credential = await this.deps.auth.token({ newerThan });
			described = await this.deps.describe();
		} catch (error) {
			this.connecting = false;
			if (!this.stopped) {
				this.#retry(error instanceof AuthError ? error.message : undefined);
			}
			return;
		}
		this.connecting = false;
		if (this.stopped) return;
		if (!credential) {
			this.stop();
			this.deps.onRevoked("Your sign-in ended. Sign in again.");
			return;
		}
		let socket;
		try {
			socket = new this.Socket(this.deps.url, [SUBPROTOCOL]);
		} catch {
			this.#retry();
			return;
		}
		this.socket = socket;
		this.upSince = 0;
		this.connected = false;
		this.timers.handshake = this.later(() => this.#fail(socket), HANDSHAKE_MS);
		this.#alive(socket);
		socket.onopen = () => {
			if (socket !== this.socket) return;
			this.sentToken = credential.accessToken;
			socket.send(
				JSON.stringify({
					type: "connect",
					token: credential.accessToken,
					machineId: credential.machineId,
					machineName: described.name,
				})
			);
		};
		socket.onmessage = (/** @type {{ data: unknown }} */ event) => {
			if (socket !== this.socket) return;
			this.#alive(socket);
			this.#frame(socket, event.data, described.hello);
		};
		socket.onclose = (/** @type {{ code: number, reason: string }} */ event) => {
			if (socket !== this.socket) return;
			this.#closed(event.code, event.reason);
		};
		socket.onerror = () => {};
	}

	/** @param {any} socket */
	#alive(socket) {
		this.cancel(this.timers.silence);
		this.timers.silence = this.later(() => this.#fail(socket), SILENCE_MS);
	}

	/** A connection that stopped answering: close it and start again. @param {any} socket */
	#fail(socket) {
		if (socket !== this.socket) return;
		this.#closed(1006, "");
	}

	/** @param {any} socket @param {unknown} data @param {Record<string, unknown>} hello */
	#frame(socket, data, hello) {
		/** @type {any} */
		let frame;
		try {
			frame = JSON.parse(String(data));
		} catch {
			return;
		}
		switch (frame?.type) {
			case "connected":
				this.connected = true;
				socket.send(JSON.stringify(hello));
				return;
			case "welcome": {
				if (frame.features?.browserPipe !== BROWSER_PIPE_VERSION) {
					const older = !((frame.features?.browserPipe ?? 0) > BROWSER_PIPE_VERSION);
					this.#giveUp(
						"update",
						older
							? "This Cerea is older than this extension. Ask your administrator to update Cerea."
							: "Update the Cerea extension to keep using it."
					);
					return;
				}
				this.cancel(this.timers.handshake);
				this.upSince = this.now();
				this.#set("online");
				this.#ping(socket);
				return;
			}
			case "browser":
				if (this.state === "online") this.deps.onBrowserFrame(frame);
				return;
			case "req":
				socket.send(
					JSON.stringify({
						type: "res",
						id: frame.id,
						ok: false,
						error: { code: "unsupported", message: "A browser does not do that." },
					})
				);
				return;
			default:
				return; // pong, status and anything newer
		}
	}

	/** @param {any} socket */
	#ping(socket) {
		this.timers.ping = this.later(() => {
			if (socket !== this.socket) return;
			socket.send(JSON.stringify({ type: "ping" }));
			this.#ping(socket);
		}, PING_MS);
	}

	/** Stops for good, until the user does something. @param {LinkState} state @param {string} [detail] */
	#giveUp(state, detail) {
		this.stopped = true;
		this.#drop();
		this.#set(state, detail);
	}

	#drop() {
		for (const key of Object.keys(this.timers)) {
			this.cancel(this.timers[key]);
			delete this.timers[key];
		}
		const socket = this.socket;
		this.socket = null;
		this.connecting = false;
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = null;
			try {
				socket.close(1000);
			} catch {
				// already closed
			}
			this.deps.onDown();
		}
	}

	/** @param {number} code @param {string} reason */
	#closed(code, reason) {
		const stable = this.upSince > 0 && this.now() - this.upSince >= STABLE_MS;
		if (stable) {
			this.attempt = 0;
			this.refused = 0;
		}
		const token = this.sentToken;
		this.#drop();
		if (this.stopped) return;
		switch (code) {
			case 4401:
				if (++this.refused <= 3) {
					void this.#connect({ newerThan: token });
					return;
				}
				this.#retry("Cerea did not accept the sign-in.");
				return;
			case 4403:
				this.#giveUp("removed", reason);
				this.deps.onRevoked(
					"Cerea removed this browser or does not know your account. Sign in to Cerea, then sign in here again.",
					true
				);
				return;
			case 4404:
				this.#retry(
					"Your account may not connect a browser to this Cerea. Ask your administrator.",
					"not_allowed"
				);
				return;
			case 4409:
				this.#giveUp("replaced", "This browser was connected from somewhere else.");
				return;
			case 4000:
				// Before `connected`, only a refusal of the frame itself is about versions; a
				// frame that came late, on a slow line or a busy server, is tried again.
				if (reason === LATE_HELLO || (!this.connected && reason !== UNSUPPORTED_CONNECT)) {
					this.#retry();
					return;
				}
				this.#giveUp(
					"update",
					"Update the Cerea extension, or ask your administrator to update Cerea."
				);
				return;
			default:
				this.#retry();
		}
	}

	/** @param {string} [detail] @param {LinkState} [state] */
	#retry(detail, state = "waiting") {
		this.cancel(this.timers.retry);
		this.#set(state, detail);
		const delay = backoffMs(this.attempt++, this.random);
		this.timers.retry = this.later(() => {
			delete this.timers.retry;
			void this.#connect();
		}, delay);
	}
}
