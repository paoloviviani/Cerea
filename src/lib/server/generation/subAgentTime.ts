/**
 * The time during which at least one foreground sub-agent of a turn is working. The turn's clocks
 * (the hard cap, the tool phase's time limit) do not count it: a sub-agent has a time limit of its
 * own. One per turn, handed to whoever starts sub-agents and to whoever keeps a clock.
 */

/** Past its own time limit by this much, a sub-agent that has not returned stops counting. */
export const SUBAGENT_HOLD_GRACE_MS = 5 * 60_000;

export interface SubAgentTime {
	/**
	 * A sub-agent starts working; call the result when it returns. It ends by itself after
	 * `maxMs`, so one that never returns cannot stop the clocks for good.
	 */
	working(maxMs: number): () => void;
	/** Whether one is working now. */
	readonly busy: boolean;
	/** Whether any has worked. */
	readonly used: boolean;
	/** The time excluded so far, in ms; overlapping sub-agents count once. */
	excludedMs(): number;
	/** Told when `busy` changes. Returns the way to stop listening. */
	subscribe(listener: (busy: boolean) => void): () => void;
}

export function createSubAgentTime(): SubAgentTime {
	let holds = 0;
	let used = false;
	let since = 0;
	let total = 0;
	const listeners = new Set<(busy: boolean) => void>();
	const tell = (busy: boolean) => {
		for (const listener of listeners) listener(busy);
	};
	return {
		working(maxMs) {
			let over = false;
			used = true;
			holds += 1;
			if (holds === 1) {
				since = Date.now();
				tell(true);
			}
			const release = () => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				holds -= 1;
				if (holds === 0) {
					total += Date.now() - since;
					tell(false);
				}
			};
			const timer = setTimeout(release, maxMs);
			timer.unref?.();
			return release;
		},
		get busy() {
			return holds > 0;
		},
		get used() {
			return used;
		},
		excludedMs: () => total + (holds > 0 ? Date.now() - since : 0),
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}
