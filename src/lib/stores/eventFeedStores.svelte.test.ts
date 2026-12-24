/** What the lists of coding agents do with the event stream, and without it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeAsks, useCodeAsks } from "#lib/stores/codeAsks.svelte.ts";
import {
	codeDeviceList,
	dropCodeDevice,
	useCodeDevicePoll,
} from "#lib/stores/codeDeviceList.svelte.ts";
import {
	codeTreeCache,
	dropCachedTree,
	useCodeTreePoll,
} from "#lib/stores/codeTreeCache.svelte.ts";
import { watchScheduleAttention } from "#lib/stores/scheduleAttention.svelte.ts";
import { subscribeFeed } from "#lib/stores/eventFeed.svelte.ts";
import { fakeEventFeed } from "./__tests__/fakeEventFeed.ts";

const fake = vi.hoisted(() => ({
	/** Each read of a computer's asks, by computer. */
	reads: [] as string[],
	/** Asks by computer. */
	asks: {} as Record<string, string[]>,
	/** How long a computer takes; `Infinity` answers only when cut off. */
	slowMs: {} as Record<string, number>,
	cut: [] as string[],
	trees: [] as string[],
	lists: 0,
	/** Reads that fail, so many times: of the computer list, of a computer's asks or tree. */
	failLists: 0,
	listMs: 0,
	failAsks: {} as Record<string, number>,
	failTrees: {} as Record<string, number>,
	/** Computers listed as offline. */
	offline: new Set<string>(),
	/** How long a computer's tree takes. */
	treeMs: {} as Record<string, number>,
	partial: new Set<string>(),
	schedules: 0,
	open: new Set<string>(),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listPendingApprovals: async (deviceId: string, { signal }: { signal: AbortSignal }) => {
		fake.reads.push(deviceId);
		if (fake.failAsks[deviceId]) {
			fake.failAsks[deviceId] -= 1;
			throw new Error("unreachable");
		}
		const asks = fake.asks[deviceId] ?? [];
		const ms = fake.slowMs[deviceId] ?? 0;
		if (ms) {
			await new Promise<void>((resolve, reject) => {
				if (ms !== Infinity) setTimeout(resolve, ms);
				signal.addEventListener("abort", () => {
					fake.cut.push(deviceId);
					reject(new DOMException("aborted", "AbortError"));
				});
			});
		}
		return {
			permissions: asks.map((id) => ({
				sessionId: id,
				sessionTitle: id,
				workspaceId: "w1",
				request: { id: `perm-${id}`, tool: "bash", patterns: [], always: [] },
			})),
			questions: [],
			complete: !fake.partial.has(deviceId),
		};
	},
	listWorkspaces: async () => ({ workspaces: [] }),
	listAgents: async (deviceId: string) => {
		fake.trees.push(deviceId);
		const ms = fake.treeMs[deviceId];
		if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
		if (fake.failTrees[deviceId]) {
			fake.failTrees[deviceId] -= 1;
			throw new Error("unreachable");
		}
		return { agents: [] };
	},
	listDevices: async () => {
		fake.lists += 1;
		if (fake.listMs) await new Promise((resolve) => setTimeout(resolve, fake.listMs));
		if (fake.failLists) {
			fake.failLists -= 1;
			throw new Error("unreachable");
		}
		return {
			devices: ["a", "b"].map((id) => ({ ...(box(id) as object), online: !fake.offline.has(id) })),
		};
	},
	listSchedules: async () => {
		fake.schedules += 1;
		return { schedules: [] };
	},
}));

vi.mock("#lib/codeAgentStream.ts", () => ({
	async *codeAgentStream(_device: string, session: string, signal: AbortSignal) {
		fake.open.add(session);
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
		fake.open.delete(session);
		yield* [];
	},
}));

const box = (id: string) => ({ id, name: id, status: "paired", online: true }) as never;

