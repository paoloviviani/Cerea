/** The cloud environments' poll against a server that answers slowly. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCloud, cloud, useCloudPoll } from "./cloudEnvironments.svelte.ts";

const answer = (state: string) =>
	Response.json({
		enabled: true,
		reason: null,
		hostAvailable: true,
		gatewayAccess: { available: true, reason: null },
		limit: 3,
		used: 1,
		environments: [{ id: "e1", name: "Box", slot: 1, state, computerId: null }],
	});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	clearCloud();
});

describe("the cloud poll", () => {
	it("starts no read over one still in flight, and takes its answer when it comes", async () => {
		vi.useFakeTimers();
		const waiting: ((response: Response) => void)[] = [];
		const fetched = vi.fn(() => new Promise<Response>((resolve) => waiting.push(resolve)));
		vi.stubGlobal("fetch", fetched);
		const stop = useCloudPoll();
		try {
			waiting[0](answer("starting"));
			await vi.waitFor(() => expect(cloud.environments).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(2500);
			expect(fetched).toHaveBeenCalledTimes(2);
			// Three more ticks pass before the second read is answered.
			await vi.advanceTimersByTimeAsync(7500);
			expect(fetched).toHaveBeenCalledTimes(2);
			waiting[1](answer("ready"));
			await vi.waitFor(() => expect(cloud.environments[0].state).toBe("ready"));
		} finally {
			stop();
		}
	});
});
