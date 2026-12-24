import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatListBody } from "#lib/components/__tests__/chatList.ts";
import { fakeEventFeed } from "./__tests__/fakeEventFeed";
import { followChats, holdChats } from "./chatFollow.ts";
import { newConversationsStore } from "./conversations.svelte.ts";
import { projectsTreeCache, clearProjectsCache } from "./projectsTreeCache.svelte.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute));
const row = (id: string, minute: number, title = id) => ({
	id,
	title,
	updatedAt: at(minute),
	lastActivityAt: at(minute),
});
const listed = (...rows: ReturnType<typeof row>[]) =>
	rows.map((r) => ({
		...r,
		updatedAt: r.updatedAt.toISOString(),
		lastActivityAt: r.lastActivityAt.toISOString(),
	}));

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

let hidden = false;
function setHidden(value: boolean) {
	hidden = value;
	document.dispatchEvent(new Event("visibilitychange"));
}

describe("following chats changed elsewhere", () => {
	let server = [row("b", 2), row("a", 1)];
	let reads: string[] = [];
	let feed: ReturnType<typeof fakeEventFeed>;
	let stop: () => void;
	const convs = newConversationsStore();

	const change = (id: string, kind: string) =>
		feed.send("conversation", { conversationId: id, change: kind });

	beforeEach(async () => {
		hidden = false;
		Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
		server = [row("b", 2), row("a", 1)];
		reads = [];
		feed = fakeEventFeed((url) => {
			reads.push(url);
			return Response.json(chatListBody(listed(...server)));
		});
		convs.init([row("b", 2), row("a", 1)], null);
		stop = followChats(convs);
		await vi.waitFor(() => expect(feed.open()).toBe(1));
	});

	afterEach(() => {
		stop();
		Reflect.deleteProperty(document, "hidden");
		clearProjectsCache();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("takes out a deleted chat without reading the list", async () => {
		projectsTreeCache.chats = { p: [{ id: "a", title: "a", model: "m", updatedAt: "" }] };
		change("a", "deleted");
		await vi.waitFor(() => expect(convs.list.map((c) => c.id)).toEqual(["b"]));
		expect(projectsTreeCache.chats.p).toEqual([]);
		expect(reads).toEqual([]);
	});

	it("reads once for a burst, and at most once a second", async () => {
		server = [row("c", 3), row("b", 2, "Renamed"), row("a", 1)];
		change("c", "created");
		change("b", "renamed");
		await vi.waitFor(() => expect(convs.list.map((c) => c.title)).toEqual(["c", "Renamed", "a"]));
		expect(reads).toHaveLength(1);
		change("b", "renamed");
		await settle(400);
		expect(reads).toHaveLength(1);
		await vi.waitFor(() => expect(reads).toHaveLength(2), { timeout: 2000 });
	});

	it("reads once when the stream says it may have missed something", async () => {
		server = [row("c", 3), ...server];
		feed.snapshot();
		await vi.waitFor(() => expect(convs.list).toHaveLength(3));
		await settle(1200);
		expect(reads).toHaveLength(1);
	});

	it("reads nothing while the page is hidden, and once when it is back", async () => {
		change("a", "renamed");
		setHidden(true);
		await settle(1300);
		expect(reads).toEqual([]);
		setHidden(false);
		await vi.waitFor(() => expect(feed.open()).toBe(1));
		feed.snapshot();
		await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 3000 });
		await settle(1200);
		expect(reads).toHaveLength(1);
	});

	it("holds the list still while a row is being renamed", async () => {
		const release = holdChats();
		server = [row("c", 3), ...server];
		change("c", "created");
		await settle(300);
		expect(reads).toEqual([]);
		release();
		await vi.waitFor(() => expect(convs.list).toHaveLength(3), { timeout: 2000 });
	});

	it("keeps the rows paged in below what it reads, and their cursor", () => {
		const paged = newConversationsStore();
		paged.init([row("c", 3), row("b", 2), row("a", 1)], "after-a");
		const kept = paged.list[2];
		paged.follow({ chats: [row("d", 4), row("c", 3)], nextCursor: "after-c" });
		expect(paged.list.map((c) => c.id)).toEqual(["d", "c", "b", "a"]);
		expect(paged.list[3]).toBe(kept);
		expect(paged.nextCursor).toBe("after-a");
		// All of it in one read: what is not there is gone.
		paged.follow({ chats: [row("d", 4)], nextCursor: null });
		expect(paged.list.map((c) => c.id)).toEqual(["d"]);
		expect(paged.nextCursor).toBeNull();
	});
});
