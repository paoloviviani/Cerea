/**
 * Whether the window can be seen: it exists, is shown and is not minimised. The main process knows
 * this from its own window; the page's `document.hidden` does not follow `hide()` on every
 * platform (the macOS CI runner), so the UI's animations are gated on this instead.
 */
export function windowShowing(
	win: { isDestroyed(): boolean; isVisible(): boolean; isMinimized(): boolean } | undefined
): boolean {
	return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}
