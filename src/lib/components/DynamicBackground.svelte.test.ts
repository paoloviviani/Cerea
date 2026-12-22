import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import DynamicBackground from "./DynamicBackground.svelte";
import { PATTERN_OFF_QUERY } from "#lib/utils/palettes.ts";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** The frames asked for and not yet run: one while the loop runs, none while it is stopped. */
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

function runFrame() {
	const due = [...frames.values()];
	frames.clear();
	for (const callback of due) callback(performance.now());
}

/** A system setting the test can flip, as window.matchMedia reports it. */
function mediaQuery() {
	const listeners = new Set<() => void>();
	return {
		matches: false,
		addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
		removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
		listeners,
		set(matches: boolean) {
			this.matches = matches;
			for (const listener of listeners) listener();
		},
	};
}
let motion: ReturnType<typeof mediaQuery>;
let patternOff: ReturnType<typeof mediaQuery>;

/** The fill of every dot and the width of every stroke drawn since the last clear. */
let fills: string[];
let strokes: number[];
function clearDrawn() {
	fills.length = 0;
	strokes.length = 0;
}

function setTabHidden(hidden: boolean) {
	Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
	frames = new Map();
	nextFrame = 0;
	fills = [];
	strokes = [];
	motion = mediaQuery();
	patternOff = mediaQuery();
	const real = window.matchMedia.bind(window);
	vi.stubGlobal("matchMedia", (query: string) =>
		query === REDUCED_MOTION ? motion : query === PATTERN_OFF_QUERY ? patternOff : real(query)
	);
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++nextFrame, callback);
		return nextFrame;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
	vi.spyOn(CanvasRenderingContext2D.prototype, "fill").mockImplementation(function (
		this: CanvasRenderingContext2D
	) {
		fills.push(String(this.fillStyle));
	});
	vi.spyOn(CanvasRenderingContext2D.prototype, "stroke").mockImplementation(function (
		this: CanvasRenderingContext2D
	) {
		strokes.push(this.lineWidth);
	});
});

afterEach(() => {
	Reflect.deleteProperty(document, "hidden");
	document.documentElement.removeAttribute("data-accent");
	document.documentElement.style.removeProperty("--colour-accent-solid");
	document.documentElement.style.removeProperty("--colour-accent");
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("DynamicBackground", () => {
	it("runs its loop by default", async () => {
		await render(DynamicBackground);
		expect(frames.size).toBe(1);
		runFrame();
		expect(frames.size).toBe(1);
		expect(fills.length).toBeGreaterThan(0);
	});

	it("does not run while the pattern is off, and starts when it comes back", async () => {
		patternOff.matches = true;
		await render(DynamicBackground);
		expect(frames.size).toBe(0);
		expect(fills).toHaveLength(0);
		patternOff.set(false);
		expect(frames.size).toBe(1);
		patternOff.set(true);
		expect(frames.size).toBe(0);
	});

	it("stops on one static frame when reduced motion turns on, and resumes when it turns off", async () => {
		await render(DynamicBackground);
		clearDrawn();
		motion.set(true);
		expect(frames.size).toBe(0);
		expect(fills.length).toBeGreaterThan(0);
		motion.set(false);
		expect(frames.size).toBe(1);
	});

	it("redraws the static frame in the new colour when the accent changes", async () => {
		const root = document.documentElement;
		root.style.setProperty("--colour-accent-solid", "#112233");
		root.style.setProperty("--colour-accent", "#112233");
		motion.matches = true;
		await render(DynamicBackground);
		clearDrawn();
		root.style.setProperty("--colour-accent-solid", "#ff0000");
		root.style.setProperty("--colour-accent", "#ff0000");
		root.setAttribute("data-accent", "rose");
		await vi.waitFor(() => expect(fills.length).toBeGreaterThan(0));
		expect(fills.every((fill) => fill.startsWith("rgba(255,"))).toBe(true);
		expect(frames.size).toBe(0);
	});

	it("stops while the tab is hidden and resumes when it is shown", async () => {
		await render(DynamicBackground);
		setTabHidden(true);
		expect(frames.size).toBe(0);
		// A setting changing behind a hidden tab must not restart it.
		motion.set(false);
		expect(frames.size).toBe(0);
		setTabHidden(false);
		expect(frames.size).toBe(1);
	});

	it("keeps no ripple from a click made while the loop is stopped", async () => {
		await render(DynamicBackground);
		setTabHidden(true);
		window.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, clientY: 50 }));
		clearDrawn();
		setTabHidden(false);
		runFrame();
		// A ripple's ring is the only 1.5px stroke.
		expect(strokes).not.toContain(1.5);
	});

	/** Draws one frame and says whether any dot is lit by a pointer (brighter than the resting 0.35). */
	function lit() {
		clearDrawn();
		runFrame();
		return fills.some((fill) => !fill.endsWith(" 0.35)"));
	}

	function moveToCentre() {
		window.dispatchEvent(
			new PointerEvent("pointermove", {
				clientX: window.innerWidth / 2,
				clientY: window.innerHeight / 2,
			})
		);
	}

	const releases: [string, () => void][] = [
		[
			"a touch lifts",
			() => window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch" })),
		],
		[
			"a pen is cancelled",
			() => window.dispatchEvent(new PointerEvent("pointercancel", { pointerType: "pen" })),
		],
		[
			"the mouse leaves the page",
			() => document.body.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })),
		],
		["the window loses focus", () => window.dispatchEvent(new Event("blur"))],
	];
	it.each(releases)("lets go of the pointer when %s", async (_, release) => {
		await render(DynamicBackground);
		moveToCentre();
		expect(lit()).toBe(true);
		release();
		expect(lit()).toBe(false);
	});

	it("keeps the pointer after a mouse click, and between elements", async () => {
		await render(DynamicBackground);
		moveToCentre();
		window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" }));
		document.body.dispatchEvent(
			new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.documentElement })
		);
		expect(lit()).toBe(true);
	});

	it("asks for no more frames after it is unmounted", async () => {
		const screen = await render(DynamicBackground);
		await screen.unmount();
		expect(frames.size).toBe(0);
		expect(motion.listeners.size).toBe(0);
		expect(patternOff.listeners.size).toBe(0);
		setTabHidden(false);
		window.dispatchEvent(new Event("resize"));
		expect(frames.size).toBe(0);
	});
});
