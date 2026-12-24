import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage } from "vitest/browser";
import { createRawSnippet } from "svelte";
import { render } from "vitest-browser-svelte";
import SidePane from "./SidePane.svelte";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { paneHistory } from "#lib/utils/paneHistory.svelte.ts";

const children = createRawSnippet(() => ({
	render: () => `<div data-testid="view-body">the view</div>`,
}));
const actions = createRawSnippet(() => ({
	render: () => `<button type="button">Reload</button>`,
}));

/** On a phone the pane slides in: a click on a button that still moves can miss it. */
async function settled() {
	const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
	// The slide starts a moment after the render.
	await frame();
	await frame();
	await Promise.all(document.getAnimations().map((animation) => animation.finished));
	await frame();
}

async function mount(props: Record<string, unknown> = {}) {
	sidePane.open = true;
	const screen = await render(SidePane, { label: "Tasks", children, ...props });
	await settled();
	return screen;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
	sidePane.reset();
	await browserPage.viewport(1200, 800);
});

describe("SidePane desktop frame", () => {
	it("is a labelled column with the wash, rounded edge and breathing gap", async () => {
		const screen = await mount();
		const aside = screen.getByRole("complementary", { name: "Tasks" }).element();
		expect(aside.className).toContain("rounded-l-xl");
		expect(aside.className).toContain("bg-linear-to-r");
		expect(aside.className).toContain("my-1.5");
		await expect.element(screen.getByTestId("view-body")).toBeVisible();
		// No title, no frame header: the view owns its own (artifact panel).
		expect(screen.container.querySelector("[data-testid='side-pane-header']")).toBeNull();
	});

	it("draws a header on opt-in, with the title, the view's actions and a working close", async () => {
		const screen = await mount({ title: "Changes", actions });
		const header = screen.getByTestId("side-pane-header");
		await expect.element(header).toMatchTextContent("Changes");
		await expect.element(screen.getByRole("button", { name: "Reload" })).toBeVisible();
		expect(header.element().getBoundingClientRect().height).toBe(44);
		await screen.getByRole("button", { name: "Close Tasks" }).click();
		expect(sidePane.open).toBe(false);
	});

	it("keeps the view's body fully inside the frame under the header", async () => {
		const screen = await mount({ title: "Changes" });
		const aside = screen.getByRole("complementary").element().getBoundingClientRect();
		const body = screen.getByTestId("view-body").element().getBoundingClientRect();
		expect(body.top).toBeGreaterThanOrEqual(aside.top + 44);
		expect(body.bottom).toBeLessThanOrEqual(aside.bottom);
	});

	it("closes on Escape, except when escape is disabled or already consumed", async () => {
		await mount();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
		expect(sidePane.open).toBe(false);

		sidePane.open = true;
		const consumed = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
		consumed.preventDefault();
		window.dispatchEvent(consumed);
		expect(sidePane.open).toBe(true);
	});

	it("ignores Escape while the view has disabled it", async () => {
		await mount({ escapeDisabled: true });
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
		expect(sidePane.open).toBe(true);
	});

	it("opens at the default split — about a third of the window — until a drag overrides it", async () => {
		const screen = await mount();
		const aside = screen.getByRole("complementary", { name: "Tasks" }).element() as HTMLElement;
		expect(aside.style.width).toBe("33vw");
		sidePane.setWidth(500);
		await tick();
		expect(aside.style.width).toBe("500px");
		sidePane.resetWidth();
		await tick();
		expect(aside.style.width).toBe("33vw");
	});

	it("resets a dragged width on double-click of the handle", async () => {
		const screen = await mount();
		sidePane.setWidth(500);
		await tick();
		expect(sidePane.widthPx).toBe(500);
		const handle = screen.getByRole("separator").element();
		handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(sidePane.widthPx).toBeNull();
	});

	it("shows the grip only on hover, and blue while dragging", async () => {
		const screen = await mount();
		const grip = screen.getByTestId("side-pane-grip").element();
		expect(grip.className).toContain("opacity-0");
		expect(grip.className).toContain("group-hover:opacity-100");
		const handle = screen.getByRole("separator").element();
		handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
		await tick();
		expect(screen.getByTestId("side-pane-grip").element().className).toContain(
			"bg-accent-solid/60"
		);
		handle.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
	});
});

