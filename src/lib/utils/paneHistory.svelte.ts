import { browser } from "$app/env";
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { tick, untrack } from "svelte";
import { sidePane, type SidePaneView } from "#lib/stores/sidePane.svelte.ts";

/**
 * The browser history behind the phone's full-screen side pane.
 *
 * On a phone the pane covers the page, so the phone's own Back (the Android
 * button or gesture, an iOS edge swipe, the browser's Back) must do what the
 * pane's arrow does: step back inside the pane, or close it at the top. For
 * that the pane keeps history entries of its own (SvelteKit shallow routing:
 * the URL does not change, `page.state.paneStep` says how many entries the
 * pane holds). One for the pane being open, one more for each step inside it
 * (`sidePane.depth`).
 *
 * The two directions:
 *  - the pane wants N entries and has fewer: push the difference. It wants
 *    fewer than it has (closed with X, a step taken with the arrow): go back
 *    that many, so closing never leaves entries behind;
 *  - the page's state says fewer entries than the pane has (the user pressed
 *    Back): the pane follows, a step back or a close. A close the unsaved-edits
 *    guard refuses puts the entry back.
 *
 * The pane's content is never read from the entry: it lives in the store, which
 * a reload empties. A reload with the pane open leaves an entry whose state names
 * a pane that is gone; `settleStalePaneEntries` (root layout, on load) goes back
 * over it.
 */

/**
 * Views that are read while a turn runs: those that follow its work, and a file or artifact opened
 * meanwhile. The reload at the end of the turn must not close them, so they are held through any
 * reload of the page's data. A real Back moves to another history entry, so it is still taken.
 */
const HELD_THROUGH_RELOAD: ReadonlySet<SidePaneView> = new Set([
	"subAgent",
	"agentSession",
	"backgroundTask",
	"library",
	"preview",
	"artifact",
]);

export interface PaneHistoryAdapter {
	/** Push entry number `step` (1 = the pane is open). */
	push(step: number): void;
	/** Move through the history by `delta` entries. */
	go(delta: number): void;
	/**
	 * Put the page's state for the current entry back to `step`, when a reload of the page's data
	 * dropped it and the entry itself is still ours. Without it such a drop reads as Back.
	 */
	restore?(step: number): void;
	/** The pane step the browser's current history entry carries (0 when it is not one of ours). */
	entryStep?(): number;
}

/**
 * The pane step the browser's own history entry carries, or undefined when it cannot be read.
 *
 * Not the same as `page.state`: after a reload the entry still holds the state it was pushed with,
 * while SvelteKit starts the page with an empty one, and that difference is how a stale pane entry
 * is recognised. SvelteKit 3 keeps the entry's state, devalue-serialised, in its history
 * metadata (it was `history.state["sveltekit:states"]` in 2). `{ paneStep: n }` serialises to
 * `[{"paneStep":1},n]`. The side-pane e2e specs fail if this shape changes again.
 */
function entryPaneStep(): number | undefined {
	try {
		const raw = history.state?.["sveltekit:metadata"]?.state;
		if (typeof raw !== "string") return undefined;
		const table = JSON.parse(raw) as unknown[];
		const at = (table[0] as { paneStep?: unknown } | null)?.paneStep;
		if (at === undefined) return 0;
		const step = typeof at === "number" ? table[at] : undefined;
		return typeof step === "number" ? step : 0;
	} catch {
		return undefined;
	}
}

/** The pane step the current history entry carries (0 when it is not one of ours). */
function currentEntryStep(): number {
	const step = entryPaneStep() ?? page.state.paneStep;
	return typeof step === "number" ? step : 0;
}

const kitAdapter: PaneHistoryAdapter = {
	push: (step) => goto("", { shallow: true, state: { paneStep: step } }),
	// Only from one of our own entries: going back from anywhere else would leave the
	// page (or, in a test where `pushState` is a stand-in, the test).
	go: (delta) => {
		if (currentEntryStep() > 0) history.go(delta);
	},
	restore: (step) => goto("", { shallow: true, replace: true, state: { paneStep: step } }),
	entryStep: currentEntryStep,
};

export class PaneHistory {
	/** Mounted phone panes (a view switch briefly has none or two). */
	attached = $state(0);
	/** Entries we have pushed and not yet popped. */
	pushed = $state(0);

	private adapter: PaneHistoryAdapter;
	private baseUrl = "";
	private popTimer: ReturnType<typeof setTimeout> | null = null;
	private releaseTimer: ReturnType<typeof setTimeout> | null = null;
	private opener: HTMLElement | null = null;
	private started = false;
	private broken = false;

	constructor(adapter: PaneHistoryAdapter = kitAdapter) {
		this.adapter = adapter;
	}

	/** How many entries the pane needs right now. */
	get want(): number {
		if (!sidePane.open) return 0;
		// Open but not on a phone (the window was widened, a tablet turned): the
		// entries stay as they are, and leave when the pane closes.
		if (this.attached === 0) return this.pushed;
		return 1 + sidePane.depth;
	}

	/**
	 * Called by a mounted phone pane; returns what to call when it goes away.
	 * The first pane remembers what had focus and stops the page behind from
	 * scrolling; both are undone when the last one is gone.
	 */
	attach(): () => void {
		if (this.attached === 0 && this.releaseTimer === null) {
			this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			document.documentElement.classList.add("side-pane-open");
		}
		if (this.releaseTimer !== null) {
			clearTimeout(this.releaseTimer);
			this.releaseTimer = null;
		}
		this.attached += 1;
		return () => {
			this.attached -= 1;
			if (this.attached === 0) {
				this.releaseTimer = setTimeout(() => this.release(), 0);
			}
		};
	}

