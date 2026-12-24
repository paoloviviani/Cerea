/**
 * Deleting a chat from the `/chats` list: the row's `⋯` menu offers Delete,
 * the same confirmation modal the sidebar's row menu opens stands between the
 * click and the request, and a confirmed delete takes the row out and tells
 * the sidebar's store.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { chatListBody } from "../__tests__/chatList.ts";

import ChatsList from "./ChatsList.svelte";
import { fakeEventFeed } from "#lib/stores/__tests__/fakeEventFeed.ts";
import { followChats } from "#lib/stores/chatFollow.ts";
import { renderWithApp, setPage } from "../__tests__/renderWithApp";
import {
	CONVERSATIONS_CONTEXT_KEY,
	newConversationsStore,
} from "#lib/stores/conversations.svelte.ts";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const ROWS = [
	{ id: "a1", title: "Budget talk", model: "m", updatedAt: new Date().toISOString() },
	{ id: "a2", title: "Trip plan", model: "m", updatedAt: new Date().toISOString() },
];

interface SeenCall {
	method: string;
	url: string;
	body?: string;
}

const text = () => document.body.textContent ?? "";

/** Open a row's `⋯` menu the way a pointer does, and return the item named `name`. */
async function menuItem(rowTitle: string, name: string): Promise<HTMLElement> {
	const trigger = document.body.querySelector(
		`[aria-label="Actions for ${rowTitle}"]`
	) as HTMLElement;
	if (!trigger) throw new Error(`no menu for ${rowTitle}`);
	trigger.dispatchEvent(
		new PointerEvent("pointerdown", {
			button: 0,
			bubbles: true,
			cancelable: true,
			pointerType: "mouse",
		})
	);
	let item: HTMLElement | undefined;
	await vi.waitFor(() => {
		item = [...document.body.querySelectorAll('[role="menuitem"]')].find((el) =>
			el.textContent?.includes(name)
		) as HTMLElement | undefined;
		if (!item) throw new Error(`no menu item ${name}`);
	});
	return item as HTMLElement;
}

describe("ChatsList delete", () => {
	let seen: SeenCall[];

	beforeEach(() => {
		seen = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.includes("/api/v3/projects")) return Response.json({ items: [], nextCursor: null });
				if (/\/api\/v3\/conversations\/[^/]+$/.test(url) && method === "DELETE") {
					seen.push({ method, url });
					return new Response(null, { status: 204 });
				}
				if (/\/api\/v3\/conversations\/[^/]+$/.test(url)) {
					return new Response("nope", { status: 404 });
				}
				return Response.json(chatListBody(ROWS));
			})
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("deletes from the row menu after the confirmation, and tells the sidebar", async () => {
		const convsStore = newConversationsStore();
		convsStore.init([
			{ id: "a1", title: "Budget talk", updatedAt: new Date() },
			{ id: "a2", title: "Trip plan", updatedAt: new Date() },
		]);
		await renderWithApp(ChatsList, {} as never, {
			context: new Map<unknown, unknown>([[CONVERSATIONS_CONTEXT_KEY, convsStore]]),
		});
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));

		(await menuItem("Budget talk", "Delete")).click();
		// The confirmation the sidebar's row menu opens, before anything is sent.
		await vi.waitFor(() => expect(text()).toContain("Delete chat"));
		expect(seen).toHaveLength(0);

		const confirm = [...document.body.querySelectorAll("button")].find(
			(b) =>
				b.textContent?.trim() === "Delete" && (b.checkVisibility?.() ?? b.offsetParent !== null)
		) as HTMLButtonElement;
		expect(confirm).not.toBeUndefined();
		confirm.click();

		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0].url).toMatch(/\/api\/v3\/conversations\/a1$/);
		await vi.waitFor(() => expect(text()).not.toContain("Budget talk"));
		expect(text()).toContain("Trip plan");
		expect(convsStore.list.some((conv) => String(conv.id) === "a1")).toBe(false);
	});

	it("keeps the search box pinned at the top of the scrolling list", async () => {
		const many = Array.from({ length: 60 }, (_, i) => ({
			id: `r${i}`,
			title: `Chat number ${i}`,
			model: "m",
			updatedAt: new Date().toISOString(),
		}));
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/projects")
					? Response.json({ items: [], nextCursor: null })
					: Response.json(chatListBody(many))
			)
		);
		await renderWithApp(ChatsList, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Chat number 59"));

		const bar = document.body.querySelector('[data-testid="chats-search-bar"]') as HTMLElement;
		const scroller = bar.parentElement as HTMLElement;
		// The test page gives the component no fixed height; give the scroller one.
		scroller.style.flex = "none";
		scroller.style.height = "300px";
		const top = () => bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
		expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
		scroller.scrollTop = scroller.scrollHeight;
		await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
		expect(Math.abs(top())).toBeLessThan(2);
	});

	it("leaves the row alone when the confirmation is cancelled", async () => {
		await renderWithApp(ChatsList, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));

		(await menuItem("Budget talk", "Delete")).click();
		await vi.waitFor(() => expect(text()).toContain("Delete chat"));
		const cancel = [...document.body.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === "Cancel"
		) as HTMLButtonElement;
		cancel.click();
		await vi.waitFor(() => expect(text()).not.toContain("Delete chat"));
		expect(seen).toHaveLength(0);
		expect(text()).toContain("Budget talk");
	});
});

