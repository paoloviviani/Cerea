import { getContext, setContext } from "svelte";

/**
 * The buttons of a card that waits for the user's answer, reported to the message column so it
 * can bring them into view (`ChatScroll.revealAsk`). Outside a column the action does nothing.
 */
type RevealAsk = (actions: HTMLElement) => () => void;

const KEY = Symbol("revealAsk");

export function provideRevealAsk(reveal: RevealAsk): void {
	setContext(KEY, reveal);
}

/** Call while the component initialises; `use:` the result on the row of buttons. */
export function useRevealAsk() {
	const reveal = getContext<RevealAsk | undefined>(KEY);
	return (node: HTMLElement) => {
		const stop = reveal?.(node);
		return { destroy: () => stop?.() };
	};
}
