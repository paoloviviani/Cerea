/**
 * "This app sign-in ended": a doorbell on the bus (ADR 0160) whose channel names the sign-in and
 * which carries nothing else. A later stream or socket opened by an app closes on it.
 */
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { logger } from "#lib/server/logger.ts";
import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { grantGenerationOf } from "#lib/server/schedules/grants.ts";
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

/**
 * Calls `cb` once, when the background grant the sign-in was made with is gone or was replaced
 * (ADR 0169, section 5): the app's requests are refused from then on, and its open streams close.
 * Returns a function that stops watching.
 */
export function onAppGrantLost(
	id: string,
	cb: () => void,
	pollMs: number = SAFETY_POLL_MS
): () => void {
	let done = false;
	const check = async () => {
		if (done) return;
		const signIn = await collections.appSignIns.findOne({ _id: new ObjectId(id) });
		// A bounded sign-in was made without a grant. A sign-in that is gone is the other watch's.
		if (!signIn || signIn.boundUntil) return;
		const userId = await userIdOfOwner(signIn.userId);
		const grant = userId ? await grantGenerationOf(userId) : null;
		if (done || (grant !== null && grant.generation === signIn.grantGeneration)) return;
		off();
		cb();
	};
	const timer = setInterval(
		() => void check().catch((err) => logger.warn({ err }, "app_grant_check_failed")),
		pollMs
	);
	timer.unref?.();
	function off() {
		done = true;
		clearInterval(timer);
	}
	return off;
}
