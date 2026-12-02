/**
 * A process-wide budget for the bytes browser file pulls hold at once (ADR 0133). One download is
 * one buffer of the listed size until the store has written it, so with several users or tasks
 * the chat process would hold the sum of their files. A pull asks for its bytes first and waits,
 * in order, until they fit; a file larger than the whole budget is let in alone, never refused.
 */

const MB = 1024 * 1024;

/** The budget for a deployment whose file limit is `limit`: two files at the limit, at least 256 MB. */
export function fileMemoryBudget(limit: number): number {
	return Math.max(2 * limit, 256 * MB);
}

interface Waiter {
	bytes: number;
	budget: number;
	grant: () => void;
}

export interface ByteBudget {
	/**
	 * Waits until `bytes` fit under `budget` (or nothing else is held), then holds them; the returned
	 * function gives them back, once. Rejects with the signal's reason, holding nothing, when the
	 * signal aborts first.
	 */
	acquire(bytes: number, budget: number, signal?: AbortSignal): Promise<() => void>;
	/** Bytes held now. */
	held(): number;
	/** Pulls waiting now. */
	waiting(): number;
}

export function createByteBudget(): ByteBudget {
	let used = 0;
	const queue: Waiter[] = [];

	const fits = (w: Waiter) => used === 0 || used + w.bytes <= w.budget;
	const drain = () => {
		// In order: a small file never overtakes a large one that has been waiting.
		for (let next = queue[0]; next && fits(next); next = queue[0]) {
			queue.shift();
			used += next.bytes;
			next.grant();
		}
	};

	return {
		acquire(bytes, budget, signal) {
			if (signal?.aborted) return Promise.reject(signal.reason);
			return new Promise<() => void>((resolve, reject) => {
				const waiter: Waiter = {
					bytes,
					budget,
					grant: () => {
						signal?.removeEventListener("abort", onAbort);
						let released = false;
						resolve(() => {
							if (released) return;
							released = true;
							used -= bytes;
							drain();
						});
					},
				};
				const onAbort = () => {
					const at = queue.indexOf(waiter);
					if (at === -1) return; // already granted: its holder releases it
					queue.splice(at, 1);
					reject(signal?.reason);
					drain();
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				queue.push(waiter);
				drain();
			});
		},
		held: () => used,
		waiting: () => queue.length,
	};
}

/** The one budget of this process. */
export const browserFileMemory = createByteBudget();
