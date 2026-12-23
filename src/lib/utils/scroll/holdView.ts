/**
 * Holding what the reader sees while content above it takes its height (turns
 * drawn above, their markdown landing late).
 *
 * The anchor is remembered in content coordinates (viewport offset plus
 * scrollTop), which scrolling does not change. So a change of that number is
 * always layout, and adding it to scrollTop is right wherever the reader has
 * scrolled to meanwhile. Native scroll anchoring has to be off meanwhile, or
 * the same change would be compensated twice.
 */

/** Quiet heights end the hold; the second bounds it for a chat that never rests. */
const QUIET_MS = 3000;
const LIMIT_MS = 10_000;
/** The gap between two messages and the padding a message ends with. */
const TAIL_PX = 64;

export interface ViewAnchor {
	id: string;
	/** The message at the viewport top, then ever smaller parts of it down to
	 * the one at the top edge: growth inside the message above that edge is
	 * compensated too. A part that is re-rendered away leaves the outer ones. */
	points: { el: Element; at: number }[];
	/** The message after it, when it starts in the upper half of the view: what
	 * stays put when the message at the edge is rendered anew and its parts are
	 * gone. `read`: only the tail of that message is left in view, so the next
	 * one is what is being read in any case. */
	next?: { id: string; at: number; read: boolean };
}

const viewTop = (container: HTMLElement) => container.getBoundingClientRect().top;

const contentTop = (container: HTMLElement, el: Element) =>
	el.getBoundingClientRect().top - viewTop(container) + container.scrollTop;

/** The first of `elements` (in vertical order) that ends below `edge`. */
function firstBelow(elements: ArrayLike<Element>, edge: number): number {
	let low = 0;
	let high = elements.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (elements[mid].getBoundingClientRect().bottom > edge) high = mid;
		else low = mid + 1;
	}
	return low;
}

/** The first message visible at the viewport top. `content` holds the turns. */
function firstVisibleMessage(content: HTMLElement, edge: number): HTMLElement | null {
	const turns = content.children;
	for (let i = firstBelow(turns, edge); i < turns.length; i++) {
		const messages = turns[i].querySelectorAll<HTMLElement>("[data-message-id]");
		const found = messages[firstBelow(messages, edge)];
		if (found) return found;
	}
	const all = content.querySelectorAll<HTMLElement>("[data-message-id]");
	return all[all.length - 1] ?? null;
}

/** The message drawn after `message`, in its turn or the next one. */
function messageAfter(content: HTMLElement, message: HTMLElement): HTMLElement | undefined {
	let turn: Element = message;
	while (turn.parentElement && turn.parentElement !== content) turn = turn.parentElement;
	const inTurn = [...turn.querySelectorAll<HTMLElement>("[data-message-id]")];
	return (
		// Not one drawn inside it (a sub-agent's card has its own messages).
		inTurn.slice(inTurn.indexOf(message) + 1).find((el) => !message.contains(el)) ??
		turn.nextElementSibling?.querySelector<HTMLElement>("[data-message-id]") ??
		undefined
	);
}

/** A child of `el` that crosses or follows `edge` and moves with the page. */
function partAt(el: Element, edge: number): Element | undefined {
	// Highlighted code is thousands of spans in a row: too many to walk on every
	// scroll, and the block is close enough.
	if (el.matches("pre, code")) return undefined;
	// What scrolls by itself moves its parts without any change of layout.
	if (el.scrollHeight > el.clientHeight + 1) {
		const overflow = getComputedStyle(el).overflowY;
		if (overflow === "auto" || overflow === "scroll") return undefined;
	}
	for (const child of el.children) {
		const rect = child.getBoundingClientRect();
		if (rect.height === 0 || rect.bottom <= edge) continue;
		const { position, display } = getComputedStyle(child);
		if (display !== "inline" && !["absolute", "fixed", "sticky"].includes(position)) return child;
	}
	return undefined;
}

