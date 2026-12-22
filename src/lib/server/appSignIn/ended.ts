/**
 * "This app sign-in ended": a doorbell on the bus (ADR 0160) whose channel names the sign-in and
 * which carries nothing else. A later stream or socket opened by an app closes on it.
 */
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { logger } from "#lib/server/logger.ts";
import { signInActive } from "./active.ts";

export const endedChannel = (id: ObjectId | string): string => `app-sign-in:ended:${id.toString()}`;

export function ringAppSignInEnded(id: ObjectId | string): void {
	getBus().publish(endedChannel(id));
}

/** A doorbell can be lost, and a sign-in can end by time alone. */
const SAFETY_POLL_MS = 5_000;

/**
 * Calls `cb` once, when the sign-in `id` is no longer usable (removed, revoked, idle or past its
 * bound). Returns a function that stops listening. A doorbell only says "look": the row decides.
 */
export function onAppSignInEnded(
	id: string,
	cb: () => void,
	pollMs: number = SAFETY_POLL_MS
): () => void {
	let done = false;
	const check = async () => {
		if (done) return;
		const alive = await collections.appSignIns.countDocuments({
			_id: new ObjectId(id),
			...signInActive(),
		});
		if (alive || done) return;
		off();
		cb();
	};
	const look = () =>
		void check().catch((err) => logger.warn({ err }, "app_sign_in_ended_check_failed"));
	const unsubscribe = getBus().subscribe(endedChannel(id), look);
	const timer = setInterval(look, pollMs);
	timer.unref?.();
	function off() {
		done = true;
		clearInterval(timer);
		unsubscribe();
	}
	look();
	return off;
}
