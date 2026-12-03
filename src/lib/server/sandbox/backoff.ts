/**
 * Keeps asking until the answer is yes: the sandbox and cloud managers are separate containers, and
 * on a stack start or an upgrade the chat can come up a second or two before they do. A probe that
 * fails once at start must not leave the feature off until some later request notices.
 */
export const BACKOFF_FIRST_MS = 1_000;
export const BACKOFF_CAP_MS = 30_000;
export const BACKOFF_GIVE_UP_MS = 5 * 60_000;

export interface BackoffOptions {
	firstMs?: number;
	capMs?: number;
	giveUpMs?: number;
	/** Called after the probe that finally said yes, with how many probes it took (2 or more). */
	onRecovered?: (attempts: number) => void;
}

/**
 * Re-probes after a failed one: 1 s, 2 s, 4 s … capped at 30 s, until `giveUpMs` has passed since
 * the first failure (the normal refresh takes over then). Returns a function that stops it. The
 * timer never keeps the process alive.
 */
export function retryUntilTrue(
	probe: () => Promise<boolean>,
	options: BackoffOptions = {}
): () => void {
	const cap = options.capMs ?? BACKOFF_CAP_MS;
	const giveUp = options.giveUpMs ?? BACKOFF_GIVE_UP_MS;
	let delay = options.firstMs ?? BACKOFF_FIRST_MS;
	const startedAt = Date.now();
	let attempts = 1; // the failed probe the caller already made
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	const schedule = () => {
		if (stopped || Date.now() - startedAt >= giveUp) return;
		timer = setTimeout(() => {
			timer = null;
			attempts++;
			probe()
				.catch(() => false)
				.then((ok) => {
					if (stopped) return;
					if (ok) options.onRecovered?.(attempts);
					else schedule();
				});
		}, delay);
		timer.unref?.();
		delay = Math.min(delay * 2, cap);
	};
	schedule();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}
