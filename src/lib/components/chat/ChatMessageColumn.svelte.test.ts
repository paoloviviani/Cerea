import { describe, it, expect, vi } from "vitest";
import { markdownPoolReady } from "#lib/utils/markdownWorkerPool.ts";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import ChatMessageColumnTestHost from "./ChatMessageColumnTestHost.svelte";
import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

const user = (id: string, text: string): Message => ({
	id,
	from: "user",
	content: text,
	children: [],
});
const assistant = (id: string, text: string): Message => ({
	id,
	from: "assistant",
	content: text,
	children: [],
});

/** Long enough that a 320px column scrolls several screens. */
const long = (label: string) =>
	Array.from({ length: 40 }, (_, i) => `${label} line ${i + 1}`).join("\n");

function scroller(container: HTMLElement): HTMLElement {
	const el = container.querySelector('[aria-label="Chat messages"]');
	if (!(el instanceof HTMLElement)) throw new Error("no scroll container");
	return el;
}

// A cold or busy markdown worker answers late (CI's does). Every render result
// arrives this long after it was asked for, so the column is exercised the way
// a slow worker would show it, whatever the machine running the test. The mock
// also records which render each client is still waiting for, so a test can wait
// for the real event (every message holds its rendered blocks) instead of a
// guessed pause.
const waiting = vi.hoisted(() => new Map<number, number>());
vi.mock("#lib/utils/markdownWorkerPool.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/utils/markdownWorkerPool.ts")>();
	return {
		...actual,
		renderMarkdownBlocks: (...args: Parameters<typeof actual.renderMarkdownBlocks>) => {
			const [clientId, content, sources, streaming, onResult] = args;
			const requestId = actual.renderMarkdownBlocks(
				clientId,
				content,
				sources,
				streaming,
				(blocks, id) => {
					setTimeout(() => {
						onResult(blocks, id);
						if (waiting.get(clientId) === id) waiting.delete(clientId);
					}, 150);
				}
			);
			waiting.set(clientId, requestId);
			return requestId;
		},
		cancelMarkdownClient: (clientId: number) => {
			waiting.delete(clientId);
			actual.cancelMarkdownClient(clientId);
		},
	};
});

/** Resolves once the markdown worker is up and every message on screen has its
 * rendered blocks (no render still outstanding), then lets the layout settle
 * for a couple of frames. A cold worker takes the better part of a second to
 * boot, so the first renders land long after a fixed pause would have ended. */
async function rested(el: HTMLElement): Promise<void> {
	await markdownPoolReady();
	await vi.waitFor(() => expect(waiting.size).toBe(0), { timeout: 20_000 });
	let last = -1;
	for (let still = 0; still < 3;) {
		await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
		if (el.scrollHeight === last) still += 1;
		else {
			last = el.scrollHeight;
			still = 0;
		}
	}
}

async function settled(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("the scroller's top fade (phones, under the top bar)", () => {
	it("is off at the very top, so the first line stays whole, and on once scrolled", async () => {
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial: [user("u1", long("first prompt")), assistant("a1", long("first answer"))],
			page: [],
			onNearTop: vi.fn(),
		});
		const el = scroller(view.container);
		await settled();
		// a conversation opens scrolled to its end: already past the top
		expect(el.hasAttribute("data-top-fade")).toBe(true);

		// the reader scrolls up (a wheel first, so the column stops following the end)
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true, cancelable: true }));
		el.scrollTop = 0;
		el.dispatchEvent(new Event("scroll"));
		await settled();
		expect(el.hasAttribute("data-top-fade")).toBe(false);

		el.scrollTop = 120;
		el.dispatchEvent(new Event("scroll"));
		await settled();
		expect(el.hasAttribute("data-top-fade")).toBe(true);

		el.scrollTop = 0;
		el.dispatchEvent(new Event("scroll"));
		await settled();
		expect(el.hasAttribute("data-top-fade")).toBe(false);
	});
});

