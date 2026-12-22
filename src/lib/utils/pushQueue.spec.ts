import { describe, expect, it } from "vitest";
import { createPushQueue } from "./pushQueue.ts";

describe("createPushQueue", () => {
	it("yields what was pushed before and after the consumer started, then ends", async () => {
		const q = createPushQueue<number>();
		q.push(1);
		const seen: number[] = [];
		const consumer = (async () => {
			for await (const n of q.drain()) seen.push(n);
		})();
		await Promise.resolve();
		q.push(2);
		q.end();
		await consumer;
		expect(seen).toEqual([1, 2]);
		expect(q.ended).toBe(true);
	});

	it("drains what is queued when end() comes first", async () => {
		const q = createPushQueue<string>();
		q.push("a");
		q.push("b");
		q.end();
		const seen: string[] = [];
		for await (const s of q.drain()) seen.push(s);
		expect(seen).toEqual(["a", "b"]);
	});

	it("wakes a waiting consumer on end()", async () => {
		const q = createPushQueue<number>();
		const done = (async () => {
			for await (const _ of q.drain()) void _;
			return "ended";
		})();
		q.end();
		expect(await done).toBe("ended");
	});

	it("ignores a push after end(), whether or not the consumer has drained yet", async () => {
		const q = createPushQueue<number>();
		q.push(1);
		q.end();
		q.push(2);
		const seen: number[] = [];
		for await (const n of q.drain()) seen.push(n);
		q.push(3);
		expect(seen).toEqual([1]);
		const again: number[] = [];
		for await (const n of q.drain()) again.push(n);
		expect(again).toEqual([]);
	});
});