	/** The last pane is gone for good (not swapped for another view). */
	private release() {
		this.releaseTimer = null;
		if (this.attached > 0) return;
		document.documentElement.classList.remove("side-pane-open");
		const opener = this.opener;
		this.opener = null;
		const active = document.activeElement;
		const focusIsLost =
			!active || active === document.body || active.closest("[data-side-pane]") !== null;
		if (opener && opener.isConnected && focusIsLost) opener.focus({ preventScroll: true });
	}

	/**
	 * Starts the two watchers, once, for the life of the page. Created outside any
	 * component (this runs when the module loads): an effect root made inside an
	 * effect is owned by it and goes when that component does.
	 */
	start() {
		if (this.started) return;
		this.started = true;
		$effect.root(() => {
			$effect(() => {
				const want = this.want;
				untrack(() => this.sync(want));
			});
			// Only changes count: what the state said when this started is a
			// reload's leftover, settled by `settleStalePaneEntries`.
			let first = true;
			$effect(() => {
				const step = page.state.paneStep ?? 0;
				if (first) {
					first = false;
					return;
				}
				untrack(() => this.observe(step));
			});
		});
	}

	/** Brings the pushed entries to `want`: push now, pop once the dust settles. */
	sync(want: number) {
		if (this.broken) return;
		if (want > this.pushed) {
			if (this.pushed === 0) this.baseUrl = page.url.href;
			while (this.pushed < want) {
				const next = this.pushed + 1;
				// Counted first: the push updates `page.state` at once, and the
				// watcher compares it with this number.
				this.pushed = next;
				try {
					this.adapter.push(next);
				} catch {
					// No router yet (or none at all): the pane works without history.
					this.pushed = next - 1;
					this.broken = true;
					return;
				}
			}
			return;
		}
		if (want < this.pushed && this.popTimer === null) {
			// A view switch unmounts one pane and mounts the next in the same
			// breath; popping at once would pop the entry the new one needs.
			this.popTimer = setTimeout(() => {
				this.popTimer = null;
				this.settle();
			}, 0);
		}
	}

	private settle() {
		const want = this.want;
		if (want >= this.pushed) return;
		const extra = this.pushed - want;
		this.pushed = want;
		// Navigated away (a link, another chat): the entries are behind the new
		// page now, and going back would leave it.
		if (page.url.href !== this.baseUrl) return;
		this.adapter.go(-extra);
	}

	/** The page's state now says the pane holds `step` entries. */
	observe(step: number) {
		if (this.broken || step === this.pushed) return;
		// The page's data was loaded again, by the pane itself (`holdThrough`) or under a view in
		// `HELD_THROUGH_RELOAD`, and SvelteKit dropped the page's state, but the browser's entry is still the
		// pane's: nobody pressed Back. Put the state back; the pane stays.
		const held = this.holding > 0 || (sidePane.open && HELD_THROUGH_RELOAD.has(sidePane.view));
		if (held && step < this.pushed && this.adapter.entryStep?.() === this.pushed) {
			try {
				this.adapter.restore?.(this.pushed);
			} catch {
				// Nothing to restore into: the next change settles it.
			}
			return;
		}
		if (step > this.pushed) {
			// Forward onto an entry of a pane that is no longer there (or one we
			// lost count of): take its count and let the pane's want settle it.
			if (this.pushed === 0) this.baseUrl = page.url.href;
			this.pushed = step;
			this.sync(this.want);
			return;
		}
		// Back: the user's own, from the phone or the browser.
		this.pushed = step;
		if (!sidePane.open) return;
		if (step === 0) sidePane.close();
		else sidePane.back();
		// A refused close (unsaved edits) leaves the pane open and wanting its
		// entry back; wait for the views to settle, then ask again.
		void tick().then(() => this.sync(this.want));
	}

	/** Reloads of the page's data the pane itself is making (see `holdThrough`). */
	private holding = 0;

	/**
	 * Runs `reload` (an `invalidate` of the page's data) with the pane open: that drops the page's
	 * state, which would read as the phone's Back and close the pane. For a reload the pane asked
	 * for (the assistant's answer from another window, a file card made in the chat), the pane
	 * stays and the state is put back.
	 */
	async holdThrough<T>(reload: () => Promise<T>): Promise<T> {
		this.holding += 1;
		try {
			return await reload();
		} finally {
			// The state change reaches the watcher a moment after the load resolves.
			setTimeout(() => (this.holding -= 1), 500);
		}
	}

	/** Test seam: where pushes and pops go. */
	useAdapter(adapter: PaneHistoryAdapter) {
		this.adapter = adapter;
	}

	/** Test seam: forget everything. */
	reset() {
		if (this.popTimer !== null) clearTimeout(this.popTimer);
		if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
		this.popTimer = this.releaseTimer = null;
		this.attached = 0;
		this.pushed = 0;
		this.holding = 0;
		this.broken = false;
		this.opener = null;
	}
}

export const paneHistory = new PaneHistory();
if (browser) paneHistory.start();

/**
 * A reload with the phone pane open leaves its history entry behind (the page
 * state is not restored, the entry's own is). The pane is gone, so go back over
 * the entry, as the user would. Called once when the app starts.
 */
export function settleStalePaneEntries() {
	if (!browser) return;
	try {
		const step = currentEntryStep();
		if (step > 0) history.go(-step);
	} catch {
		// Nothing to settle if the history cannot be read.
	}
}