describe("the column's history-paging surface", () => {
	it("fires onScrollNearTop when the reader reaches the top, and not halfway down", async () => {
		const onNearTop = vi.fn();
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial: [user("u1", long("first prompt")), assistant("a1", long("first answer"))],
			page: [],
			onNearTop,
		});
		const el = scroller(view.container);
		await settled();

		el.scrollTop = el.scrollHeight;
		el.dispatchEvent(new Event("scroll"));
		await settled();
		expect(onNearTop).not.toHaveBeenCalled();

		el.scrollTop = 0;
		el.dispatchEvent(new Event("scroll"));
		await settled();
		expect(onNearTop).toHaveBeenCalled();
	});

	it("prepends the page above the transcript and holds the visible message where it was", async () => {
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial: [user("u2", long("second prompt")), assistant("a2", long("second answer"))],
			page: [user("u1", long("first prompt")), assistant("a1", long("first answer"))],
			onNearTop: () => {},
		});
		const el = scroller(view.container);
		// Measure only once the initial messages have their rendered markdown:
		// the swap from the fallback adds ~10px below the anchor, and a swap
		// landing between the "before" and "after" measurements (a cold worker
		// finishing booting) reads as the position not following the height.
		await rested(el);

		// Mid-transcript, on the second prompt: the position the prepend
		// must preserve. Scrolled with a wheel gesture behind it, as a
		// reader would: the scroll controller undoes a gesture-less jump
		// as a browser clamp while the fresh DOM is still "active".
		const anchor = view.container.querySelector('[data-message-id="u2"]');
		if (!(anchor instanceof HTMLElement)) throw new Error("no anchor message");
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true, cancelable: true }));
		el.scrollTop = 200;
		await settled();
		const before = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
		const topBefore = el.scrollTop;
		const heightBefore = el.scrollHeight;

		const host = view.component as unknown as {
			prependPage(): void;
			messageCount(): number;
		};
		// Tag the existing messages' nodes: a prepend must insert new DOM above
		// and leave these components alone (no remount, so no flash back to the
		// light markdown and no height swap below the reader).
		const tagged = ["u2", "a2"].map((id) => {
			const node = view.container.querySelector(`[data-message-id="${id}"]`) as HTMLElement;
			(node as HTMLElement & { __tag?: string }).__tag = id;
			return node;
		});
		host.prependPage();
		// At rest: the prepended messages' own markdown swap lands over the
		// following frames, and a check taken between a swap and the column's
		// same-frame correction would see the transient, not the outcome.
		await rested(el);
		for (const node of tagged) {
			const id = (node as HTMLElement & { __tag?: string }).__tag as string;
			expect(view.container.querySelector(`[data-message-id="${id}"]`)).toBe(node);
		}

		expect(host.messageCount()).toBe(4);
		// The page's own messages landed above.
		expect(view.container.querySelector('[data-message-id="u1"]')).not.toBeNull();
		// The visible message did not move… (re-queried: the turn
		// regrouping recreates message nodes across the boundary.)
		const anchorAfter = view.container.querySelector('[data-message-id="u2"]');
		if (!(anchorAfter instanceof HTMLElement)) throw new Error("anchor message lost");
		const after = anchorAfter.getBoundingClientRect().top - el.getBoundingClientRect().top;
		expect(Math.abs(after - before)).toBeLessThan(2);
		// …because the scroll position grew by the height added (up to the
		// settle follower's pixel rounding).
		expect(Math.abs(el.scrollTop - topBefore - (el.scrollHeight - heightBefore))).toBeLessThan(2);
	});

	it("keeps holding the visible message when a prepended message grows after the heights first rested", async () => {
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial: [user("u2", long("second prompt")), assistant("a2", long("second answer"))],
			page: [user("u1", long("first prompt")), assistant("a1", long("first answer"))],
			onNearTop: () => {},
		});
		const el = scroller(view.container);
		await rested(el);
		const anchor = view.container.querySelector('[data-message-id="u2"]');
		if (!(anchor instanceof HTMLElement)) throw new Error("no anchor message");
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true, cancelable: true }));
		el.scrollTop = 200;
		await settled();
		const before = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
		const host = view.component as unknown as { prependPage(): void };
		host.prependPage();
		await settled();

		// A prepended message's rendered markdown lands late and taller than
		// its fallback. Observers run in creation order within a frame, so one
		// registered here sees the column's own correction already applied:
		// the anchor must not have moved by the time the frame can paint.
		const first = view.container.querySelector('[data-message-id="u1"]');
		const anchorNow = view.container.querySelector('[data-message-id="u2"]');
		const content = first_wrapper(el);
		if (!(first instanceof HTMLElement) || !(anchorNow instanceof HTMLElement) || !content) {
			throw new Error("no messages");
		}
		let painted = Number.NaN;
		const probe = new ResizeObserver(() => {
			painted = anchorNow.getBoundingClientRect().top - el.getBoundingClientRect().top;
		});
		probe.observe(content);
		// Past the point where heights first came to rest (a cold worker can
		// answer well after that).
		await new Promise((r) => setTimeout(r, 900));
		// Native scroll anchoring absorbs growth only in part in real
		// browsers; switch it off so the column's own hold is what is measured.
		el.style.overflowAnchor = "none";
		first.style.paddingBottom = "37px";
		await new Promise((r) => setTimeout(r, 100));
		probe.disconnect();
		expect(Number.isNaN(painted)).toBe(false);
		expect(Math.abs(painted - before)).toBeLessThan(2);
	});
});

