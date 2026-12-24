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
	/** Milliseconds until one more event would fit every window; 0 when it would now. */
	waitMs(key: string, now?: number): number;
	/** Forgets the longest-quiet keys whose newest event is already outside every window. */
	prune(now?: number): void;
	reset(): void;
}

/** One map and one sweep for a set of windows; over `maxKeys` the longest-unused key goes. */
export function createSlidingWindowLimit(
	windows: readonly SlidingWindow[],
	{ maxKeys = 5000 }: { maxKeys?: number } = {}
): SlidingWindowLimit {
	if (windows.length === 0) throw new Error("a sliding-window limit needs at least one window");
	const longest = Math.max(...windows.map((w) => w.windowMs));
	const events = new Map<string, number[]>();

	// The map is kept in order of last use, so the front holds the keys to give up.
	const prune = (now = Date.now()): void => {
		for (const [key, times] of events) {
			if (times.some((at) => now - at < longest)) break;
			events.delete(key);
		}
	};

	const keep = (key: string, times: number[]): void => {
		events.delete(key);
		events.set(key, times);
		while (events.size > maxKeys) {
			const oldest = events.keys().next();
			if (oldest.done) break;
			events.delete(oldest.value);
		}
	};

	return {
		allowed(key, now = Date.now()) {
			const recent = (events.get(key) ?? []).filter((at) => now - at < longest);
			if (windows.some((w) => recent.filter((at) => now - at < w.windowMs).length >= w.max)) {
				keep(key, recent);
				return false;
			}
			recent.push(now);
			keep(key, recent);
			return true;
		},
		waitMs(key, now = Date.now()) {
			const times = events.get(key) ?? [];
			return Math.max(
				0,
				...windows.map((w) => {
					const recent = times.filter((at) => now - at < w.windowMs);
					// Room opens when enough of the oldest have left the window.
					return recent.length < w.max ? 0 : recent[recent.length - w.max] + w.windowMs - now;
				})
			);
		},
		prune,
		reset() {
			events.clear();
		},
	};
}
