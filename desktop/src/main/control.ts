/**
 * Watch and take over. Cerea's browser runtime drives the panel through the bridge; while the
 * user has taken over, every command from it is refused with a message the agent can act on,
 * and the user's own input is the only thing that moves the page. Handing back lets the runtime
 * go on; it looks at the page afresh before each action, and an approval is bound to the page
 * address and element as they were, so nothing approved earlier can run on a page that moved on.
 */
import type { Gate } from "./cdpBridge.ts";

export type Mode = "agent" | "user";

/** Commands that only wire up the connection, allowed while the user drives. */
const ALWAYS = new Set([
	"Runtime.runIfWaitingForDebugger",
	"Target.setDiscoverTargets",
	"Browser.getVersion",
	"Browser.getWindowForTarget",
	"Browser.setDownloadBehavior",
	"Target.getBrowserContexts",
	"Target.getTargets",
]);

export const TAKEN_OVER_MESSAGE =
	"The user has taken over the browser and is using it themselves. Do nothing until they hand it back.";

export class Control implements Gate {
	mode: Mode = "agent";
	private lastActivity = Number.NEGATIVE_INFINITY;
	private lastCommand = Number.NEGATIVE_INFINITY;
	private lastRefused = Number.NEGATIVE_INFINITY;
	private listeners = new Set<() => void>();

	constructor(private readonly now: () => number = Date.now) {}

	onChange(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	// Gate.mode
	current(): Mode {
		return this.mode;
	}

	set(mode: Mode): void {
		if (mode === this.mode) return;
		this.mode = mode;
		this.emit();
	}

	private readonly identifyListeners = new Set<(nonce: string, targetId: string) => void>();

	/** Whoever streams the control state hears a page's answer to "who are you" (Gate.identify). */
	onIdentify(cb: (nonce: string, targetId: string) => void): () => void {
		this.identifyListeners.add(cb);
		return () => this.identifyListeners.delete(cb);
	}

	identify(nonce: string, targetId: string): void {
		for (const l of this.identifyListeners) l(nonce, targetId);
	}

	private explicit = false;

	/**
	 * The user pressed "Hand back to Cerea". Only this, and not a profile switch, a timeout or any
	 * other return to the agent, lets the task take back the tabs it owned before the take-over
	 * without asking again (ADR 0128): the change is announced to the runtime as an explicit
	 * hand-back, in the one emit it causes.
	 */
	handBack(): void {
		if (this.mode !== "user") return;
		this.explicit = true;
		try {
			this.set("agent");
		} finally {
			this.explicit = false;
		}
	}

	/** True only while `handBack()` is announcing its change. */
	get explicitHandBack(): boolean {
		return this.explicit;
	}

	/** The runtime sent something within the last 4 seconds. */
	get agentBusy(): boolean {
		return this.now() - this.lastActivity < 4000;
	}

	/** The runtime sent something within `ms` (a task between two steps counts as running). */
	recentlyActive(ms: number): boolean {
		return this.now() - this.lastActivity < ms;
	}

	/** A task is running: the runtime did something within the last 30 s (between steps it is quiet). */
	static readonly WORKING_MS = 30_000;
	get working(): boolean {
		return this.recentlyActive(Control.WORKING_MS);
	}

	/**
	 * What the header's "Browser working…" shows: a task is running and the user has not taken over.
	 * While the user is in control Cerea waits (the panel's status bar says so); the task is not over,
	 * so `working` stays true for the gates that read it.
	 */
	get agentWorking(): boolean {
		return this.working && this.mode !== "user";
	}

	/**
	 * Gate: a task is running, so a second runtime is refused (`CdpBridge.connect`). Only commands
	 * that came over the bridge count: the window browser's own `touch()` (it opens the panel before
	 * its runtime has even connected) must not make that runtime a newcomer to refuse.
	 */
	taskActive(): boolean {
		return this.now() - this.lastCommand < Control.WORKING_MS;
	}

	/**
	 * Gate: a newcomer was refused just now. Only the app's own window runtime's refusal is kept (the
	 * window browser words its failure with it); a refused galopin runtime is not its business.
	 */
	refused(windowRuntime: boolean): void {
		if (windowRuntime) this.lastRefused = this.now();
	}

	/** A runtime was refused within `ms`. */
	recentlyRefused(ms: number): boolean {
		return this.now() - this.lastRefused < ms;
	}

	private taskListeners = new Set<() => void>();
	private workingTimer?: NodeJS.Timeout;

	/** Called when the runtime starts on a task: its first sign after a quiet spell of 30 s or more. */
	onTaskStart(cb: () => void): () => void {
		this.taskListeners.add(cb);
		return () => this.taskListeners.delete(cb);
	}

	/** A sign of life that is not a command (the control stream connecting). */
	touch(): void {
		this.signal();
	}

	/** The runtime sent a command over the bridge. */
	activity(): void {
		this.lastCommand = this.now();
		this.signal();
	}

	/**
	 * The runtime ended its task (`end_task`): the browser is free for a newcomer at once, not 30 s
	 * later. `working` keeps its quiet timer, as before.
	 */
	taskEnded(): void {
		this.lastCommand = Number.NEGATIVE_INFINITY;
		this.emit();
	}

	private signal(): void {
		const was = this.agentBusy;
		const wasWorking = this.working;
		this.lastActivity = this.now();
		if (!wasWorking) for (const l of [...this.taskListeners]) l();
		if (!was || !wasWorking) this.emit();
		// One timer, moved on each sign of life: when it fires the task has been quiet for 30 s and the
		// "working" indicator goes. No polling.
		clearTimeout(this.workingTimer);
		this.workingTimer = setTimeout(() => this.emit(), Control.WORKING_MS + 50);
		this.workingTimer.unref();
	}

	/** Whether the browser panel is on screen: set by the app. Only then may a page bring itself to the front. */
	panelShowing: () => boolean = () => true;

	async pass(method: string): Promise<void> {
		if (method === "Page.bringToFront" && !this.panelShowing()) {
			throw new Error(
				"The browser panel is not showing, so a page cannot be brought to the front."
			);
		}
		if (this.mode === "user" && !ALWAYS.has(method)) throw new Error(TAKEN_OVER_MESSAGE);
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}
}
