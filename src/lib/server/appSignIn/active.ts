/** A sign-in unused this long has ended (ADR 0169, section 5). */
export const IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/** The filter every read of a sign-in that is to be used carries. */
export function signInActive(now: Date = new Date()) {
	return {
		revokedAt: { $exists: false },
		lastUsedAt: { $gt: new Date(now.getTime() - IDLE_MS) },
		$or: [{ boundUntil: { $exists: false } }, { boundUntil: { $gt: now } }],
	};
}
