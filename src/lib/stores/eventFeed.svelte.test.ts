import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { resetAppResume } from "#lib/utils/appResume.ts";
import { cameOver, fakeEventFeed } from "./__tests__/fakeEventFeed.ts";
import {
	coalesced,
	eventFeed,
	feedBusy,
	feedCovers,
	subscribeFeed,
	type FeedEvent,
} from "./eventFeed.svelte.ts";

let hidden = false;
const show = (value: boolean) => {
	hidden = !value;
	document.dispatchEvent(new Event("visibilitychange"));
};
let server: ReturnType<typeof fakeEventFeed>;
const releases: (() => void)[] = [];
const heard: FeedEvent[] = [];
const listen = (passive = false) => {
	const release = subscribeFeed((event) => heard.push(event), { passive });
	releases.push(release);
	return release;
};
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
	Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
	hidden = false;
	heard.length = 0;
	// The spreading of reads and reconnections is at its least; the tests that are about it say.
	vi.spyOn(Math, "random").mockReturnValue(0);
	resetCodeReauth();
	resetAppResume();
	server = fakeEventFeed();
});

afterEach(() => {
	vi.restoreAllMocks();
	releases.splice(0).forEach((release) => release());
	Reflect.deleteProperty(document, "hidden");
	vi.useRealTimers();
	vi.unstubAllGlobals();
	resetCodeReauth();
});

