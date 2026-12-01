/**
 * Which tabs of the desktop panel the running task owns, by the panel's own id for each (the main
 * frame id: the bridge's target id), so that an explicit Hand back can give them back to the task.
 *
 * Taking over cuts the runtime off: every page closes on its side and, on hand-back, comes back as
 * a new page. Without this, the task's own page would then be one of the user's tabs and need an
 * approval to use again (ADR 0128). What is kept here is only what the task had when the user took
 * over, and a claim is honoured only
 *   - after the user's explicit Hand back (a timeout, a lost stream or a profile switch is not one),
 *   - within a short window after it,
 *   - once per tab, and
 *   - for a tab that was recorded here (a tab the user opened, or one lent with an approval, never is).
 * `clear()` is the end of the task: nothing recorded for an earlier task can be claimed by a later one.
 */
export interface OwnedClaim {
	/** The address the task last saw on the tab, to tell the model when the user moved it. */
	url: string;
	/** The order in which the task came to own the tab (the last of the claimed ones becomes the active page). */
	seq: number;
}

export class OwnedTabs {
	private readonly owned = new Map<string, OwnedClaim>();
	private until = 0;
	private seq = 0;
	/** Claimed since the last hand-back: the task owns such a tab again, but it is not claimed twice. */
	private readonly claimed = new Set<string>();

	private readonly now: () => number;
	private readonly windowMs: number;

	constructor(now: () => number = Date.now, windowMs = 15_000) {
		this.now = now;
		this.windowMs = windowMs;
	}

	/** The task came to own this tab. */
	own(id: string, url: string): void {
		this.owned.set(id, { url, seq: this.seq++ });
	}

	/** The tab the task owns moved (to keep the last address it saw). */
	moved(id: string, url: string): void {
		const entry = this.owned.get(id);
		if (entry) entry.url = url;
	}

	/** The task let this tab go (it was closed or dropped by the task). */
	disown(id: string): void {
		this.owned.delete(id);
	}

	/** The task ended: nothing is owned, and nothing can be claimed. */
	clear(): void {
		this.owned.clear();
		this.claimed.clear();
		this.until = 0;
	}

	/** The user took over: a claim from an earlier hand-back is over. */
	tookOver(): void {
		this.until = 0;
		this.claimed.clear();
	}

	/**
	 * The user handed the browser back. Only their explicit Hand back opens the window in which the
	 * task can claim its tabs; any other return to the agent forgets them.
	 */
	handedBack(explicit: boolean): void {
		this.claimed.clear();
		if (explicit) this.until = this.now() + this.windowMs;
		else this.clear();
	}

	/** Whether a claim could succeed now (cheap: the caller skips the work of identifying a page otherwise). */
	open(): boolean {
		if (this.until === 0) return false;
		if (this.now() >= this.until) {
			this.clear();
			return false;
		}
		return this.owned.size > 0;
	}

	/** The tab the task owned, once, inside the window after an explicit hand-back. */
	claim(id: string): OwnedClaim | undefined {
		if (!this.open() || this.claimed.has(id)) return undefined;
		const entry = this.owned.get(id);
		if (!entry) return undefined;
		this.owned.delete(id);
		this.claimed.add(id);
		return entry;
	}
}
