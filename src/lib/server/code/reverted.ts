/**
 * A revert or an undo rewrites a session's history under the same epoch and sequence, and the
 * computer sends no event for it. So the routes that do it say so here: open streams read the
 * session again, and a cursor made before it is not resumed from.
 *
 * The mark is part of a stream's cursor. Until a session is reverted it is this process's own, so
 * that a cursor from before a restart, or from another process, is not trusted either.
 */
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { getBus } from "#lib/server/bus/index.ts";

const KEPT = 1_000;
let started = randomUUID().slice(0, 8);
const marks = new Map<string, string>();

const channel = (deviceId: string, sessionId: string) => `agent-reverted:${deviceId}:${sessionId}`;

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
	getBus().publish(key);
}

/** Calls `cb` when the session may have been reverted. Returns a function that stops listening. */
export function onReverted(deviceId: string, sessionId: string, cb: () => void): () => void {
	const key = channel(deviceId, sessionId);
	return getBus().subscribe(key, () => {
		// Rung by another process, the mark here is still the old one.
		renew(key);
		cb();
	});
}
