/** The short-lived values of the bus: written with their expiry in one transaction. */
import { describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({
	commands: [] as unknown[][],
	answer: [] as [Error | null, unknown][] | null,
}));
vi.mock("ioredis", () => ({
	Redis: class {
		status = "wait";
		on() {}
		multi() {
			const chain = {
				hset: (...args: unknown[]) => (redis.commands.push(["hset", ...args]), chain),
				pexpire: (...args: unknown[]) => (redis.commands.push(["pexpire", ...args]), chain),
				exec: async () => redis.answer,
			};
			return chain;
		}
		async quit() {}
		disconnect() {}
	},
}));

import { createValkeyTransport } from "./valkeyTransport.ts";

describe("hashSet", () => {
	it("sets the value and its expiry in one transaction", async () => {
		const transport = createValkeyTransport("redis://example.invalid");
		redis.answer = [
			[null, 1],
			[null, 1],
		];
		await transport.hashSet("k", "f", "v", 1000);
		expect(redis.commands).toEqual([
			["hset", "k", "f", "v"],
			["pexpire", "k", 1000],
		]);
		await transport.close();
	});

	it("rejects when a command in it failed, or it was not run", async () => {
		const transport = createValkeyTransport("redis://example.invalid");
		redis.answer = [
			[new Error("WRONGTYPE"), null],
			[null, 1],
		];
		await expect(transport.hashSet("k", "f", "v", 1000)).rejects.toThrow("WRONGTYPE");
		redis.answer = null;
		await expect(transport.hashSet("k", "f", "v", 1000)).rejects.toThrow();
		await transport.close();
	});
});