describe("ChatsList tabs", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
		setPage({ url: "/" });
	});

	it("opens on the chats, with a second tab for the artifacts of chats outside projects", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/projects")
					? Response.json({ items: [], nextCursor: null })
					: Response.json(chatListBody(ROWS))
			)
		);
		await renderWithApp(ChatsList, {} as never);
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));
		const tabs = [...document.body.querySelectorAll('nav[aria-label="Chats sections"] a')];
		expect(tabs.map((a) => a.textContent?.trim())).toEqual(["Chats", "Artifacts", "Archived"]);
		expect(tabs[0].getAttribute("aria-current")).toBe("page");
		expect(tabs[1].getAttribute("href")).toBe("/chats?tab=artifacts");
		expect(tabs[2].getAttribute("href")).toBe("/chats?tab=archived");
		expect(document.body.querySelector('[data-testid="artifacts-list"]')).toBeNull();
	});

	it("?tab=artifacts lists the artifacts of the chats that are in no project", async () => {
		const asked: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/v3/artifacts")) {
					asked.push(url);
					return Response.json({
						items: [
							{
								kind: "file",
								name: "plan.pdf",
								identifier: "plan.pdf",
								type: "application/pdf",
								version: 1,
								versionCount: 1,
								conversationId: "a1",
								conversationTitle: "Trip plan",
								updatedAt: "2026-11-01T10:00:00Z",
								web: { sha256: "b".repeat(64) },
								size: 10,
							},
						],
						nextCursor: null,
					});
				}
				if (url.includes("/api/v3/projects")) return Response.json({ items: [], nextCursor: null });
				return Response.json(chatListBody(ROWS));
			})
		);
		await renderWithApp(ChatsList, {} as never, { page: { url: "/chats?tab=artifacts" } });
		await vi.waitFor(() => expect(text()).toContain("plan.pdf"));
		expect(asked[0]).toContain("projectId=none");
		expect(document.body.querySelector('[data-testid="chats-list"]')).toBeNull();
		const tabs = [...document.body.querySelectorAll('nav[aria-label="Chats sections"] a')];
		expect(tabs[1].getAttribute("aria-current")).toBe("page");
	});
});

