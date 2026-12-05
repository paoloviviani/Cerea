import { describe, expect, it } from "vitest";
import { GET as bare } from "./+server";
import { GET as nested } from "./[...rest]/+server";

/** Runs a handler that is expected to `redirect()`, returning the thrown status and location. */
async function followed(run: () => unknown): Promise<{ status: number; location: string }> {
	try {
		await run();
	} catch (e) {
		const r = e as { status?: number; location?: string };
		if (typeof r.status === "number" && typeof r.location === "string") {
			return { status: r.status, location: r.location };
		}
		throw e;
	}
	throw new Error("did not redirect");
}

describe("the old /schedules address (Schedules is now Tools → Schedules)", () => {
	it("redirects /schedules permanently to /tools/schedules", async () => {
		const url = new URL("http://x/schedules");
		const res = await followed(() => bare({ url } as Parameters<typeof bare>[0]));
		expect(res).toEqual({ status: 308, location: "/tools/schedules" });
	});

	it("keeps the whole query: the filter, the editor and a schedule by id", async () => {
		for (const search of [
			"?kind=agent",
			"?new=1&conversation=abc123",
			"?schedule=65f0c0ffee",
			"?kind=agent&new=1&device=d1&ws=w1&agent=a1",
		]) {
			const url = new URL(`http://x/schedules${search}`);
			const res = await followed(() => bare({ url } as Parameters<typeof bare>[0]));
			expect(res).toEqual({ status: 308, location: `/tools/schedules${search}` });
		}
	});

	it("sends a sub-path to the same place, query kept", async () => {
		const url = new URL("http://x/schedules/anything?kind=chat");
		const res = await followed(() => nested({ url } as Parameters<typeof nested>[0]));
		expect(res).toEqual({ status: 308, location: "/tools/schedules?kind=chat" });
	});
});
