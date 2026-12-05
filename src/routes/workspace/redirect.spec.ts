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

describe("the old /workspace address (the page is now /resources)", () => {
	it("redirects /workspace permanently to /resources", async () => {
		const url = new URL("http://x/workspace");
		const res = await followed(() => bare({ url, params: {} } as Parameters<typeof bare>[0]));
		expect(res).toEqual({ status: 308, location: "/resources" });
	});

	it("keeps the tab and item in the query", async () => {
		const url = new URL("http://x/workspace?tab=skills&id=abc");
		const res = await followed(() => bare({ url, params: {} } as Parameters<typeof bare>[0]));
		expect(res).toEqual({ status: 308, location: "/resources?tab=skills&id=abc" });
	});

	it("redirects a sub-path with its query", async () => {
		const url = new URL("http://x/workspace/deep/path?tab=agents");
		const res = await followed(() =>
			nested({ url, params: { rest: "deep/path" } } as Parameters<typeof nested>[0])
		);
		expect(res).toEqual({ status: 308, location: "/resources/deep/path?tab=agents" });
	});

	it("sends an old ?tab=local bookmark to its section in one hop", async () => {
		const url = new URL("http://x/workspace?tab=local");
		const res = await followed(() => bare({ url, params: {} } as Parameters<typeof bare>[0]));
		expect(res).toEqual({ status: 308, location: "/resources?tab=mcp#on-your-machines" });
	});
});
