/**
 * A revert or an undo rewrites a session's history under the same epoch and sequence, and the
 * computer sends no event for it. So the routes that do it say so here: open streams read the
 * session again, and a cursor made before it is not resumed from.
 *
 * A doorbell rung by another process while the bus was away is lost, so the ringer also leaves the
 * mark in the bus's short-lived keys, and a stream reads it when the bus is back.
 *
 * The mark is part of a stream's cursor. Until a session is reverted it is this process's own, so
 * that a cursor from before a restart, or from another process, is not trusted either.
 */
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { getBus } from "#lib/server/bus/index.ts";

const KEPT = 1_000;
/** Longer than a stream lasts. */
const SHARED_TTL_MS = 60 * 60_000;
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

export function ringReverted(deviceId: string, sessionId: string): void {
	const key = channel(deviceId, sessionId);
	renew(key);
	const bus = getBus();
	// Before the doorbell, so that whoever hears it finds the mark.
	bus
		.keys()
		?.hashSet(stored(key), "mark", marks.get(key) as string, SHARED_TTL_MS)
		.catch(() => undefined);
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
		void shared().then((mark) => {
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