export function pickAnchor(container: HTMLElement, content: HTMLElement): ViewAnchor | null {
	// A pixel in, so a message that only touches the edge is not the one read.
	const edge = viewTop(container) + 1;
	const message = firstVisibleMessage(content, edge);
	const id = message?.dataset.messageId;
	if (!message || id === undefined) return null;
	const points: ViewAnchor["points"] = [];
	for (let el: Element | undefined = message; el; el = partAt(el, edge)) {
		points.push({ el, at: contentTop(container, el) });
		if (el.getBoundingClientRect().top >= edge) break;
	}
	const anchor: ViewAnchor = { id, points };
	if (points[0].at < container.scrollTop) {
		const next = messageAfter(content, message);
		const top = next ? next.getBoundingClientRect().top - viewTop(container) : Infinity;
		if (next?.dataset.messageId && top < container.clientHeight / 2) {
			anchor.next = {
				id: next.dataset.messageId,
				at: contentTop(container, next),
				read: top < TAIL_PX,
			};
		}
	}
	return anchor;
}

/** How far layout has moved the anchor since it was picked, or null once its
 * message is gone. */
export function anchorShift(container: HTMLElement, anchor: ViewAnchor): number | null {
	// Messages are looked up by id: paging regroups turns and remakes nodes.
	const find = (id: string) => container.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
	const drawn = (el: Element) => el.isConnected && el.getClientRects().length > 0;
	const { points, next } = anchor;
	const following =
		next && (next.read || !drawn(points[points.length - 1].el)) ? find(next.id) : null;
	if (next && following) return contentTop(container, following) - next.at;
	for (let i = points.length - 1; i > 0; i--) {
		if (drawn(points[i].el)) return contentTop(container, points[i].el) - points[i].at;
	}
	const message = find(anchor.id);
	return message ? contentTop(container, message) - points[0].at : null;
}

/**
 * Keep the content at the viewport top where it is until the heights have been
 * quiet for a while. The reader scrolls freely: each scroll picks a new anchor.
 * `over` says the view is no longer the reader's parked one (it follows the end,
 * or glides). Returns the function that ends the hold; `onEnd` runs once.
 */
export function holdView(
	container: HTMLElement,
	content: HTMLElement,
	{ write, over, onEnd }: { write: (top: number) => void; over: () => boolean; onEnd: () => void }
): () => void {
	let anchor = pickAnchor(container, content);
	// Where the reader was when the anchor was picked.
	let top = container.scrollTop;
	/** Under a pixel not yet corrected: a small change, or a rounded position. */
	let owed = 0;
	let ended = false;
	let quietTimer: ReturnType<typeof setTimeout> | undefined;
	const started = Date.now();

	const update = () => {
		if (ended) return;
		if (!anchor || over()) return end();
		const moved = anchorShift(container, anchor);
		if (moved === null) return end();
		const shift = moved + owed;
		// Content that got shorter may have had the browser move the view already
		// (it clamps to the new end): correct from where the reader was, not twice.
		const max = container.scrollHeight - container.clientHeight;
		const clamped = top > max && container.scrollTop >= max - 1;
		const target = (clamped ? top : container.scrollTop) + shift;
		// Only when layout moved: what is owed waits for that. Safari drops the
		// fraction of every position, so writing it alone would never end.
		// A reader who jumped up further than a screen in this same frame has not
		// seen the new place yet, and the change may lie below it: nothing to
		// correct. (Going down, what changed is above the new place too.)
		const jumped = !clamped && top - container.scrollTop > container.clientHeight;
		if (!jumped && Math.abs(moved) >= 0.05 && Math.abs(shift) >= 0.5) write(target);
		// More than a pixel short is a clamped or dropped write: not carried.
		const left = target - container.scrollTop;
		owed = Math.abs(left) < 1 ? left : 0;
		anchor = pickAnchor(container, content);
		top = container.scrollTop;
	};
	// A ResizeObserver, not a frame poll: it fires after layout and before paint
	// in the very frame a height changed, so the correction is never painted late.
	const observer = new ResizeObserver(() => {
		update();
		armQuiet();
	});
	function end() {
		if (ended) return;
		ended = true;
		observer.disconnect();
		clearTimeout(quietTimer);
		container.removeEventListener("scroll", update, { capture: true });
		onEnd();
	}
	function armQuiet() {
		if (ended) return;
		clearTimeout(quietTimer);
		const left = Math.max(0, LIMIT_MS - (Date.now() - started));
		quietTimer = setTimeout(end, Math.min(left, QUIET_MS));
	}

	// Capture: ahead of the scroll controller, which would take a view the
	// browser clamped to the end for one to follow.
	container.addEventListener("scroll", update, { capture: true, passive: true });
	observer.observe(content);
	armQuiet();
	return end;
}