describe("the column's failed-turn banners", () => {
	it("starts only the most recent failed turn's banner expanded", async () => {
		const failed = (id: string, reason: string): Message => ({
			id,
			from: "assistant",
			content: "",
			children: [],
			updates: [{ type: MessageUpdateType.TurnState, state: "failed", serverNow: 0, reason }],
		});
		// Long enough to overflow one line, so each banner is expandable.
		const FIRST = "first failure: the provider's credits ran out. " + "x ".repeat(300);
		const SECOND = "second failure: still exhausted. " + "y ".repeat(300);
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial: [
				user("u1", "first prompt"),
				failed("a1", FIRST),
				user("u2", "again"),
				failed("a2", SECOND),
			],
			page: [],
		});
		await settled();

		const banners = view.container.querySelectorAll('[data-testid="turn-failed-reason"]');
		expect(banners).toHaveLength(2);
		const expanded = [...banners].filter(
			(b) =>
				b.querySelector('[data-testid="turn-failed-toggle"]')?.getAttribute("aria-expanded") ===
				"true"
		);
		expect(expanded).toHaveLength(1);
		// The open one is the newest failure; the older one keeps its whole
		// reason in the collapsed line's tooltip.
		expect(expanded[0]?.querySelector("[title]")?.getAttribute("title")).toBe(SECOND);
		const older = view.container.querySelector('[data-testid="turn-failed-reason"]');
		expect(older?.querySelector("[title]")?.getAttribute("title")).toBe(FIRST);
		expect(
			older?.querySelector('[data-testid="turn-failed-toggle"]')?.getAttribute("aria-expanded")
		).toBe("false");
	});
});

/** The element wrapping every turn: the one whose height follows the transcript's. */
function first_wrapper(scrollEl: HTMLElement): HTMLElement | null {
	const msg = scrollEl.querySelector("[data-message-id]");
	for (let n = msg?.parentElement; n && n !== scrollEl; n = n.parentElement) {
		if (n.parentElement === scrollEl || n.parentElement?.parentElement === scrollEl) return n;
	}
	return null;
}