describe("ChatsList archive", () => {
	let calls: SeenCall[];
	let listUrls: string[];

	beforeEach(() => {
		calls = [];
		listUrls = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.includes("/api/v3/projects")) return Response.json({ items: [], nextCursor: null });
				if (/\/api\/v3\/conversations\/[^/]+$/.test(url) && method === "PATCH") {
					calls.push({ method, url, body: String(init?.body) });
					return Response.json({ leftProject: false });
				}
				if (/\/api\/v3\/conversations\/[^/]+$/.test(url) && method === "DELETE") {
					calls.push({ method, url });
					return new Response(null, { status: 204 });
				}
				listUrls.push(url);
				return Response.json(
					chatListBody(
						url.includes("archived=true")
							? [{ ...ROWS[0], archivedAt: new Date().toISOString() }]
							: ROWS
					)
				);
			})
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
		setPage({ url: "/" });
	});

	it("offers Archive in a chat row's menu; the row leaves at once and the sidebar is told", async () => {
		const convsStore = newConversationsStore();
		convsStore.init([
			{ id: "a1", title: "Budget talk", updatedAt: new Date() },
			{ id: "a2", title: "Trip plan", updatedAt: new Date() },
		]);
		await renderWithApp(ChatsList, {} as never, {
			context: new Map<unknown, unknown>([[CONVERSATIONS_CONTEXT_KEY, convsStore]]),
		});
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));
		expect(listUrls[0]).not.toContain("archived");

		(await menuItem("Budget talk", "Archive")).click();
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].url).toMatch(/\/api\/v3\/conversations\/a1$/);
		expect(JSON.parse(calls[0].body as string)).toEqual({ archived: true });
		await vi.waitFor(() => expect(text()).not.toContain("Budget talk"));
		expect(text()).toContain("Trip plan");
		expect(convsStore.list.some((conv) => String(conv.id) === "a1")).toBe(false);
	});

	it("?tab=archived lists archived chats with Unarchive and Delete, and no Archive", async () => {
		await renderWithApp(ChatsList, {} as never, { page: { url: "/chats?tab=archived" } });
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));
		expect(listUrls[0]).toContain("archived=true");
		expect(text()).toContain("Archived chats");
		const tabs = [...document.body.querySelectorAll('nav[aria-label="Chats sections"] a')];
		expect(tabs[2].getAttribute("aria-current")).toBe("page");

		await menuItem("Budget talk", "Unarchive");
		const names = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) =>
			el.textContent?.trim()
		);
		expect(names).toEqual(["Unarchive", "Delete"]);
	});

	it("Unarchive sends { archived: false } and takes the row out of the Archived tab", async () => {
		await renderWithApp(ChatsList, {} as never, { page: { url: "/chats?tab=archived" } });
		await vi.waitFor(() => expect(text()).toContain("Budget talk"));
		(await menuItem("Budget talk", "Unarchive")).click();
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		expect(JSON.parse(calls[0].body as string)).toEqual({
			archived: false,
		});
		await vi.waitFor(() => expect(text()).not.toContain("Budget talk"));
		expect(text()).toContain("No archived chats");
	});
});

