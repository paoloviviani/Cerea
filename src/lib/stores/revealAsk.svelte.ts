/**
 * Opening a chat from a sidebar row marked "Needs you" brings the user to the waiting session:
 * the row asks here, and the chat's line above the message box answers it (as its "Answer" button
 * does) once the ask has loaded. Once per click; a user who scrolls, or presses anywhere else
 * (a button, a scrollbar), first is left alone.
 */
export const revealAsk = $state<{ conversationId: string | null }>({ conversationId: null });

/** Long enough for a slow computer to answer, short enough that nothing opens out of the blue. */
export const REVEAL_ASK_MS = 20_000;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

let release: (() => void) | null = null;

export function cancelReveal(): void {
	release?.();
	release = null;
	revealAsk.conversationId = null;
}

export function requestReveal(conversationId: string): void {
	cancelReveal();
	revealAsk.conversationId = conversationId;
	if (typeof window === "undefined") return;
	const onKey = (event: KeyboardEvent) => {
		if (SCROLL_KEYS.has(event.key)) cancelReveal();
	};
	const options = { capture: true, passive: true };
	// The press of the click that asks is over by now: only a later one is heard. `mousedown` too,
	// for a scrollbar drag.
	window.addEventListener("pointerdown", cancelReveal, options);
	window.addEventListener("mousedown", cancelReveal, options);
	window.addEventListener("wheel", cancelReveal, options);
	window.addEventListener("touchmove", cancelReveal, options);
	window.addEventListener("keydown", onKey, options);
	const timer = setTimeout(cancelReveal, REVEAL_ASK_MS);
	release = () => {
		clearTimeout(timer);
		window.removeEventListener("pointerdown", cancelReveal, options);
		window.removeEventListener("mousedown", cancelReveal, options);
		window.removeEventListener("wheel", cancelReveal, options);
		window.removeEventListener("touchmove", cancelReveal, options);
		window.removeEventListener("keydown", onKey, options);
	};
}