describe("drawing only the newest turns of a long chat", () => {
	/** `count` turns of two one-line messages: `<prefix>u0`, `<prefix>a0`, … */
	const chat = (prefix: string, count: number): Message[] =>
		Array.from({ length: count }, (_, i) => [
			user(`${prefix}u${i}`, `${prefix} prompt ${i}`),
			assistant(`${prefix}a${i}`, `${prefix} answer ${i}`),
		]).flat();

	type Host = {
		setConversationKey(key: string): void;
		setMessages(messages: Message[]): void;
		append(...messages: Message[]): void;
	};

	const nodes = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-message-id]")];
	const ids = (root: HTMLElement) => nodes(root).map((n) => n.dataset.messageId as string);
	const node = (root: HTMLElement, id: string) =>
		root.querySelector<HTMLElement>(`[data-message-id="${id}"]`) as HTMLElement;
	const offset = (el: HTMLElement, target: HTMLElement) =>
		target.getBoundingClientRect().top - el.getBoundingClientRect().top;

	/** Scrolls as a reader does: with a wheel behind it. */
	function scrollAsReader(el: HTMLElement, top: number) {
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true, cancelable: true }));
		el.scrollTop = top;
	}

	async function open(initial: Message[], extra: Record<string, unknown> = {}) {
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial,
			page: [],
			drawNewestOnly: true,
			...extra,
		});
		const el = scroller(view.container);
		await rested(el);
		return { view, el, host: view.component as unknown as Host, root: view.container };
	}

	it("opens on the newest turns, at the bottom", async () => {
		const { el, root } = await open(chat("l", 60));
		expect(ids(root)).toHaveLength(40);
		expect(ids(root)[0]).toBe("lu40");
		expect(el.scrollHeight - el.clientHeight - el.scrollTop).toBeLessThan(2);
	});

	it("leaves a caller that does not ask for it (the agent panel) with everything mounted", async () => {
		const { el, root } = await open(chat("l", 60), { drawNewestOnly: false });
		expect(ids(root)).toHaveLength(120);
		scrollAsReader(el, 0);
		await settled();
		expect(ids(root)).toHaveLength(120);
	});

	it("draws older turns near the top, holding the visible message and keeping its node", async () => {
		const { el, root } = await open(chat("l", 60));
		const anchor = node(root, "lu40");
		const last = node(root, "la59");
		// Just inside the near-top zone, so one batch is enough.
		scrollAsReader(el, 300);
		const before = offset(el, anchor);
		await vi.waitFor(() => expect(ids(root)).toHaveLength(80));
		await rested(el);
		expect(ids(root)[0]).toBe("lu20");
		expect(node(root, "lu40")).toBe(anchor);
		expect(node(root, "la59")).toBe(last);
		expect(Math.abs(offset(el, anchor) - before)).toBeLessThan(2);

		scrollAsReader(el, 0);
		await vi.waitFor(() => expect(ids(root)).toHaveLength(120));
		expect(ids(root)[0]).toBe("lu0");
	});

	it("fills a window too short to scroll without being asked", async () => {
		const { el, root } = await open(chat("l", 60), { height: 2500 });
		await vi.waitFor(() => expect(ids(root).length).toBeGreaterThan(40));
		await rested(el);
		expect(ids(root).length === 120 || el.scrollTop > el.clientHeight).toBe(true);
		// Still following the end.
		expect(el.scrollHeight - el.clientHeight - el.scrollTop).toBeLessThan(2);
	});

	it.each([
		["short to long", chat("s", 2), chat("l", 60), 40],
		["long to short", chat("l", 60), chat("s", 2), 4],
		["long to long", chat("m", 90), chat("l", 60), 40],
	])(
		"switches %s, key first and messages after, without mounting more or less than the window",
		async (_, from, to, expected) => {
			const { el, root, host } = await open(from);
			const fresh = new Set(to.map((m) => m.id));
			const mounted = new Set<string>();
			const observer = new MutationObserver(() => {
				for (const id of ids(root)) if (fresh.has(id)) mounted.add(id);
			});
			observer.observe(root, { childList: true, subtree: true });
			host.setConversationKey("other");
			await settled();
			host.setMessages(to);
			await rested(el);
			observer.disconnect();
			expect(mounted.size).toBe(expected);
			expect(ids(root)).toHaveLength(expected);
		}
	);

	it("keeps the drawn turns when new ones arrive", async () => {
		const { el, root, host } = await open(chat("l", 60));
		const first = node(root, "lu40");
		host.append(...chat("n", 25));
		await rested(el);
		expect(ids(root)).toHaveLength(90);
		expect(node(root, "lu40")).toBe(first);
	});

	it("does not pull the view back from a message sent right after a reveal", async () => {
		const { el, root, host } = await open(chat("l", 60));
		scrollAsReader(el, 0);
		await vi.waitFor(() => expect(ids(root).length).toBeGreaterThan(40));
		await rested(el);
		(host as Host & { send(...messages: Message[]): void }).send(...chat("n", 1));
		await rested(el);
		await vi.waitFor(
			() => expect(el.scrollHeight - el.clientHeight - el.scrollTop).toBeLessThan(2),
			{
				timeout: 5000,
			}
		);
	});

	it("draws more for the previous-message button at the first drawn turn", async () => {
		const { view, el, root } = await open(chat("l", 60));
		scrollAsReader(el, el.scrollHeight - el.clientHeight - 800);
		const button = await vi.waitFor(() => {
			const found = view.container.querySelector<HTMLButtonElement>(
				'button[aria-label="Scroll to previous message"]'
			);
			if (!found) throw new Error("no button yet");
			return found;
		});
		expect(ids(root)).toHaveLength(40);
		// Clicked before the scroll event of this move is delivered.
		scrollAsReader(el, 0);
		button.click();
		expect(ids(root)).toHaveLength(80);
		await vi.waitFor(() => expect(Math.abs(offset(el, node(root, "lu39")))).toBeLessThan(80), {
			timeout: 5000,
		});
	});

	it.each([
		["ctrlKey", { ctrlKey: true }],
		["metaKey", { metaKey: true }],
	])("draws everything for the browser's find (%s), holding the position", async (_, mod) => {
		const { el, root } = await open(chat("l", 60));
		scrollAsReader(el, el.scrollHeight - el.clientHeight - 500);
		await settled();
		const anchor = node(root, "la55");
		const before = offset(el, anchor);
		const event = new KeyboardEvent("keydown", {
			key: "f",
			bubbles: true,
			cancelable: true,
			...mod,
		});
		document.body.dispatchEvent(event);
		// At once: the find box searches what is there when it opens.
		expect(ids(root)).toHaveLength(120);
		expect(event.defaultPrevented).toBe(false);
		await rested(el);
		expect(Math.abs(offset(el, anchor) - before)).toBeLessThan(2);
	});
});
