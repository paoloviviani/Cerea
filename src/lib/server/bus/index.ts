/**
 * The event bus (ADR 0160): doorbells between chat processes.
 *
 * A doorbell says "look now": it carries nothing a reader needs for
 * correctness. What must be shared but never travel on the bus (a reply's drafts) is kept in
 * short-lived keys beside it (`keys`). Mongo stays the record and the replay source, and every reader
 * keeps a safety poll, so a lost doorbell costs latency and never an event.
 *
 * Two modes behind one interface:
 *  - in-process (`CHAT_VALKEY_URL` unset, or Valkey down): a doorbell rings the
 *    subscribers of this process only. Callers poll at today's intervals.
 *  - Valkey up: a doorbell also goes over Valkey pub/sub to the other processes.
 *    Callers lengthen their safety poll (see {@link pollInterval}).
 *
 * Nothing here throws into a caller: a publish that cannot be sent is dropped, a
 * connection that fails is retried with backoff and logged once per outage.
 */

import { randomUUID } from "#lib/utils/randomUuid.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { logger } from "#lib/server/logger.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { createValkeyTransport } from "./valkeyTransport";

/** What the bus needs from a pub/sub connection. Valkey in production, a fake in specs. */
export interface Transport {
	/** True while the subscriber connection can receive. */
	isUp(): boolean;
	/** Send a message. Rejects when the connection is down; the bus drops it. */
	publish(channel: string, message: string): Promise<unknown>;
	/** Idempotent. The bus repeats it for every channel each time the transport comes up. */
	subscribe(channel: string): Promise<unknown>;
	unsubscribe(channel: string): Promise<unknown>;
	/** Short-lived values beside the doorbells: one hash per key, which `ttlMs` expires. */
	hashSet(key: string, field: string, value: string, ttlMs: number): Promise<unknown>;
	hashGetAll(key: string): Promise<Record<string, string>>;
	/** Without fields, the whole key. */
	hashDelete(key: string, fields?: string[]): Promise<unknown>;
	onMessage(handler: (channel: string, message: string) => void): void;
	/** The connection became usable (first connect or reconnect), or stopped being. */
	onState(handler: (up: boolean) => void): void;
	close(): Promise<void> | void;
}

/**
 * Called on a doorbell, and also whenever the bus goes up or down: "look again
 * now", so a reader drains once after a reconnect and drops to the short poll the
 * moment the connection is lost. A spurious call costs one read. `state` tells those
 * calls from a doorbell, for a listener to whom a spurious one costs more.
 */
export type Listener = (state?: "up" | "down") => void;

export type BusStatus = "unconfigured" | "down" | "up";

/** Safety-poll intervals (ADR 0160, Decision 5): code constants, not settings. */
export const POLL_MS = {
	abort: { up: 5_000, down: 500 },
	turnTail: { up: 2_000, down: 250 },
	liveFeed: { up: 10_000, down: 2_000 },
} as const;

const PREFIX = "cerea:bus:";

export class Bus {
	private readonly listeners = new Map<string, Set<Listener>>();
	private readonly id = randomUUID();
	private up = false;

	constructor(private readonly transport: Transport | null) {
		transport?.onMessage((channel, sender) => {
			if (sender === this.id || !channel.startsWith(PREFIX)) return;
			this.ring(channel.slice(PREFIX.length));
		});
		transport?.onState((up) => {
			if (up === this.up && !up) return;
			if (!up) {
				this.up = false;
				for (const set of this.listeners.values()) this.call(set, "down");
				return;
			}
			// Up means the subscriptions are live again: say so once they are, so a reader that
			// lengthens its poll on "up" does not do it before a doorbell can reach it.
			const markUp = () => {
				if (this.up || !this.transport?.isUp()) return;
				this.up = true;
				for (const set of this.listeners.values()) this.call(set, "up");
			};
			if (this.listeners.size === 0) return markUp();
			void Promise.allSettled([...this.listeners.keys()].map((c) => this.wire(c))).then(markUp);
		});
	}

	/** Valkey is connected and the subscriptions are live. */
	isUp(): boolean {
		return this.up;
	}

