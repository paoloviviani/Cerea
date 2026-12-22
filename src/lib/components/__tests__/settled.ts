/**
 * Wait for what is sliding or fading in to stop. A click aimed at a side pane that is still
 * moving lands beside its target, so a test that opens one and clicks in it waits first.
 */
export async function settled(): Promise<void> {
	await new Promise((resolve) => requestAnimationFrame(resolve));
	await Promise.all(
		document
			.getAnimations()
			// A pulse or a spinner never ends.
			.filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
			.map((a) => a.finished.catch(() => undefined))
	);
}