describe("ChatsList following changes made elsewhere", () => {
	beforeEach(() => vi.spyOn(Math, "random").mockReturnValue(0));
	afterEach(() => {
		setPage({ url: "/" });
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	it("replaces the Archived tab, sorted by archiving, with the fresh read", async () => {
		const archived = (id: string, title: string, minute: number, archivedMinute: number) => ({
			id,
			title,
			updatedAt: new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString(),
			archivedAt: new Date(Date.UTC(2026, 0, 2, 12, archivedMinute)).toISOString(),
		});
		// The row talked in longest ago was archived last: it comes first, and is then unarchived.
		let body = chatListBody(
			[archived("a2", "Old talk", 1, 5), archived("a1", "Recent talk", 9, 3)],
			"after-a1"
		);
		const feed = fakeEventFeed((url) =>
			url.includes("/api/v3/projects")
				? Response.json({ items: [], nextCursor: null })
				: Response.json(url.includes("cursor=") ? chatListBody([]) : body)
		);
		const stop = followChats(newConversationsStore());
		await renderWithApp(ChatsList, {} as never, { page: { url: "/chats?tab=archived" } });
		await vi.waitFor(() => expect(text()).toContain("Old talk"));
		await vi.waitFor(() => expect(feed.open()).toBe(1));
		body = chatListBody([archived("a1", "Recent talk", 9, 3)], "after-a1");
		feed.snapshot();
		await vi.waitFor(() => expect(text()).not.toContain("Old talk"), { timeout: 3000 });
		stop();
	});

	it("keeps the archived rows paged in below the fresh read, and those ticked", async () => {
		const all = Array.from({ length: 250 }, (_, i) => ({
			id: `z${String(999 - i)}`,
			title: `Archived ${i}.`,
			updatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
			// Two to a time, so that the id decides between them.
			archivedAt: new Date(Date.UTC(2026, 0, 2) - Math.floor((i + 1) / 2) * 1000).toISOString(),
		}));
		let reads = 0;
		const feed = fakeEventFeed((url) => {
			if (url.includes("/api/v3/projects")) return Response.json({ items: [], nextCursor: null });
			const params = new URL(url, location.origin).searchParams;
			const from = Number(params.get("cursor") ?? 0);
			if (params.get("limit") && params.get("archived")) reads += 1;
			const to = from + (params.get("limit") ? 100 : 50);
			return Response.json(chatListBody(all.slice(from, to), to < all.length ? String(to) : null));
		});
		const stop = followChats(newConversationsStore());
		await renderWithApp(ChatsList, {} as never, { page: { url: "/chats?tab=archived" } });
		// Each time the end of the list is in view, the next page is asked for.
		await vi.waitFor(
			() => {
				document.body.querySelector("ul")?.lastElementChild?.scrollIntoView();
				expect(text()).toContain("Archived 249.");
			},
			{ timeout: 10_000, interval: 300 }
		);
		await vi.waitFor(() => expect(feed.open()).toBe(1));
		(document.body.querySelector('[data-testid="chats-select"]') as HTMLElement).click();
		const checks = () => [
			...document.body.querySelectorAll<HTMLInputElement>('[data-testid="chats-row-check"]'),
		];
		await vi.waitFor(() => expect(checks()).toHaveLength(250));
		for (const at of [0, 99, 100, 249]) checks()[at].click();
		await vi.waitFor(() => expect(text()).toContain("4 selected"));

		all[0] = { ...all[0], title: "Archived, renamed." };
		feed.snapshot();
		await vi.waitFor(() => expect(text()).toContain("Archived, renamed."), { timeout: 3000 });
		expect(reads).toBe(1);
		expect(checks()).toHaveLength(250);
		expect(text()).toContain("4 selected");
		stop();
	}, 20_000);

	it("takes out a deleted chat and reads the others again", async () => {
		let rows = ROWS;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/projects")
					? Response.json({ items: [], nextCursor: null })
					: Response.json(chatListBody(rows))
			)
		);
		const feed = fakeEventFeed((url) =>
			url.includes("/api/v3/projects")
				? Response.json({ items: [], nextCursor: null })
				: Response.json(chatListBody(rows))
		);
		const convsStore = newConversationsStore();
		const stop = followChats(convsStore);
		await renderWithApp(ChatsList, {} as never, {
			context: new Map<unknown, unknown>([[CONVERSATIONS_CONTEXT_KEY, convsStore]]),
		});
		await vi.waitFor(() => expect(text()).toContain("Trip plan"));
		await vi.waitFor(() => expect(feed.open()).toBe(1));

		rows = [{ ...ROWS[0], title: "Budget, renamed" }];
		feed.send("conversation", { conversationId: "a2", change: "deleted" });
		feed.send("conversation", { conversationId: "a1", change: "renamed" });
		await vi.waitFor(() => expect(text()).toContain("Budget, renamed"), { timeout: 3000 });
		expect(text()).not.toContain("Trip plan");
		stop();
	});
});
