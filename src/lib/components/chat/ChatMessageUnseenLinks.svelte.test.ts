import ChatMessage from "./ChatMessage.svelte";
import MarkdownRenderer from "./MarkdownRenderer.svelte";
import { render } from "vitest-browser-svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 })));
afterEach(() => vi.unstubAllGlobals());

const content =
	"[found](https://site.org/a), [made up](https://www.site.org/b/?utm_source=x), " +
	"https://site.org/c and 【https://site.org/d】.";
const unseenLinks = ["https://site.org/b", "https://site.org/c", "https://site.org/d"];
const message = (extra: object = {}) => ({
	id: "m1",
	from: "assistant" as const,
	content,
	children: [],
	...extra,
});
const props = (extra: object = {}, loading = false) =>
	({ message: message(extra), loading, isLast: true, readOnly: false }) as never;

const MARK = "Not seen in this chat";
const marks = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-link-mark]")];
const note = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-link-note]");
const rendered = (el: HTMLElement) =>
	vi.waitFor(() => expect(el.querySelectorAll("a")).toHaveLength(4));
/** Long enough for a second render to have arrived, had one been asked for. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 300));

describe("links the chat never saw", () => {
	it("are marked, with one line under the answer", async () => {
		const { container } = await render(ChatMessage, props({ unseenLinks }));
		await vi.waitFor(() => expect(marks(container)).toHaveLength(3));
		expect(marks(container)[0].getAttribute("aria-label")).toBe(MARK);
		expect(marks(container)[0].getAttribute("title")).toBe(MARK);
		// Right after the listed links, none after the other.
		expect(
			marks(container).map((mark) => mark.previousElementSibling?.getAttribute("href"))
		).toEqual(["https://www.site.org/b/?utm_source=x", "https://site.org/c", "https://site.org/d"]);
		await vi.waitFor(() =>
			expect(getComputedStyle(note(container) as Element).display).toBe("flex")
		);
		expect(note(container)?.textContent).toContain("Links with this mark did not appear");
		expect(note(container)?.closest("[data-exclude-from-copy]")).not.toBeNull();
		expect(marks(container)[0].hasAttribute("data-exclude-from-copy")).toBe(true);
	});

	it("gives a chip the address without its line numbers", async () => {
		const { container } = await render(MarkdownRenderer, {
			content: "x 【4†https://site.org/d†L1-L3】",
			marks: { keys: unseenLinks, label: MARK },
		});
		await vi.waitFor(() => expect(marks(container)).toHaveLength(1));
		expect(container.querySelector("a")?.getAttribute("href")).toBe("https://site.org/d");
	});

	it("shows no line when no marked link is drawn", async () => {
		const { container } = await render(
			ChatMessage,
			props({ unseenLinks: ["https://site.org/elsewhere"] })
		);
		await rendered(container);
		expect(marks(container)).toHaveLength(0);
		expect(getComputedStyle(note(container) as Element).display).toBe("none");
	});

	it("are not marked while the answer is being written", async () => {
		const { container } = await render(ChatMessage, props({ unseenLinks }, true));
		await rendered(container);
		await settled();
		expect(marks(container)).toHaveLength(0);
		expect(note(container)).toBeNull();
	});

	it("are marked when the list arrives after the first render, also on a new mount", async () => {
		const first = await render(ChatMessage, props());
		await rendered(first.container);
		expect(marks(first.container)).toHaveLength(0);
		await first.rerender(props({ unseenLinks }));
		await vi.waitFor(() => expect(marks(first.container)).toHaveLength(3));
		await first.unmount();

		// The same text without a list is not painted from that render, nor the other way round.
		const plain = await render(MarkdownRenderer, { content });
		await rendered(plain.container);
		await settled();
		expect(marks(plain.container)).toHaveLength(0);
		await plain.unmount();
		const marked = await render(MarkdownRenderer, {
			content,
			marks: { keys: unseenLinks, label: MARK },
		});
		await vi.waitFor(() => expect(marks(marked.container)).toHaveLength(3));
	});

	it("never breaks a line between a link and its mark", async () => {
		const { container } = await render(MarkdownRenderer, {
			content: "aaaa [bbbb](https://site.org/b).",
			marks: { keys: unseenLinks, label: MARK },
		});
		await vi.waitFor(() => expect(marks(container)).toHaveLength(1));
		const link = container.querySelector("a") as HTMLElement;
		const svg = container.querySelector("[data-link-mark] svg") as SVGElement;
		// From the width the link, its mark and the full stop need.
		for (let width = 70; width <= 160; width += 2) {
			container.style.width = `${width}px`;
			const text = link.getBoundingClientRect();
			const icon = svg.getBoundingClientRect();
			expect(
				Math.abs(icon.top + icon.height / 2 - (text.top + text.height / 2)),
				`at ${width}px`
			).toBeLessThan(text.height / 2);
		}
	});
});
