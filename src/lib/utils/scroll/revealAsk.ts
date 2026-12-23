import { getContext, setContext } from "svelte";

/**
 * The buttons of a card that waits for the user's answer, reported to the message column so it
 * can bring them into view (`ChatScroll.revealAsk`) or only keep its jump arrows off them
 * (`ChatScroll.keepClearOfAsk`). Outside a column the action does nothing.
 */
type AskAction = (actions: HTMLElement) => () => void;
interface AskActions {
	reveal: AskAction;
	keepClear: AskAction;
}

const KEY = Symbol("revealAsk");

export function provideRevealAsk(actions: AskActions): void {
	setContext(KEY, actions);
}

/**
 * Call while the component initialises; `use:` the result on the row of buttons. With `still`
 * (read when the buttons appear) the view does not move for them.
 */
export function useRevealAsk(still: () => boolean = () => false) {
	const actions = getContext<AskActions | undefined>(KEY);
	return (node: HTMLElement) => {
		const stop = still() ? actions?.keepClear(node) : actions?.reveal(node);
		return { destroy: () => stop?.() };
	};
}
