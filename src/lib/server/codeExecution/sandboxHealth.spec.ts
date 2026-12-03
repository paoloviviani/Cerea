import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ up: false, calls: 0 }));
const info = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock("$env/dynamic/private", () => ({
	env: {
		SANDBOX: "local",
		SANDBOX_MANAGER_URL: "http://sandbox-manager:8080",
		SANDBOX_MANAGER_TOKEN: "tok",
	},
}));
vi.mock("$lib/server/logger", () => ({
	logger: { warn, info, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/server/sandbox/client", () => ({
	SandboxClient: class {
		async health() {
			fake.calls++;
			if (!fake.up) throw new Error("connection refused");
			return { status: "ok" };
		}
		async limits() {
			return { cpus: 1 };
		}
	},
}));

import {
	resetSandboxHealth,
	sandboxHealthKnown,
	sandboxUsable,
	startSandboxHealthWatch,
} from "./sandboxHealth";

beforeEach(() => {
	vi.useFakeTimers();
	fake.up = false;
	fake.calls = 0;
	info.mockClear();
	warn.mockClear();
	resetSandboxHealth(false, 0);
});
afterEach(() => {
	resetSandboxHealth(false, 0);
	vi.useRealTimers();
});

describe("start-up probe of the sandbox manager (C200)", () => {
	it("keeps probing with backoff and switches to the server without any request", async () => {
		expect(await startSandboxHealthWatch()).toBe(false);
		expect(sandboxHealthKnown()).toBe(true);
		const afterFirst = fake.calls;
		// 1 s, then 2 s: still down
		await vi.advanceTimersByTimeAsync(1_000);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(fake.calls).toBeGreaterThan(afterFirst);
		// vitest's fake clock moves Date.now too, so freshness is checked on a state the probe wrote
		fake.up = true;
		await vi.advanceTimersByTimeAsync(4_000);
		// no request asked: the cache already says the manager is usable
		expect(sandboxUsable()).toBe(true);
		expect(info.mock.calls.map((c) => String(c[1] ?? c[0])).join("\n")).toContain(
			"the manager is answering now"
		);
		// and it stops asking once it has an answer
		const settled = fake.calls;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.calls).toBe(settled);
	});

	it("gives up after a few minutes and leaves the ordinary refresh in charge", async () => {
		await startSandboxHealthWatch();
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		const calls = fake.calls;
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(fake.calls).toBe(calls);
	});

	it("a healthy manager is one probe and no retry", async () => {
		fake.up = true;
		expect(await startSandboxHealthWatch()).toBe(true);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.calls).toBe(1);
	});
});
