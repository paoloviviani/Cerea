import { Redis, type RedisOptions } from "ioredis";
import { logger } from "#lib/server/logger.ts";
import type { Transport } from "./index";

/** Reconnect delay: 100 ms doubling to 5 s, with jitter so replicas do not reconnect in step. */
export function backoffMs(attempt: number): number {
	const base = Math.min(5_000, 100 * 2 ** Math.min(attempt - 1, 6));
	return Math.round(base * (0.75 + Math.random() * 0.5));
}

const common: RedisOptions = {
	retryStrategy: backoffMs,
	connectTimeout: 2_000,
	// A command that cannot be sent now is not worth waiting for: the safety poll covers it.
	maxRetriesPerRequest: 1,
};

/** How often an idle subscriber connection is probed, and how long a probe may take. */
const PING_EVERY_MS = 15_000;
const PING_TIMEOUT_MS = 2_000;

/** Two connections to Valkey (a connection in subscribe mode can do nothing else). */
export function createValkeyTransport(url: string): Transport {
	// The Bus owns re-wiring: on every "up" it subscribes the channels it still has listeners for.
	// ioredis's own resubscribe would also revive a channel unsubscribed during an outage.
	const sub = new Redis(url, { ...common, lazyConnect: false, autoResubscribe: false });
	// A publish that gets no reply within a second is dropped (the safety poll covers it).
	const pub = new Redis(url, { ...common, enableOfflineQueue: false, commandTimeout: 1_000 });

	// One log line per outage, not one per failed attempt.
	let outage = false;
	const state: Array<(up: boolean) => void> = [];
	const emit = (up: boolean) => {
		for (const h of state) h(up);
	};
	for (const client of [sub, pub]) {
		client.on("error", (err) => {
			if (!outage) {
				outage = true;
				logger.warn(
					{ err: err.message },
					"[bus] Valkey unreachable; polling Mongo until it is back"
				);
			}
		});
	}
	sub.on("ready", () => {
		if (outage) logger.info("[bus] Valkey is back");
		outage = false;
		emit(true);
	});
	// "close" fires on every lost connection; reconnecting follows.
	sub.on("close", () => emit(false));

	// A half-open connection (a silent network drop) raises no "close": probe it, and drop it
	// when it does not answer, so the reconnect (and the Bus's re-wiring) follows.
	const probe = setInterval(() => {
		if (sub.status !== "ready") return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const dead = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("no reply to PING")), PING_TIMEOUT_MS);
		});
		Promise.race([sub.ping(), dead])
			.catch(() => sub.disconnect(true))
			.finally(() => clearTimeout(timer));
	}, PING_EVERY_MS);
	probe.unref();

	return {
		isUp: () => sub.status === "ready",
		publish: (channel, message) => pub.publish(channel, message),
		subscribe: (channel) => sub.subscribe(channel),
		unsubscribe: (channel) => sub.unsubscribe(channel),
		// One transaction, so that no value is left without its expiry. `exec` reports what a
		// command failed at in its answer, not by rejecting.
		hashSet: async (key, field, value, ttlMs) => {
			const results = await pub.multi().hset(key, field, value).pexpire(key, ttlMs).exec();
			if (!results) throw new Error("The transaction was not run.");
			const failed = results.find(([err]) => err)?.[0];
			if (failed) throw failed;
		},
		hashGetAll: (key) => pub.hgetall(key),
		hashDelete: (key, fields) => (fields ? pub.hdel(key, ...fields) : pub.del(key)),
		onMessage: (handler) => {
			sub.on("message", handler);
		},
		onState: (handler) => {
			state.push(handler);
		},
		close: async () => {
			clearInterval(probe);
			await Promise.allSettled([sub.quit(), pub.quit()]);
			sub.disconnect();
			pub.disconnect();
		},
	};
}
