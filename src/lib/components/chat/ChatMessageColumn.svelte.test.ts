import { describe, it, expect, vi } from "vitest";
import { tick } from "svelte";
import { markdownPoolReady } from "#lib/utils/markdownWorkerPool.ts";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import ChatMessageColumnTestHost from "./ChatMessageColumnTestHost.svelte";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";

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

describe("holding the view while older turns take their height", () => {
	/** Markdown that is much taller rendered than as its plain fallback, and
	 * distinct per message (identical text would come from the render cache). */
	const rich = (label: string) =>
		[
			`## Heading ${label}`,
			`| ${label} | value |\n| --- | --- |\n| one ${label} | 1 |\n| two ${label} | 2 |`,
			`\`\`\`js\nconst a = "${label}";\nconsole.log(a);\n\`\`\``,
			`- first ${label}\n- second ${label}\n- third ${label}`,
		].join("\n\n");

	const richChat = (prefix: string, count: number): Message[] =>
		Array.from({ length: count }, (_, i) => [
			user(`${prefix}u${i}`, `${prefix} prompt ${i}`),
			assistant(`${prefix}a${i}`, rich(`${prefix}${i}`)),
		]).flat();

	type Host = {
		setMessages(messages: Message[]): void;
		switchBranch(messages: Message[]): void;
	};

	const node = (root: HTMLElement, id: string) =>
		root.querySelector<HTMLElement>(`[data-message-id="${id}"]`) as HTMLElement;
	const count = (root: HTMLElement) => root.querySelectorAll("[data-message-id]").length;
	const offset = (el: HTMLElement, target: Element) =>
		target.getBoundingClientRect().top - el.getBoundingClientRect().top;
	const frames = async (n = 3) => {
		for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
	};
	const wheel = (el: HTMLElement) =>
		el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true, cancelable: true }));
	/** The first message that starts inside the view: the one being read. */
	const reading = (el: HTMLElement) =>
		[...el.querySelectorAll<HTMLElement>("[data-message-id]")].find(
			(m) => offset(el, m) >= 0
		) as HTMLElement;

	async function open(initial: Message[]) {
		const view = await renderWithApp(ChatMessageColumnTestHost, {
			initial,
			page: [],
			drawNewestOnly: true,
		});
		const el = scroller(view.container);
		await rested(el);
		// Safari has no native scroll anchoring to absorb any of this.
		(first_wrapper(el) as HTMLElement).style.overflowAnchor = "none";
		return { el, root: view.container, host: view.component as unknown as Host };
	}

	/** The reader goes near the top, and one more batch is drawn. */
	async function reveal(el: HTMLElement, root: HTMLElement) {
		wheel(el);
		el.scrollTop = 300;
		await vi.waitFor(() => expect(count(root)).toBe(80), { interval: 5 });
	}

	it("does not pull back a reader who scrolls on with no new input event", async () => {
		const { el, root } = await open(richChat("a", 60));
		await reveal(el, root);
		await rested(el);
		// A touch flick or a dragged scrollbar: only scroll events.
		el.scrollTop += 700;
		await frames();
		const seen = reading(el);
		const before = offset(el, seen);
		node(root, "aa59").style.paddingBottom = "37px";
		await frames();
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(2);
	});

	it("keeps holding after a wheel tick while the new markdown lands", async () => {
		const { el, root } = await open(richChat("b", 60));
		await reveal(el, root);
		wheel(el);
		const anchor = node(root, "bu40");
		const before = offset(el, anchor);
		const height = el.scrollHeight;
		await rested(el);
		// The markdown did land late (and here is shorter than its fallback).
		expect(Math.abs(el.scrollHeight - height)).toBeGreaterThan(200);
		expect(Math.abs(offset(el, anchor) - before)).toBeLessThan(2);
	});

	it("holds what a reader in the new batch sees, whatever grows above or below", async () => {
		const { el, root } = await open(richChat("c", 60));
		await reveal(el, root);
		await rested(el);
		wheel(el);
		el.scrollTop -= 900;
		await frames();
		const seen = reading(el);
		expect(Number(seen.dataset.messageId?.slice(2))).toBeLessThan(40);
		const before = offset(el, seen);

		node(root, "ca20").style.paddingBottom = "53px";
		await frames();
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(2);
		node(root, "ca59").style.paddingBottom = "41px";
		await frames();
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(2);

		// Inside the message that crosses the top edge, above that edge.
		const parts = [...el.querySelectorAll<HTMLElement>("[data-message-id] h2")];
		const above = parts.filter((h) => offset(el, h) < 0).at(-1) as HTMLElement;
		const after = parts.find((h) => offset(el, h) >= 0) as HTMLElement;
		const straddling = above.closest("[data-message-id]") as HTMLElement;
		expect(offset(el, straddling)).toBeLessThan(0);
		const heading = offset(el, after);
		above.style.paddingBottom = "29px";
		await frames();
		expect(Math.abs(offset(el, after) - heading)).toBeLessThan(2);
	});

	it.each([
		["its text", 40],
		["its bottom padding", 6],
	])("holds what is below a message as its markdown lands, the top edge in %s", async (_, px) => {
		const p = `k${px}`;
		const { el, root } = await open(richChat(p, 60));
		await reveal(el, root);
		// A little into the newest of the messages just drawn, not rendered yet.
		const straddling = node(root, `${p}a39`);
		el.scrollTop += offset(el, straddling) + straddling.offsetHeight - px;
		const below = node(root, `${p}u40`);
		const before = offset(el, below);
		const height = straddling.offsetHeight;
		await rested(el);
		expect(Math.abs(straddling.offsetHeight - height)).toBeGreaterThan(20);
		expect(Math.abs(offset(el, below) - before)).toBeLessThan(2);
	});

	it.each([
		["a branch switch", "switchBranch"],
		["a regenerate", "setMessages"],
	] as const)("keeps the message in view over %s onto a shorter path", async (_, how) => {
		const prefix = how === "switchBranch" ? "d" : "e";
		const all = richChat(prefix, 60);
		const { el, root, host } = await open(all);
		wheel(el);
		el.scrollTop = node(root, `${prefix}u45`).offsetTop;
		await frames();
		const anchor = node(root, `${prefix}a45`);
		const before = offset(el, anchor);
		host[how]([...all.slice(0, 109), assistant(`${prefix}new`, rich(`${prefix} new`))]);
		await rested(el);
		expect(node(root, `${prefix}new`)).not.toBeNull();
		expect(Math.abs(offset(el, anchor) - before)).toBeLessThan(2);
		expect(count(root)).toBe(30);
	});

	it.each(
		[150, 300, 450].flatMap((distance) => [
			["a prepended page", distance],
			["the browser's find", distance],
		])
	)(
		"keeps a reader in place over %s that shrinks above them, %i px from the end",
		async (how, distance) => {
			const paged = how === "a prepended page";
			const prefix = `${paged ? "p" : "q"}${distance}`;
			const all = richChat(prefix, 60);
			const view = await renderWithApp(ChatMessageColumnTestHost, {
				initial: paged ? all.slice(80) : all,
				page: paged ? all.slice(0, 80) : [],
				drawNewestOnly: !paged,
			});
			const el = scroller(view.container);
			await rested(el);
			(first_wrapper(el) as HTMLElement).style.overflowAnchor = "none";
			const fromEnd = () => el.scrollHeight - el.clientHeight - el.scrollTop;
			wheel(el);
			el.scrollTop = el.scrollHeight - el.clientHeight - Number(distance);
			await frames();
			// The message crossing the top edge: this near the end none may start in view.
			const read = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find(
				(m) => m.getBoundingClientRect().bottom > el.getBoundingClientRect().top
			) as HTMLElement;
			const id = read.dataset.messageId as string;
			const before = offset(el, node(view.container, id));
			if (paged) (view.component as unknown as { prependPage(): void }).prependPage();
			else
				document.body.dispatchEvent(
					new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true })
				);
			await rested(el);
			expect(count(view.container)).toBe(120);
			expect(Math.abs(offset(el, node(view.container, id)) - before)).toBeLessThan(2);
			expect(fromEnd()).toBeGreaterThan(Number(distance) - 2);
		}
	);

	it("opens an edit where the message was, also while the view is held", async () => {
		const { el, root } = await open(richChat("m", 60));
		await reveal(el, root);
		await rested(el);
		el.scrollTop += offset(el, node(root, "mu40")) + 4;
		await frames();
		expect(el.style.overflowAnchor).toBe("none");
		const before = offset(el, node(root, "mu40"));
		const edit = node(root, "mu40").querySelector<HTMLElement>('[title="Edit"]');
		if (!edit) throw new Error("no edit button");
		edit.click();
		await vi.waitFor(() => expect(node(root, "mu40").querySelector("textarea")).not.toBeNull());
		await frames(5);
		expect(Math.abs(offset(el, node(root, "mu40")) - before)).toBeLessThan(2);
	});

	it("leaves a reader who jumps far where they landed when a height changes in that frame", async () => {
		const { el, root } = await open(richChat("z", 60));
		await reveal(el, root);
		await rested(el);
		wheel(el);
		el.scrollTop = 1000;
		const seen = reading(el);
		const before = offset(el, seen);
		// Above where the reader was, below where they are now.
		node(root, "za35").style.paddingBottom = "60px";
		expect(offset(el, node(root, "za35"))).toBeGreaterThan(el.clientHeight);
		await frames(4);
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(2);
	});

	it("holds the place of a reader who jumps down when a height above changes in that frame", async () => {
		const { el, root } = await open(richChat("y", 60));
		await reveal(el, root);
		await rested(el);
		wheel(el);
		el.scrollTop += 3 * el.clientHeight;
		const seen = reading(el);
		const before = offset(el, seen);
		node(root, "ya22").style.paddingBottom = "60px";
		await frames(4);
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(2);
	});

	it("does not drift over many small height changes above", async () => {
		const { el, root } = await open(richChat("i", 60));
		await reveal(el, root);
		await rested(el);
		const seen = reading(el);
		const before = offset(el, seen);
		const above = node(root, "ia30");
		for (let i = 1; i <= 60; i++) {
			above.style.paddingBottom = `${i * 0.4}px`;
			await frames(2);
		}
		expect(Math.abs(offset(el, seen) - before)).toBeLessThan(1);
	});

	it("writes nothing while only the reader scrolls, where positions are whole pixels", async () => {
		const { el, root } = await open(richChat("j", 60));
		const real = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
		if (!real?.set || !real.get) throw new Error("no scrollTop");
		await reveal(el, root);
		await rested(el);
		let writes = 0;
		// As WebKit does: the fraction of a written position is dropped.
		Object.defineProperty(el, "scrollTop", {
			configurable: true,
			get: () => real.get?.call(el),
			set: (top: number) => {
				writes += 1;
				real.set?.call(el, Math.trunc(top));
			},
		});
		node(root, "ja30").style.paddingBottom = "20.7px";
		await vi.waitFor(() => expect(writes).toBe(1));
		for (let i = 0; i < 8; i++) {
			real.set.call(el, el.scrollTop + 10);
			await frames(2);
		}
		expect(writes).toBe(1);
		Reflect.deleteProperty(el, "scrollTop");
	});

	it("turns native anchoring off for the hold and back on after it", async () => {
		const { el, root } = await open(richChat("f", 60));
		await reveal(el, root);
		expect(el.style.overflowAnchor).toBe("none");
		await rested(el);
		await vi.waitFor(() => expect(el.style.overflowAnchor).toBe("auto"), { timeout: 8000 });
	});

	it("draws one batch at a time under a finger when the position write is lost", async () => {
		const { el, root } = await open(richChat("g", 80));
		const real = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
		if (!real?.set || !real.get) throw new Error("no scrollTop");
		const touch = new Touch({ identifier: 1, target: el, clientX: 200, clientY: 100 });
		el.dispatchEvent(new TouchEvent("touchstart", { touches: [touch], bubbles: true }));
		wheel(el);
		el.scrollTop = 0;
		// As iOS does under a finger: writes are dropped.
		Object.defineProperty(el, "scrollTop", {
			configurable: true,
			get: () => real.get?.call(el),
			set: () => {},
		});
		await vi.waitFor(() => expect(count(root)).toBe(80));
		// The finger keeps moving: scroll events away from anything written here.
		for (let i = 0; i < 20; i++) {
			const move = new Touch({ identifier: 1, target: el, clientX: 200, clientY: 100 + i * 5 });
			el.dispatchEvent(new TouchEvent("touchmove", { touches: [move], bubbles: true }));
			real.set.call(el, i % 2 ? 0 : 40);
			await new Promise((r) => setTimeout(r, 30));
		}
		expect(count(root)).toBe(80);
		Reflect.deleteProperty(el, "scrollTop");
		el.dispatchEvent(new TouchEvent("touchend", { touches: [], bubbles: true }));
	});

	const asking = (message: Message): Message => ({
		...message,
		updates: [
			{
				type: MessageUpdateType.Elicitation,
				subtype: MessageElicitationUpdateType.Request,
				request: {
					elicitationId: "ask",
					toolCallId: "call",
					serverName: "Server",
					toolName: "tool",
					message: "Go on?",
					mode: "form",
					fields: [],
				},
			} as unknown as MessageUpdate,
		],
	});

	it("draws nothing for a card that is gone again before it could be drawn", async () => {
		const all = richChat("j", 60);
		const { root, host } = await open(all);
		host.setMessages([...all.slice(0, 61), asking(all[61]), ...all.slice(62)]);
		await tick();
		host.setMessages([...all]);
		await frames();
		expect(count(root)).toBe(40);
	});

	it("draws a card that turns up above the window, holding the view", async () => {
		const all = richChat("h", 60);
		const { el, root, host } = await open(all);
		wheel(el);
		el.scrollTop = node(root, "hu50").offsetTop;
		await frames();
		const anchor = node(root, "ha50");
		const before = offset(el, anchor);
		host.setMessages([
			...all.slice(0, 61),
			asking(all[61]),
			...all.slice(62),
			user("hmore", "more"),
		]);
		await vi.waitFor(() => expect(node(root, "hu30")).not.toBeNull());
		await rested(el);
		expect(Math.abs(offset(el, anchor) - before)).toBeLessThan(2);
	});
});