describe("SidePane on a phone", () => {
	let pushes: number[];
	let pops: number[];
	beforeEach(async () => {
		await browserPage.viewport(400, 800);
		pushes = [];
		pops = [];
		paneHistory.reset();
		paneHistory.useAdapter({
			push: (step) => pushes.push(step),
			go: (delta) => pops.push(delta),
		});
	});
	afterEach(() => {
		paneHistory.reset();
		document.documentElement.classList.remove("side-pane-open");
	});

	it("is a labelled dialog over the whole viewport, with no backdrop", async () => {
		const screen = await mount();
		const dialog = screen.getByRole("dialog", { name: "Tasks" });
		await expect.element(dialog).toBeVisible();
		expect(screen.container.querySelector("aside")).toBeNull();
		await vi.waitFor(() => {
			const r = (dialog.element() as HTMLElement).getBoundingClientRect();
			expect(r.left).toBe(0);
			expect(r.top).toBe(0);
			expect(r.width).toBe(window.innerWidth);
			expect(r.height).toBe(window.innerHeight);
		});
		// Only the header's Close: the old backdrop button is gone.
		expect(screen.getByRole("button", { name: "Close Tasks" }).elements()).toHaveLength(1);
		// The page behind does not scroll.
		expect(document.documentElement.classList.contains("side-pane-open")).toBe(true);
	});

	it("carries the frame header with the title, the view's actions, Back and Close", async () => {
		const screen = await mount({ title: "Files", actions });
		await expect.element(screen.getByTestId("side-pane-header")).toMatchTextContent("Files");
		await expect.element(screen.getByRole("button", { name: "Reload" })).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Back" })).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Close Tasks" })).toBeVisible();
		// Back on the left, Close on the right.
		const back = screen.getByRole("button", { name: "Back" }).element().getBoundingClientRect();
		const close = screen
			.getByRole("button", { name: "Close Tasks" })
			.element()
			.getBoundingClientRect();
		expect(back.left).toBeLessThan(close.left);
	});

	it("shows the view's mobileTitle when it draws its own header on a wide screen", async () => {
		const screen = await mount({ mobileTitle: "Landing page" });
		await expect.element(screen.getByTestId("side-pane-header")).toMatchTextContent("Landing page");
	});

	it("closes from the X, from any step", async () => {
		const screen = await mount({ title: "Files" });
		sidePane.setViewBack(() => {});
		await screen.getByRole("button", { name: "Close Tasks" }).click();
		expect(sidePane.open).toBe(false);
	});

	it("goes back one step at a time with the arrow, and closes at the root", async () => {
		const screen = await mount({ title: "Files" });
		let steps = 1;
		sidePane.setViewBack(() => {
			steps -= 1;
			sidePane.setViewBack(null);
		});
		await screen.getByRole("button", { name: "Back" }).click();
		expect(steps).toBe(0);
		expect(sidePane.open).toBe(true);
		await screen.getByRole("button", { name: "Back" }).click();
		expect(sidePane.open).toBe(false);
	});

	it("goes back to the deliverables list when the view was opened from it", async () => {
		sidePane.openLibrary();
		sidePane.openArtifact("report", null);
		expect(sidePane.depth).toBe(1);
		const screen = await render(SidePane, { label: "Tasks", children, title: "Report" });
		await settled();
		await screen.getByRole("button", { name: "Back" }).click();
		expect(sidePane.view).toBe("library");
		expect(sidePane.open).toBe(true);
		expect(sidePane.depth).toBe(0);
	});

	it("closes on Escape", async () => {
		await mount();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
		expect(sidePane.open).toBe(false);
	});

	it("moves focus into the pane when it opens, and back to the opener when it closes", async () => {
		const opener = document.createElement("button");
		opener.textContent = "Open pane";
		document.body.append(opener);
		opener.focus();
		const screen = await mount();
		await expect.element(screen.getByRole("dialog", { name: "Tasks" })).toHaveFocus();
		sidePane.close();
		screen.unmount();
		await vi.waitFor(() => expect(document.activeElement).toBe(opener));
		opener.remove();
	});

	it("does not move the pane on a swipe", async () => {
		const screen = await mount();
		const dialog = screen.getByRole("dialog", { name: "Tasks" }).element() as HTMLElement;
		await vi.waitFor(() => expect(dialog.getBoundingClientRect().left).toBe(0));
		dialog.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10 }));
		dialog.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300 }));
		dialog.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 300 }));
		expect(sidePane.open).toBe(true);
		expect(dialog.getBoundingClientRect().left).toBe(0);
	});

	it("pushes one history entry when it opens, one more per step, and pops them all on close", async () => {
		const screen = await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		sidePane.setViewBack(() => sidePane.setViewBack(null));
		await vi.waitFor(() => expect(pushes).toEqual([1, 2]));
		await screen.getByRole("button", { name: "Close Tasks" }).click();
		await vi.waitFor(() => expect(pops).toEqual([-2]));
	});

	it("keeps its entries when the window is widened with the pane open, and pops them when it closes", async () => {
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		await browserPage.viewport(1200, 800);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(pops).toEqual([]);
		expect(sidePane.open).toBe(true);
		sidePane.close();
		await vi.waitFor(() => expect(pops).toEqual([-1]));
	});

	it("the phone's own Back does what the arrow does: a step, then close", async () => {
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		let stepped = false;
		sidePane.setViewBack(() => {
			stepped = true;
			sidePane.setViewBack(null);
		});
		await vi.waitFor(() => expect(pushes).toEqual([1, 2]));
		paneHistory.observe(1); // the user pressed Back
		expect(stepped).toBe(true);
		expect(sidePane.open).toBe(true);
		await vi.waitFor(() => expect(sidePane.depth).toBe(0));
		paneHistory.observe(0); // and again
		expect(sidePane.open).toBe(false);
		expect(pops).toEqual([]); // the browser already popped them; nothing more to pop
	});

	const useStillOurEntry = (restored: number[]) =>
		paneHistory.useAdapter({
			push: (step) => pushes.push(step),
			go: (delta) => pops.push(delta),
			restore: (step) => restored.push(step),
			// The browser's own entry is still the pane's: a reload of the data is not a Back.
			entryStep: () => 1,
		});

	it("a dropped page state reads as Back, unless the pane itself asked for the reload", async () => {
		const restored: number[] = [];
		useStillOurEntry(restored);
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		sidePane.view = "files";
		// The file list is not held through reloads: a load that drops the state closes it.
		paneHistory.observe(0);
		expect(sidePane.open).toBe(false);
		expect(restored).toEqual([]);
	});

	it("keeps the pane through a reload it asked for (holdThrough), and puts its state back", async () => {
		const restored: number[] = [];
		useStillOurEntry(restored);
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		await paneHistory.holdThrough(async () => {
			paneHistory.observe(0);
		});
		expect(sidePane.open).toBe(true);
		expect(restored).toEqual([1]);
	});

	it("keeps a view that follows work through a reload nobody asked it about", async () => {
		const restored: number[] = [];
		useStillOurEntry(restored);
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		for (const view of ["subAgent", "backgroundTask", "library"] as const) {
			sidePane.view = view;
			paneHistory.observe(0);
			expect(sidePane.open).toBe(true);
		}
		expect(restored).toEqual([1, 1, 1]);
	});

	it("keeps a file preview and an artifact through a reload, and still takes a real Back", async () => {
		const restored: number[] = [];
		useStillOurEntry(restored);
		sidePane.openPreview({ kind: "pdf", title: "a.pdf", content: "data:application/pdf;base64," });
		await mount();
		for (const view of ["preview", "artifact"] as const) {
			sidePane.view = view;
			paneHistory.observe(0);
			expect(sidePane.open).toBe(true);
		}
		expect(restored).toEqual([1, 1]);
		// The user's own Back: the browser is on an entry that is not the pane's.
		paneHistory.useAdapter({ push: () => {}, go: () => {}, entryStep: () => 0 });
		paneHistory.observe(0);
		expect(sidePane.open).toBe(false);
	});

	it("asks again when the unsaved-edits guard refuses the phone's Back, and keeps its entry", async () => {
		await mount({ title: "Files" });
		await vi.waitFor(() => expect(pushes).toEqual([1]));
		sidePane.view = "files";
		sidePane.filesLeaveGuard = () => false;
		paneHistory.observe(0);
		expect(sidePane.open).toBe(true);
		await vi.waitFor(() => expect(pushes).toEqual([1, 1]));
		sidePane.filesLeaveGuard = () => true;
		paneHistory.observe(0);
		expect(sidePane.open).toBe(false);
	});

	it("asks before the X and the arrow close it too", async () => {
		const screen = await mount({ title: "Files" });
		sidePane.view = "files";
		let allow = false;
		sidePane.filesLeaveGuard = () => allow;
		await screen.getByRole("button", { name: "Close Tasks" }).click();
		await screen.getByRole("button", { name: "Back" }).click();
		expect(sidePane.open).toBe(true);
		allow = true;
		await screen.getByRole("button", { name: "Back" }).click();
		expect(sidePane.open).toBe(false);
	});
});

describe("SidePane expand", () => {
	it("has an Expand button only when the view asks for it, and says Collapse once expanded", async () => {
		const plain = await mount({ title: "Tasks" });
		expect(plain.container.querySelector("[data-testid='side-pane-expand']")).toBeNull();
		plain.unmount();
		sidePane.view = "files";
		const screen = await mount({ title: "Files", expandable: true });
		const button = screen.getByTestId("side-pane-expand");
		await expect.element(button).toMatchTextContent("Expand");
		await button.click();
		await expect.element(button).toMatchTextContent("Collapse");
		const aside = screen.getByRole("complementary", { name: "Tasks" }).element();
		expect((aside as HTMLElement).dataset.expanded).toBe("true");
		expect(getComputedStyle(aside).position).toBe("absolute");
	});
});
