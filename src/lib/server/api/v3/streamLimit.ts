/** How many reply streams one user, and one app sign-in, may hold open, per process. */
const MAX_PER_USER = 24;
const MAX_PER_APP = 8;

const open = new Map<string, number>();

/** Takes a place, or returns null when there is none. The function returned gives it back. */
export function takeStream(userKey: string, appSignInId: string | undefined): (() => void) | null {
	const keys: Array<[string, number]> = [[`user:${userKey}`, MAX_PER_USER]];
	if (appSignInId) keys.push([`app:${appSignInId}`, MAX_PER_APP]);
	if (keys.some(([key, max]) => (open.get(key) ?? 0) >= max)) return null;
	for (const [key] of keys) open.set(key, (open.get(key) ?? 0) + 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		for (const [key] of keys) {
			const left = (open.get(key) ?? 1) - 1;
			if (left > 0) open.set(key, left);
			else open.delete(key);
		}
	};
}
