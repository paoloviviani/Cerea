/**
 * A sliding-window limiter shared by the in-process rate limits. It records the timestamps of the
 * allowed events for a key and answers whether one more fits every window. Like the callers, it is
 * approximate and per process: with more than one replica each replica has its own counters, so the
 * effective allowance is multiplied by the number of replicas that serve a user. None of these is a
 * security boundary on its own; they keep a loop or a scanner from loading the database.
 */
export interface SlidingWindow {
	/** At most this many events inside `windowMs`. */
	max: number;
	windowMs: number;
}

export interface SlidingWindowLimit {
	/** Records an event when every window has room; says whether it was allowed. */
	allowed(key: string, now?: number): boolean;
	/** Forgets keys whose newest event is already outside every window. */
	prune(now?: number): void;
	reset(): void;
}

/** One map and one sweep for a set of windows; `maxKeys` bounds the memory even under abusive keys. */
export function createSlidingWindowLimit(
	windows: readonly SlidingWindow[],
	{ maxKeys = 5000 }: { maxKeys?: number } = {}
): SlidingWindowLimit {
	if (windows.length === 0) throw new Error("a sliding-window limit needs at least one window");
	const longest = Math.max(...windows.map((w) => w.windowMs));
	const events = new Map<string, number[]>();

	const prune = (now = Date.now()): void => {
		if (events.size <= maxKeys) return;
		for (const [key, times] of events) {
			if (times.every((at) => now - at >= longest)) events.delete(key);
		}
	};

	return {
		allowed(key, now = Date.now()) {
			const recent = (events.get(key) ?? []).filter((at) => now - at < longest);
			if (windows.some((w) => recent.filter((at) => now - at < w.windowMs).length >= w.max)) {
				events.set(key, recent);
				return false;
			}
			recent.push(now);
			events.set(key, recent);
			prune(now);
			return true;
		},
		prune,
		reset() {
			events.clear();
		},
	};
}