	/** Where to keep short-lived shared values, or null while Valkey cannot be used. */
	keys(): Pick<Transport, "hashSet" | "hashGetAll" | "hashDelete"> | null {
		return this.up ? this.transport : null;
	}

	status(): BusStatus {
		return this.transport ? (this.up ? "up" : "down") : "unconfigured";
	}

	/** Ring a doorbell: this process's subscribers at once, the other processes through Valkey. */
	publish(channel: string): void {
		this.ring(channel);
		if (!this.transport || !this.up) return;
		try {
			this.transport.publish(PREFIX + channel, this.id).catch(() => undefined);
		} catch {
			// dropped: the safety poll covers it
		}
	}

	/** Listen to a doorbell. Returns the unsubscribe function. */
	subscribe(channel: string, listener: Listener): () => void {
		let set = this.listeners.get(channel);
		if (!set) {
			set = new Set();
			this.listeners.set(channel, set);
			void this.wire(channel);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(channel);
			if (!current?.delete(listener) || current.size > 0) return;
			this.listeners.delete(channel);
			this.transport?.unsubscribe(PREFIX + channel).catch(() => undefined);
		};
	}

	async close(): Promise<void> {
		try {
			await this.transport?.close();
		} catch {
			// closing a broken connection
		}
	}

	private async wire(channel: string): Promise<void> {
		try {
			await this.transport?.subscribe(PREFIX + channel);
		} catch {
			// retried when the transport next comes up; the safety poll covers the gap
		}
	}

	private ring(channel: string): void {
		const set = this.listeners.get(channel);
		if (set) this.call(set);
	}

	private call(set: Set<Listener>, state?: "up" | "down"): void {
		for (const listener of [...set]) {
			try {
				if (state) listener(state);
				else listener();
			} catch (err) {
				logger.error(err, "[bus] a doorbell listener threw");
			}
		}
	}
}

let instance: Bus | undefined;

/** The process's bus: connects when `CHAT_VALKEY_URL` is set, in-process otherwise. */
export function getBus(): Bus {
	if (!instance) {
		const url = appConfig.CHAT_VALKEY_URL;
		let transport: Transport | null = null;
		if (url) {
			try {
				transport = createValkeyTransport(url);
			} catch (err) {
				logger.error(err, "[bus] CHAT_VALKEY_URL is not usable; running without Valkey");
			}
		}
		instance = new Bus(transport);
		const made = instance;
		onExit(() => made.close());
	}
	return instance;
}

/** Specs: use this bus (or, with undefined, build a fresh one on the next call). */
export function setBusForTests(bus: Bus | undefined): void {
	instance = bus;
}

/** The safety-poll interval for a site, given whether Valkey is up right now. */
export function pollInterval(site: keyof typeof POLL_MS, bus: Bus = getBus()): number {
	return bus.isUp() ? POLL_MS[site].up : POLL_MS[site].down;
}

/** The part of an SSE writer {@link doorbellWaiter} uses. */
interface Closable {
	readonly closed: boolean;
	timeout(ms: number, fn: () => void): () => void;
	onClose(fn: () => void): void;
}

/**
 * A sleep that a doorbell cuts short, for an SSE loop. `wait(ms)` resolves when
 * the doorbell rings (also if it rang since the last wait), when `ms` has passed
 * (the safety poll), or when the stream closes. The subscription ends with the stream.
 */
export function doorbellWaiter(
	channels: string | string[],
	stream: Closable,
	bus: Bus = getBus()
): { wait(ms: number | (() => number)): Promise<void> } {
	let rung = false;
	let wake: (() => void) | undefined;
	const offs = [channels].flat().map((channel) =>
		bus.subscribe(channel, () => {
			rung = true;
			wake?.();
		})
	);
	stream.onClose(() => {
		for (const off of offs) off();
		wake?.();
	});
	return {
		wait(ms) {
			if (rung || stream.closed) {
				rung = false;
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => {
				let cancel: () => void = () => undefined;
				const done = () => {
					cancel();
					wake = undefined;
					rung = false;
					resolve();
				};
				wake = done;
				// The interval is read now, and the bus wakes the waiter when it changes.
				cancel = stream.timeout(typeof ms === "function" ? ms() : ms, done);
			});
		},
	};
}
