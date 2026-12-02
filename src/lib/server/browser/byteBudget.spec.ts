import { describe, expect, it } from "vitest";
import { createByteBudget, fileMemoryBudget } from "./byteBudget";
import { saveBrowserDownloads } from "./downloads";
import { ObjectId } from "mongodb";

const MB = 1024 * 1024;
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("the browser file byte budget", () => {
	it("is two files at the limit, and never under 256 MB", () => {
		expect(fileMemoryBudget(100 * MB)).toBe(256 * MB);
		expect(fileMemoryBudget(1024 * MB)).toBe(2048 * MB);
	});

	it("makes a second large pull wait until the first releases", async () => {
		const b = createByteBudget();
		const first = await b.acquire(200 * MB, 256 * MB);
		let second = false;
		const p = b.acquire(200 * MB, 256 * MB).then((r) => {
			second = true;
			return r;
		});
		await tick();
		expect(second).toBe(false);
		expect(b.waiting()).toBe(1);
		first();
		const release2 = await p;
		expect(second).toBe(true);
		expect(b.held()).toBe(200 * MB);
		release2();
		expect(b.held()).toBe(0);
	});

	it("lets pulls that fit together run together, and a file over the budget in alone", async () => {
		const b = createByteBudget();
		const a = await b.acquire(100 * MB, 256 * MB);
		const c = await b.acquire(100 * MB, 256 * MB);
		expect(b.held()).toBe(200 * MB);
		let big = false;
		const p = b.acquire(900 * MB, 256 * MB).then((r) => {
			big = true;
			return r;
		});
		await tick();
		expect(big).toBe(false);
		a();
		c();
		const r = await p;
		expect(b.held()).toBe(900 * MB);
		r();
	});

	it("an abort while waiting holds and releases nothing it did not take", async () => {
		const b = createByteBudget();
		const first = await b.acquire(200 * MB, 256 * MB);
		const ctl = new AbortController();
		const waiter = b.acquire(200 * MB, 256 * MB, ctl.signal);
		ctl.abort(new Error("stopped"));
		await expect(waiter).rejects.toThrow("stopped");
		expect(b.waiting()).toBe(0);
		expect(b.held()).toBe(200 * MB);
		first();
		first(); // a release is once
		expect(b.held()).toBe(0);
	});

	it("an already aborted signal never queues", async () => {
		const b = createByteBudget();
		const ctl = new AbortController();
		ctl.abort(new Error("no"));
		await expect(b.acquire(1, 10, ctl.signal)).rejects.toThrow("no");
		expect(b.held()).toBe(0);
	});
});

describe("saveBrowserDownloads under the budget", () => {
	const listed = (n: number) => ({
		name: `f${n}.bin`,
		mime: "application/octet-stream",
		size: 10 * MB,
		id: String(n).repeat(32),
		sha256: "a".repeat(64),
	});
	const ctx = (budget: ReturnType<typeof createByteBudget>, signal?: AbortSignal) => ({
		conversationId: new ObjectId(),
		maxBytes: 10 * MB,
		budget,
		signal,
		attach: async () => ({ type: "hash" as const, value: "s", mime: "x" }),
	});

	it("holds the bytes until the file is stored and gives them back after a failure", async () => {
		const b = createByteBudget();
		let during = -1;
		const out = await saveBrowserDownloads(
			[listed(1)],
			{
				...ctx(b),
				attach: async () => {
					during = b.held();
					throw new Error("store down");
				},
			} as never,
			async () => Buffer.alloc(10 * MB)
		);
		expect(during).toBe(10 * MB);
		expect(out[0].saved).toBe(false);
		expect(b.held()).toBe(0);
	});

	it("a pull that fails releases", async () => {
		const b = createByteBudget();
		const out = await saveBrowserDownloads([listed(1)], ctx(b) as never, async () => {
			throw new Error("boom");
		});
		expect(out[0].saved).toBe(false);
		expect(b.held()).toBe(0);
	});

	it("a second task waits for the first, and an abort while it waits saves nothing", async () => {
		const b = createByteBudget();
		const hold = await b.acquire(256 * MB, 256 * MB); // another task is using the budget
		let pulled = 0;
		const ctl = new AbortController();
		const run = saveBrowserDownloads([listed(2)], ctx(b, ctl.signal) as never, async () => {
			pulled += 1;
			return Buffer.alloc(10 * MB);
		});
		await tick();
		expect(pulled).toBe(0);
		ctl.abort(new Error("time"));
		const out = await run;
		expect(pulled).toBe(0);
		expect(out[0]).toMatchObject({ saved: false });
		expect(out[0].note).toMatch(/waiting for memory/);
		expect(b.held()).toBe(256 * MB);
		hold();
		const again = await saveBrowserDownloads([listed(3)], ctx(b) as never, async () =>
			Buffer.alloc(10 * MB)
		);
		expect(again[0].saved).toBe(true);
		expect(b.held()).toBe(0);
	});
});
