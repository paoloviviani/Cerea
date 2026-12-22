import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { busyMessage, createBrowserLeaseScope } from "./playwrightLease";
import { memoryLeaseStore, type LeaseStore } from "./lease";

const DEVICE = "0123456789abcdef01234567";
const OTHER = "0123456789abcdef01234568";
const USER = "76543210fedcba9876543210";
const url = (device = DEVICE, server = "cerea-playwright") =>
	`machine://${device}/${server}?user=${USER}`;
const nameOf = async (id: string) => (id === DEVICE ? "Studio" : "Laptop");

describe("one browser per computer (the Playwright lease)", () => {
	it("serialises two runs: the second is told the browser is busy, by the computer's name", async () => {
		const store = memoryLeaseStore();
		const turn = createBrowserLeaseScope({ store, nameOf });
		const task = createBrowserLeaseScope({ store, nameOf });
		expect(await turn.ensure(url())).toBeUndefined();
		expect(await task.ensure(url())).toBe(
			"The browser on Studio is busy with another task; try again when it finishes."
		);
		expect(busyMessage("Studio")).toBe(await task.ensure(url()));
	});

	it("lets the second run in once the first has ended", async () => {
		const store = memoryLeaseStore();
		const turn = createBrowserLeaseScope({ store, nameOf });
		const task = createBrowserLeaseScope({ store, nameOf });
		await turn.ensure(url());
		await turn.releaseAll();
		expect(await task.ensure(url())).toBeUndefined();
	});

	it("holds one lease for all the calls of a run, overlapping ones included", async () => {
		let acquired = 0;
		const store: LeaseStore = {
			async acquire() {
				acquired += 1;
				return { release: async () => undefined, check: async () => true };
			},
		};
		const run = createBrowserLeaseScope({ store, nameOf });
		const results = await Promise.all([run.ensure(url()), run.ensure(url()), run.ensure(url())]);
		expect(results).toEqual([undefined, undefined, undefined]);
		await run.ensure(url());
		expect(acquired).toBe(1);
	});

	it("is per computer: another computer's browser is free", async () => {
		const store = memoryLeaseStore();
		const a = createBrowserLeaseScope({ store, nameOf });
		const b = createBrowserLeaseScope({ store, nameOf });
		await a.ensure(url());
		expect(await b.ensure(url(OTHER))).toBeUndefined();
	});

	it("takes the lease again when the one it held was lost", async () => {
		let alive = true;
		let acquired = 0;
		const store: LeaseStore = {
			async acquire() {
				acquired += 1;
				return { release: async () => undefined, check: async () => alive };
			},
		};
		const run = createBrowserLeaseScope({ store, nameOf });
		await run.ensure(url());
		alive = false;
		await run.ensure(url());
		expect(acquired).toBe(2);
	});

	it("refuses after the run ended, and never leaves a lease behind", async () => {
		const store = memoryLeaseStore();
		const run = createBrowserLeaseScope({ store, nameOf });
		await run.ensure(url());
		await run.releaseAll();
		expect(await run.ensure(url())).toMatch(/has ended/);
		// The computer is free for the next run.
		expect(await createBrowserLeaseScope({ store, nameOf }).ensure(url())).toBeUndefined();
	});

	it("says so, and runs nothing, when the store cannot be reached", async () => {
		const store: LeaseStore = {
			async acquire() {
				throw new Error("db down");
			},
		};
		const run = createBrowserLeaseScope({ store, nameOf });
		expect(await run.ensure(url())).toMatch(/could not check whether the browser is free/);
	});

	it("leases nothing for a server that is not a computer's", async () => {
		const store: LeaseStore = {
			async acquire() {
				throw new Error("must not be asked");
			},
		};
		const run = createBrowserLeaseScope({ store, nameOf });
		expect(await run.ensure("https://example.com/mcp")).toBeUndefined();
		void ObjectId;
	});
});

describe("what a run allowed again", () => {
	it("is the run's own and goes when the run ends", async () => {
		const store = memoryLeaseStore();
		const turn = createBrowserLeaseScope({ store, nameOf });
		const task = createBrowserLeaseScope({ store, nameOf });
		turn.grants.add("k");
		expect(task.grants.has("k")).toBe(false);
		await turn.releaseAll();
		expect(turn.grants.size).toBe(0);
	});
});
