import { describe, expect, it } from "vitest";
import { startOnce } from "../src/main/startOnce";

describe("startOnce", () => {
	it("starts once for overlapping calls and shares the result", async () => {
		let starts = 0;
		let release!: (v: string) => void;
		const once = startOnce(
			() => {
				starts += 1;
				return new Promise<string>((resolve) => {
					release = resolve;
				});
			},
			() => {
				throw new Error("no failure expected");
			}
		);
		const first = once();
		const second = once();
		expect(starts).toBe(1);
		release("bridge");
		await expect(first).resolves.toBe("bridge");
		await expect(second).resolves.toBe("bridge");
		expect(starts).toBe(1);
		await expect(once()).resolves.toBe("bridge");
		expect(starts).toBe(1);
	});

	it("reports a real failure once, gives undefined to every waiting call, and retries later", async () => {
		let starts = 0;
		const failures: unknown[] = [];
		const once = startOnce(
			async () => {
				starts += 1;
				if (starts === 1) throw new Error("EADDRINUSE");
				return "bridge";
			},
			(err) => failures.push(err)
		);
		const first = once();
		const second = once();
		await expect(first).resolves.toBeUndefined();
		await expect(second).resolves.toBeUndefined();
		expect(starts).toBe(1);
		expect(failures).toHaveLength(1);
		await expect(once()).resolves.toBe("bridge");
		expect(starts).toBe(2);
		expect(failures).toHaveLength(1);
	});
});
