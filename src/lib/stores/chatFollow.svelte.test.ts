import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatListBody } from "#lib/components/__tests__/chatList.ts";
import { fakeEventFeed } from "./__tests__/fakeEventFeed";
import { archivedHere, followChats, holdChats, readingEverything } from "./chatFollow.ts";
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
		// No spreading of reads and reconnections: the timings here are exact.
		vi.spyOn(Math, "random").mockReturnValue(0);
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

	it("takes a chat moved out of a project elsewhere out of it here", async () => {
		convs.init([{ ...row("b", 2), projectId: "p", unread: true }, row("a", 1)], null);
		change("b", "moved");
		await vi.waitFor(() => expect(reads).toHaveLength(1));
		await vi.waitFor(() => expect(convs.list[0].projectId).toBeUndefined());
		expect(convs.list[0].unread).toBeUndefined();
	});

	it("does not take out a chat unarchived here on a late `archived` event", async () => {
		archivedHere("a", false);
		change("a", "archived");
		await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 2000 });
		await settle();
		expect(convs.list.map((c) => c.id)).toEqual(["b", "a"]);
	});

	/** Back from hidden with a change waiting, and no `resync` yet. */
	async function comeBack(own: () => Promise<unknown>) {
		change("a", "renamed");
		await settle(50);
		setHidden(true);
		readingEverything(own());
		setHidden(false);
		await vi.waitFor(() => expect(feed.open()).toBe(1));
	}

	it("leaves a change heard before the app's own read to that read", async () => {
		const release = holdChats();
		await comeBack(() => Promise.resolve());
		release();
		await settle(1500);
		expect(reads).toEqual([]);
		// Heard after that: read.
		change("a", "renamed");
		await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 2000 });
	});

	it("reads after all when the app's own read failed", async () => {
		const release = holdChats();
		await comeBack(() => Promise.reject(new Error("offline")));
		release();
		await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 2000 });
	});

	it.each([
		["has answered", () => Promise.resolve()],
		["never answers", () => new Promise(() => {})],
	])("reads after a resync when the app's own read %s", async (_, own) => {
		readingEverything(own());
		feed.snapshot();
		await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 2000 });
	});

	it("does not keep a new event waiting behind a retry", async () => {
		let asked = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				asked += 1;
				return Response.json({}, { status: 500 });
			})
		);
		vi.useFakeTimers();
		change("b", "renamed");
		// Two failures: the next try is four seconds off.
		await vi.advanceTimersByTimeAsync(1000);
		await vi.advanceTimersByTimeAsync(2500);
		expect(asked).toBe(2);
		change("a", "renamed");
		await vi.advanceTimersByTimeAsync(1100);
		expect(asked).toBe(3);
		vi.useRealTimers();
	});

	/** The list reads fail until `up` is called. */
	function outage() {
		let down = true;
		let asked = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes("/events")) return new Response("", { status: 503 });
				asked += 1;
				return down
					? Response.json({}, { status: 500 })
					: Response.json(chatListBody(listed(...server)));
			})
		);
		return { up: () => void (down = false), asked: () => asked };
	}

	/** In steps, so that an answer is read at about the time it was asked for. */
	async function pass(ms: number) {
		for (let done = 0; done < ms; done += 100) await vi.advanceTimersByTimeAsync(100);
	}

	it("does not use up the retries on rounds that events start early", async () => {
		const list = outage();
		server = [row("c", 3), ...server];
		vi.useFakeTimers();
		feed.snapshot();
		for (let second = 0; second < 3; second += 1) {
			await pass(1000);
			change("x", "archived");
		}
		await pass(5000);
		list.up();
		// Within the stream's 20 s of silence, after which it would reconnect and resync.
		await pass(10_000);
		expect(convs.list.map((c) => c.id)).toEqual(["c", "b", "a"]);
		vi.useRealTimers();
	});

	it("keeps what it gave up on for the next event", async () => {
		const list = outage();
		server = [row("c", 3), ...server];
		vi.useFakeTimers();
		feed.snapshot();
		await pass(16_000);
		expect(list.asked()).toBe(4);
		list.up();
		// No timer of its own. All within the stream's 20 s of silence.
		await pass(2000);
		expect(list.asked()).toBe(4);
		// An `archived` event alone reads nothing: the reset it carries does.
		change("x", "archived");
		await pass(1500);
		expect(list.asked()).toBe(5);
		expect(convs.list.map((c) => c.id)).toEqual(["c", "b", "a"]);
		vi.useRealTimers();
	});

	it.each([
		[2, 3, undefined],
		[99, 4, "Old"],
	])("tries a failed read again, a few times (%i failures)", async (failing, attempts, title) => {
		let asked = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes("/events")) return new Response("", { status: 503 });
				asked += 1;
				return asked > failing
					? Response.json(chatListBody(listed(...server)))
					: Response.json({}, { status: 500 });
			})
		);
		convs.update("b", { title: "Old" });
		vi.useFakeTimers();
		change("b", "renamed");
		// The event comes through the stream's reader.
		await vi.advanceTimersByTimeAsync(1000);
		expect(asked).toBe(1);
		expect(convs.titles.b).toBe("Old");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(asked).toBe(attempts);
		expect(convs.titles.b).toBe(title);
		vi.useRealTimers();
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
