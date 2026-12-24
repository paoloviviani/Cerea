/**
 * What every long-lived stream of `/api/v3` shares (ADR 0169, sections 6 and 7): a limit on how
 * many one user and one app sign-in may hold, and closing when the access behind it ends. Counts
 * are per process.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { onAppSignInEnded } from "#lib/server/appSignIn/ended.ts";
import { grantStands } from "#lib/server/appSignIn/grantStands.ts";
import { ApiProblem } from "./problem.ts";

export const MAX_STREAMS_PER_USER = 24;
export const MAX_STREAMS_PER_SIGN_IN = 8;
/** What the web follows without showing it (the sessions that wait): counted apart. */
export const MAX_BACKGROUND_STREAMS_PER_USER = 10;
/** How often an app's stream asks whether the background grant it stands on is still there. */
export const GRANT_CHECK_MS = 30_000;

const open = new Map<string, number>();

function add(key: string, by: number) {
	const next = (open.get(key) ?? 0) + by;
	if (next > 0) open.set(key, next);
	else open.delete(key);
}

/**
 * Takes a place for one stream, or refuses with `rate_limited`. Returns the function that gives
 * the place back; calling it twice gives back one.
 */
export function takeStreamSlot(locals: App.Locals, background = false): () => void {
	const who = locals.user ? `u:${locals.user._id}` : `s:${locals.sessionId}`;
	const limits: [string, number][] = [
		background ? [`b:${who}`, MAX_BACKGROUND_STREAMS_PER_USER] : [who, MAX_STREAMS_PER_USER],
		...(locals.appSignIn
			? ([[`a:${locals.appSignIn.id}`, MAX_STREAMS_PER_SIGN_IN]] as [string, number][])
			: []),
	];
	if (limits.some(([key, max]) => (open.get(key) ?? 0) >= max)) {
		throw new ApiProblem("rate_limited", "Too many streams are open. Close one first.", {
			headers: { "retry-after": "10" },
		});
	}
	for (const [key] of limits) add(key, 1);
	let taken = true;
	return () => {
		if (!taken) return;
		taken = false;
		for (const [key] of limits) add(key, -1);
	};
}

/**
 * Calls `end` when an app's sign-in is removed or lapses, or the grant it was given is lost. A web
 * session's stream is bounded by its lifetime alone. Returns a function that stops watching.
 */
export function onAccessEnded(
	locals: App.Locals,
	end: () => void,
	grantCheckMs: number = GRANT_CHECK_MS
): () => void {
	const signInId = locals.appSignIn?.id;
	const userId = locals.user?._id;
	if (!signInId || !userId) return () => undefined;
	const offEnded = onAppSignInEnded(signInId, end);
	const check = async () => {
		const signIn = await collections.appSignIns.findOne(
			{ _id: new ObjectId(signInId) },
			{ projection: { boundUntil: 1, grantGeneration: 1 } }
		);
		if (signIn && !(await grantStands(signIn, userId))) end();
	};
	const timer = setInterval(
		() => void check().catch((err) => logger.warn({ err }, "stream_grant_check_failed")),
		grantCheckMs
	);
	timer.unref?.();
	return () => {
		offEnded();
		clearInterval(timer);
	};
}
