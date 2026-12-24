import { afterEach, describe, expect, it, vi } from "vitest";

import { trackioStatus } from "./trackioStatus.svelte.ts";

afterEach(() => vi.unstubAllGlobals());

describe("trackioStatus", () => {
	it("asks the public API until the dashboard is live, through a refusal", async () => {
		vi.useFakeTimers();
		const answers = [
			Response.json({ code: "unavailable", detail: "later" }, { status: 503 }),
			Response.json({ status: "building" }),
			Response.json({ status: "live" }),
		];
		const fetched = vi.fn(async (_url: string) => answers.shift() as Response);
		vi.stubGlobal("fetch", fetched);
		const stop = trackioStatus.watch("https://hf.test/a/b", "a/b");
		await vi.advanceTimersByTimeAsync(0);
		expect(trackioStatus.status("https://hf.test/a/b")).toBe("missing");
		for (const status of ["building", "live"]) {
			await vi.waitFor(() => expect(trackioStatus.status("https://hf.test/a/b")).toBe(status), {
				timeout: 30_000,
				interval: 500,
			});
		}
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetched).toHaveBeenCalledTimes(3);
		expect(fetched.mock.calls[0][0]).toBe("/api/v3/trackio?space=a%2Fb");
		stop();
		vi.useRealTimers();
	});
});
