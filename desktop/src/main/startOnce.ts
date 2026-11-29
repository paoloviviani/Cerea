/**
 * Runs `start` once for overlapping callers: a call made while a start is still pending shares
 * that start's result, so a second window does not bind the same socket again. A start that
 * fails is reported once through `onFail` and forgotten, so a later call tries again; the caller
 * gets `undefined` and the feature it guards stays off.
 */
export function startOnce<T>(
	start: () => Promise<T>,
	onFail: (err: unknown) => void
): () => Promise<T | undefined> {
	let pending: Promise<T | undefined> | undefined;
	return () => {
		pending ??= start().catch((err: unknown) => {
			pending = undefined;
			onFail(err);
			return undefined;
		});
		return pending;
	};
}