describe("the one event stream", () => {
	it("is open only while something subscribes, and once for all of them", async () => {
		await tick();
		expect(server.state.attempts).toBe(0);
		const a = listen();
		const b = listen();
		await tick();
		expect(server.state.attempts).toBe(1);
		a();
		await tick();
		expect(server.open()).toBe(1);
		b();
		await tick(120_000);
		expect(server.open()).toBe(0);
		expect(server.state.attempts).toBe(1);
	});

	it.each(["http/1.1", ""])("stays closed when the page came over %j", async (protocol) => {
		cameOver(protocol);
		listen();
		await tick(120_000);
		show(false);
		show(true);
		window.dispatchEvent(new Event("online"));
		await tick(120_000);
		expect(server.state.attempts).toBe(0);
		expect(eventFeed.healthy).toBe(false);
	});

	it.each(["h2", "h3"])("opens when the page came over %s", async (protocol) => {
		cameOver(protocol);
		listen();
		await tick();
		expect(server.state.attempts).toBe(1);
	});

	it("is not opened by a passive listener, which hears what others opened it for", async () => {
		listen(true);
		await tick();
		expect(server.state.attempts).toBe(0);
		const other = subscribeFeed(() => {});
		releases.push(other);
		await tick();
		server.snapshot();
		await tick();
		expect(heard).toEqual([{ kind: "resync" }]);
		other();
		expect(server.open()).toBe(0);
	});

	it("is opened anew when the network changes, not when the window is focused", async () => {
		listen();
		await tick();
		server.snapshot();
		await tick();
		window.dispatchEvent(new Event("focus"));
		document.dispatchEvent(new Event("visibilitychange"));
		await tick();
		expect(server.state.attempts).toBe(1);
		await tick(3000);
		window.dispatchEvent(new Event("online"));
		await tick();
		expect(eventFeed.healthy).toBe(false);
		expect(server.state.attempts).toBe(2);
		expect(server.open()).toBe(1);
	});

	it("replaces a new connection once, when it is 3 s old, however often the network changes", async () => {
		listen();
		await tick(1000);
		for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("online"));
		await tick(1900);
		expect(server.state.attempts).toBe(1);
		await tick(200);
		expect(server.state.attempts).toBe(2);
		await tick(10_000);
		expect(server.state.attempts).toBe(2);
		expect(server.open()).toBe(1);
	});

	it("drops a delayed replacement with the last subscriber", async () => {
		const release = listen();
		await tick();
		window.dispatchEvent(new Event("online"));
		release();
		listen();
		await tick(10_000);
		expect(server.state.attempts).toBe(2);
	});

	it("keeps the wait after failures when the network changes", async () => {
		server.state.refuse = { status: 502 };
		listen();
		await tick(2000 + 4000);
		expect(server.state.attempts).toBe(3);
		server.state.refuse = null;
		await tick(8000);
		expect(server.state.attempts).toBe(4);
		await tick(3000);
		window.dispatchEvent(new Event("online"));
		await tick();
		expect(server.state.attempts).toBe(5);
		server.state.refuse = { status: 502 };
		server.end();
		// The fourth failure in a row, not the first.
		await tick(15_900);
		expect(server.state.attempts).toBe(5);
		await tick(100);
		expect(server.state.attempts).toBe(6);
	});

	it("is closed while the tab is hidden", async () => {
		listen();
		await tick();
		server.snapshot();
		await tick();
		expect(eventFeed.healthy).toBe(true);
		show(false);
		expect(eventFeed.healthy).toBe(false);
		expect(server.open()).toBe(0);
		await tick(120_000);
		expect(server.state.attempts).toBe(1);
		show(true);
		await tick();
		expect(server.open()).toBe(1);
	});

	it("is healthy from a snapshot with agents, and says to read everything", async () => {
		listen();
		await tick();
		expect(eventFeed.healthy).toBe(false);
		expect(feedCovers(Date.now())).toBe(false);
		server.snapshot([{ computerId: "c1", agentId: "s1", state: "running" }]);
		await tick();
		expect(heard).toEqual([{ kind: "resync" }]);
		expect(feedCovers(Date.now())).toBe(true);
		expect(feedCovers(Date.now() - 61_000)).toBe(false);
		expect(feedBusy("c1")).toBe(true);
		server.send("agent", { computerId: "c1", agentId: "s1", state: "idle" });
		await tick();
		expect(feedBusy("c1")).toBe(false);
	});

	it("is not healthy without agents in the snapshot", async () => {
		listen();
		await tick();
		server.send("snapshot", { replies: [], approvals: [], tasks: [] });
		await tick();
		expect(eventFeed.healthy).toBe(false);
	});

	it("is opened again when the server ends it, and says to read everything again", async () => {
		listen();
		await tick();
		server.snapshot();
		await tick(15_000);
		server.heartbeat();
		server.end();
		await tick();
		expect(eventFeed.healthy).toBe(false);
		await tick(1000);
		expect(server.state.attempts).toBe(2);
		server.snapshot();
		await tick();
		expect(heard).toEqual([{ kind: "resync" }, { kind: "resync" }]);
	});

	it("is dropped after 20 s without a byte, and subscribers read at once", async () => {
		listen();
		await tick();
		server.snapshot();
		await tick(15_000);
		server.heartbeat();
		await tick(19_000);
		expect(server.open()).toBe(1);
		expect(eventFeed.healthy).toBe(true);
		await tick(1500);
		expect(eventFeed.healthy).toBe(false);
		expect(heard).toEqual([{ kind: "resync" }, { kind: "resync" }]);
		await tick(1000);
		expect(server.state.attempts).toBe(2);
	});

	it("spreads the reopening and the read after it", async () => {
		vi.mocked(Math.random).mockReturnValue(0.8);
		listen();
		await tick();
		server.snapshot();
		await tick(700);
		expect(heard).toEqual([]);
		await tick(100);
		expect(heard).toEqual([{ kind: "resync" }]);
		await tick(15_000);
		server.end();
		// 1 s and 0.8 of half of it again.
		await tick(1300);
		expect(server.state.attempts).toBe(1);
		await tick(100);
		expect(server.state.attempts).toBe(2);
	});

	it("spreads the wait after a failure", async () => {
		vi.mocked(Math.random).mockReturnValue(1);
		server.state.refuse = { status: 502 };
		listen();
		await tick(2900);
		expect(server.state.attempts).toBe(1);
		await tick(100);
		expect(server.state.attempts).toBe(2);
	});

	it("waits longer after each failure, up to a minute", async () => {
		server.state.refuse = { status: 404 };
		listen();
		await tick();
		const waits = [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000];
		for (const [i, wait] of waits.entries()) {
			await tick(wait - 100);
			expect(server.state.attempts).toBe(i + 1);
			await tick(100);
			expect(server.state.attempts).toBe(i + 2);
		}
		expect(eventFeed.healthy).toBe(false);
	});

	it("tries at once when the app comes back, after a failure", async () => {
		server.state.refuse = { status: 502 };
		listen();
		await tick(2000);
		expect(server.state.attempts).toBe(2);
		window.dispatchEvent(new Event("online"));
		await tick();
		expect(server.state.attempts).toBe(3);
	});

	it("waits as told when refused for the stream limit, whatever comes back", async () => {
		server.state.refuse = { status: 429, headers: { "retry-after": "10" } };
		listen();
		await tick();
		window.dispatchEvent(new Event("online"));
		await tick(9000);
		expect(server.state.attempts).toBe(1);
		await tick(1000);
		expect(server.state.attempts).toBe(2);
		expect(eventFeed.healthy).toBe(false);
	});

	it("stops counting as healthy when the sign-in grows old", async () => {
		listen();
		await tick();
		server.snapshot();
		server.send("reauth_required", { code: "reauth_required" });
		await tick();
		expect(eventFeed.healthy).toBe(false);
		expect(codeReauth.required).toBe(true);
	});
});

describe("a coalesced read", () => {
	it("runs one at a time, and once more for whatever asked meanwhile", async () => {
		let running = 0;
		let reads = 0;
		const { run, busy } = coalesced(async () => {
			expect(++running).toBe(1);
			reads += 1;
			await new Promise((resolve) => setTimeout(resolve, 100));
			running -= 1;
		});
		const all = [run(), run(), run(), run()];
		expect(busy()).toBe(true);
		await tick(1000);
		await Promise.all(all);
		expect(reads).toBe(2);
		expect(busy()).toBe(false);
	});
});