let server: ReturnType<typeof fakeEventFeed>;
const releases: (() => void)[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** The stream is up, with what each computer is at. */
const connect = async (running: string[] = []) => {
	await tick();
	server.snapshot(running.map((computerId) => ({ computerId, agentId: "s", state: "running" })));
	await tick();
};
/** Keeps the stream alive over `ms`. */
const pass = async (ms: number) => {
	for (let left = ms; left > 0; left -= 8000) {
		await tick(Math.min(left, 8000));
		server.heartbeat();
		await tick();
	}
};
const readsOf = (id: string) => fake.reads.filter((read) => read === id).length;

beforeEach(() => {
	vi.useFakeTimers();
	server = fakeEventFeed();
	// No spreading of reads and reconnections: the timings here are exact.
	vi.spyOn(Math, "random").mockReturnValue(0);
	Object.assign(fake, { reads: [], asks: {}, slowMs: {}, cut: [], trees: [] });
	Object.assign(fake, { failAsks: {}, failTrees: {}, treeMs: {} });
	fake.failLists = 0;
	fake.listMs = 0;
	fake.offline.clear();
	fake.partial.clear();
	fake.lists = 0;
	fake.schedules = 0;
	fake.open.clear();
	codeDeviceList.devices = [box("a"), box("b")];
});

afterEach(() => {
	releases.splice(0).forEach((release) => release());
	codeDeviceList.devices = [];
	dropCachedTree("a");
	dropCachedTree("b");
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("the waiting approvals", () => {
	it("read the one computer an approval event names", async () => {
		releases.push(useCodeAsks());
		await connect();
		fake.reads = [];
		fake.asks.b = ["s1"];
		server.send("agent_approval", { computerId: "b", agentId: "s1", id: "p", state: "open" });
		await tick();
		expect(fake.reads).toEqual(["b"]);
		expect(codeAsks.items.map((item) => item.deviceId)).toEqual(["b"]);
	});

	it("read a burst of events twice at most: once, and once for what came meanwhile", async () => {
		releases.push(useCodeAsks());
		await connect();
		fake.reads = [];
		fake.slowMs.a = 500;
		for (let i = 0; i < 6; i++) {
			server.send("agent_approval", { computerId: "a", agentId: "s", id: `${i}`, state: "open" });
		}
		await tick(5000);
		expect(fake.reads).toEqual(["a", "a"]);
	});

	it("show one computer's ask while another is still being read", async () => {
		fake.slowMs.a = 30_000;
		fake.asks.a = ["slow"];
		fake.asks.b = ["quick"];
		releases.push(useCodeAsks());
		await tick();
		expect(codeAsks.loaded).toBe(true);
		expect(codeAsks.items.map((item) => item.sessionId)).toEqual(["quick"]);
		await tick(30_000);
		expect(codeAsks.items.map((item) => item.sessionId)).toEqual(["slow", "quick"]);
	});

	it("abort a read that hangs, keep what was listed and read again", async () => {
		fake.asks.a = ["s1"];
		releases.push(useCodeAsks());
		await tick();
		fake.slowMs.a = Infinity;
		await tick(8000);
		const before = readsOf("a");
		await tick(39_000);
		expect(fake.cut).toEqual([]);
		expect(readsOf("a")).toBe(before);
		await tick(2000);
		expect(fake.cut).toEqual(["a"]);
		expect(codeAsks.items).toHaveLength(1);
		await tick(8000);
		expect(readsOf("a")).toBe(before + 1);
	});

	it("are polled slowly for an idle computer, and at the usual speed for one at work", async () => {
		releases.push(useCodeAsks());
		await connect(["b"]);
		fake.reads = [];
		await pass(56_000);
		expect(readsOf("a")).toBe(0);
		expect(readsOf("b")).toBe(7);
		await pass(16_000);
		expect(readsOf("a")).toBe(1);
	});

	it("are polled at the usual speed once the stream is lost", async () => {
		releases.push(useCodeAsks());
		await connect();
		server.state.refuse = { status: 502 };
		server.end();
		await tick();
		fake.reads = [];
		await tick(32_000);
		expect(readsOf("a")).toBe(4);
		expect(readsOf("b")).toBe(4);
	});

	it("follow no session's own stream while the event stream is healthy", async () => {
		fake.asks.a = ["s1", "s2", "s3"];
		releases.push(useCodeAsks());
		await tick();
		expect(fake.open.size).toBe(2);
		await connect();
		expect(fake.open.size).toBe(0);
		server.state.refuse = { status: 502 };
		server.end();
		await tick();
		expect(fake.open.size).toBe(2);
	});
});

describe("the session tree", () => {
	beforeEach(async () => {
		releases.push(useCodeTreePoll(() => ["a", "b"]));
		await connect();
		await tick(3000);
		fake.trees = [];
	});

	it("reads the one computer an event names, and once more for a burst", async () => {
		server.send("agent", { computerId: "b", agentId: "s", state: "running" });
		await tick();
		expect(fake.trees).toEqual(["b"]);
		await tick(3000);
		fake.trees = [];
		for (let i = 0; i < 5; i++) server.send("computer", { computerId: "a" });
		server.send("agent", { computerId: "other", agentId: "s", state: "idle" });
		await tick();
		expect(fake.trees.length).toBeLessThanOrEqual(2);
		expect(new Set(fake.trees)).toEqual(new Set(["a"]));
	});

	it("is polled about once a minute with the stream, every 8 s without", async () => {
		await pass(56_000);
		expect(fake.trees).toEqual([]);
		await pass(16_000);
		expect(fake.trees.sort()).toEqual(["a", "b"]);
		server.state.refuse = { status: 502 };
		server.end();
		await tick();
		fake.trees = [];
		await tick(16_000);
		expect(fake.trees).toHaveLength(4);
		expect(codeTreeCache.trees.a.off).toBe(false);
	});
});

describe("the session tree behind events", () => {
	beforeEach(async () => {
		releases.push(useCodeTreePoll(() => ["a", "b"]));
		await connect(["b"]);
		await tick(3000);
		fake.trees = [];
	});
	const treesOf = (id: string) => fake.trees.filter((read) => read === id).length;

	it("is polled every 8 s for a computer at work", async () => {
		await pass(48_000);
		expect(treesOf("b")).toBeGreaterThanOrEqual(5);
		expect(treesOf("a")).toBe(0);
	});

	it("reads a computer's events at most every 2.5 s", async () => {
		server.send("agent", { computerId: "a", agentId: "s", state: "idle" });
		await tick();
		expect(treesOf("a")).toBe(1);
		for (let i = 0; i < 4; i++) {
			server.send("agent", { computerId: "a", agentId: "s", state: "idle" });
			await tick(500);
		}
		expect(treesOf("a")).toBe(1);
		await tick(600);
		expect(treesOf("a")).toBe(2);
		await tick(5000);
		expect(treesOf("a")).toBe(2);
	});

	it("is read at the next tick after a read for an event failed", async () => {
		fake.failTrees.a = 1;
		server.send("computer", { computerId: "a" });
		await tick();
		fake.trees = [];
		await pass(8000);
		expect(treesOf("a")).toBe(1);
	});

	it("keeps another computer's read under way when one is removed", async () => {
		codeTreeCache.fetchedAt.a = 0;
		fake.treeMs.a = 1000;
		server.send("computer", { computerId: "a" });
		await tick(10);
		dropCachedTree("b");
		await tick(1000);
		expect(codeTreeCache.fetchedAt.a).toBeGreaterThan(0);
	});
});

describe("news nobody was there to read", () => {
	let wanted: string[];
	const treesOf = (id: string) => fake.trees.filter((read) => read === id).length;
	beforeEach(() => {
		wanted = ["a", "b"];
		releases.push(subscribeFeed(() => {}));
	});
	const watchTrees = async () => {
		const release = useCodeTreePoll(() => wanted);
		releases.push(release);
		await connect();
		await tick(3000);
		fake.trees = [];
		return release;
	};

	it.each([
		[
			"an agent event",
			() => server.send("agent", { computerId: "a", agentId: "s", state: "idle" }),
		],
		["a computer event", () => server.send("computer", { computerId: "a" })],
		["a resync", () => server.snapshot()],
	])("of a collapsed computer, after %s, is read once it is expanded", async (_, news) => {
		await watchTrees();
		wanted = ["b"];
		news();
		await tick();
		expect(treesOf("a")).toBe(0);
		wanted = ["a", "b"];
		await pass(8000);
		expect(treesOf("a")).toBe(1);
	});

	it("of a computer's tree, between two subscribers, is read at the next tick", async () => {
		const release = await watchTrees();
		release();
		server.send("computer", { computerId: "a" });
		await tick();
		releases.push(useCodeTreePoll(() => wanted));
		await pass(8000);
		expect(treesOf("a")).toBe(1);
	});

	it("of the computer list, between two subscribers, is read at the next tick", async () => {
		const release = useCodeDevicePoll();
		await connect();
		release();
		fake.lists = 0;
		server.send("computer", { computerId: "a" });
		await tick();
		releases.push(useCodeDevicePoll());
		await pass(8000);
		expect(fake.lists).toBe(1);
	});

	it("of the computer list, during a read that then lands, is read again", async () => {
		const release = useCodeDevicePoll();
		await connect();
		fake.lists = 0;
		fake.listMs = 500;
		server.send("computer", { computerId: "a" });
		await tick(10);
		release();
		server.send("computer", { computerId: "a" });
		await tick(10);
		releases.push(useCodeDevicePoll());
		await tick(600);
		fake.listMs = 0;
		await pass(8000);
		expect(fake.lists).toBe(2);
	});
});

describe("a read that did not succeed", () => {
	it("of the computer list is tried again, so a returning computer's approval shows", async () => {
		fake.offline.add("a");
		codeDeviceList.devices = [];
		releases.push(useCodeDevicePoll(), useCodeAsks());
		await connect();
		await tick();
		fake.asks.a = ["s1"];
		fake.offline.clear();
		fake.failLists = 1;
		server.send("computer", { computerId: "a" });
		await tick();
		expect(codeAsks.items).toEqual([]);
		await pass(8000);
		expect(codeAsks.items.map((item) => item.deviceId)).toEqual(["a"]);
	});

	it("of the computer list, thrown away by a removal, is made again", async () => {
		releases.push(useCodeDevicePoll());
		await connect();
		fake.lists = 0;
		fake.listMs = 500;
		server.send("computer", { computerId: "a" });
		await tick(10);
		dropCodeDevice("b");
		await tick(600);
		fake.listMs = 0;
		await pass(8000);
		expect(fake.lists).toBe(2);
	});

	it.each([
		["failed", () => (fake.failAsks.a = 1)],
		["was not whole", () => fake.partial.add("a")],
	])("of a computer's asks that %s is made again at the next tick", async (_, spoil) => {
		releases.push(useCodeAsks());
		await connect();
		spoil();
		server.send("agent_approval", { computerId: "a", agentId: "s", id: "p", state: "open" });
		await tick();
		fake.reads = [];
		await pass(8000);
		expect(readsOf("a")).toBe(1);
		expect(readsOf("b")).toBe(0);
	});
});

describe("the computer list", () => {
	it("is read on a computer event, and about once a minute besides", async () => {
		releases.push(useCodeDevicePoll());
		await connect();
		fake.lists = 0;
		server.send("computer", { computerId: "a" });
		await tick();
		expect(fake.lists).toBe(1);
		await pass(48_000);
		expect(fake.lists).toBe(1);
		await pass(24_000);
		expect(fake.lists).toBe(2);
	});
});

describe("the schedules badge", () => {
	it("opens no stream of its own, and reads on a run another one hears", async () => {
		releases.push(watchScheduleAttention());
		await tick();
		expect(server.state.attempts).toBe(0);
		releases.push(subscribeFeed(() => {}));
		await connect();
		fake.schedules = 0;
		server.send("schedule_run", { scheduleId: "x", status: "failed", at: "now" });
		await tick();
		expect(fake.schedules).toBe(1);
	});
});
