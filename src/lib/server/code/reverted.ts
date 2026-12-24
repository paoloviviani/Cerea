/**
 * A revert or an undo rewrites a session's history under the same epoch and sequence, and the
 * computer sends no event for it. So the routes that do it say so here: open streams read the
 * session again, and a cursor made before it is not resumed from.
 *
 * A doorbell rung by another process while the bus was away is lost, so the ringer also leaves the
 * mark in the bus's short-lived keys, and a stream reads it when the bus is back. A mark that could
 * not be left, the ringer's own bus being away, is kept, and stored and rung on its next "up" or
 * after the next mark that is stored. The
 * keys have a connection of their own, which may fail or come back apart from the doorbells', so a
 * write or read of a mark that fails is tried again for a few seconds, and rung once stored.
 *
 * The mark is part of a stream's cursor. Until a session is reverted it is this process's own, so
 * that a cursor from before a restart, or from another process, is not trusted either.
 */
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { getBus, type Bus } from "#lib/server/bus/index.ts";

const KEPT = 1_000;
/** Longer than a stream lasts. */
const SHARED_TTL_MS = 60 * 60_000;
const TRIES = 10;
const RETRY_MS = 500;
/** A doorbell nobody rings: listening to it tells when the bus is back. */
const WAITING = "agent-reverted-waiting";
let started = randomUUID().slice(0, 8);
const marks = new Map<string, string>();

const channel = (deviceId: string, sessionId: string) => `agent-reverted:${deviceId}:${sessionId}`;
const stored = (key: string) => `cerea:reverted:${key}`;

function renew(key: string) {
	marks.delete(key);
	marks.set(key, randomUUID().slice(0, 8));
	if (marks.size <= KEPT) return;
	// One forgotten must not read as never reverted: every older cursor starts over instead.
	marks.delete(marks.keys().next().value as string);
	started = randomUUID().slice(0, 8);
}

export const revertMark = (deviceId: string, sessionId: string): string =>
	marks.get(channel(deviceId, sessionId)) ?? started;

async function retried<T>(op: () => Promise<T>, givenUp: () => boolean): Promise<T> {
	for (let left = TRIES; ; left -= 1) {
		try {
			return await op();
		} catch (err) {
			if (left <= 1 || givenUp()) throw err;
			await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
		}
	}
}

/** Marks not known to be stored yet, by channel: the last ring of each. */
const unstored = new Map<string, string>();
let waiting: (() => void) | undefined;

async function store(bus: Bus, key: string, mark: string): Promise<void> {
	const keys = bus.keys();
	if (!keys) throw new Error("The bus is away.");
	await keys.hashSet(stored(key), "mark", mark, SHARED_TTL_MS);
	if (unstored.get(key) === mark) unstored.delete(key);
	// The keys take writes again: the marks still kept go now.
	if (unstored.size) return flush(bus);
	waiting?.();
	waiting = undefined;
}

const flushing = new Set<string>();

function flush(bus: Bus): void {
	for (const [key, mark] of unstored) {
		if (flushing.has(key)) continue;
		flushing.add(key);
		void retried(
			() => store(bus, key, mark),
			() => unstored.get(key) !== mark
		)
			.then(
				() => bus.publish(key),
				() => undefined
			)
			.finally(() => flushing.delete(key));
	}
}

function keep(bus: Bus, key: string, mark: string): void {
	unstored.delete(key);
	unstored.set(key, mark);
	if (unstored.size > KEPT) unstored.delete(unstored.keys().next().value as string);
	waiting ??= bus.subscribe(WAITING, (state) => {
		if (state === "up") flush(bus);
	});
}

export function ringReverted(deviceId: string, sessionId: string): void {
	const key = channel(deviceId, sessionId);
	renew(key);
	const bus = getBus();
	// Before the doorbell, so that whoever hears it finds the mark.
	// Without Valkey there is no other process to tell.
	if (bus.status() !== "unconfigured") {
		const mark = marks.get(key) as string;
		keep(bus, key, mark);
		// The keys can fail while the subscriber stays up, with no "up" to wait for.
		store(bus, key, mark).catch(() =>
			retried(
				() => store(bus, key, mark),
				() => unstored.get(key) !== mark
			).then(
				() => bus.publish(key),
				() => undefined
			)
		);
	}
	bus.publish(key);
}

/** Calls `cb` when the session may have been reverted. Returns a function that stops listening. */
export function onReverted(deviceId: string, sessionId: string, cb: () => void): () => void {
	const key = channel(deviceId, sessionId);
	const bus = getBus();
	const shared = async () => (await bus.keys()?.hashGetAll(stored(key)))?.mark;
	// The last ring left in the keys that this listener has accounted for.
	let seen: string | undefined;
	let stopped = false;
	const note = () =>
		void shared().then(
			(mark) => (seen = mark),
			() => undefined
		);
	const heard = () => {
		if (stopped) return;
		// Rung by another process, the mark here is still the old one.
		renew(key);
		cb();
	};
	note();
	const off = bus.subscribe(key, (state) => {
		if (state === "down") return;
		if (state !== "up") {
			heard();
			return note();
		}
		void retried(shared, () => stopped).then((mark) => {
			if (mark === undefined || mark === seen) return;
			seen = mark;
			heard();
		}, heard);
	});
	return () => {
		stopped = true;
		off();
	};
}
