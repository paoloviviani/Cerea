/** The login wall when the identity provider cannot be reached (`hooks/handle.ts`). */
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ automatic: false }));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
	triggerOauthFlow: async () => {
		throw Object.assign(new Error("no answer"), { name: "TimeoutError" });
	},
}));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const mod = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...mod,
		appConfig: new Proxy(mod.appConfig, {
			get: (target, key) =>
				key === "AUTOMATIC_LOGIN" ? state.automatic : Reflect.get(target, key, target),
		}),
	};
});

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");

const get = (accept: string) =>
	testRequest(async () => new Response("handler ran"), {
		path: "/projects?tab=a&b=1",
		headers: { accept },
	});

describe.each([true, false])("unreachable provider, AUTOMATIC_LOGIN %s", (automatic) => {
	it("shows a page whose link comes back to what was asked for", async () => {
		state.automatic = automatic;
		const res = await get("text/html");
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("30");
		expect(await res.text()).toContain('href="/login?next=%2Fprojects%3Ftab%3Da%26b%3D1"');
	});

	it("answers a request that is not a page load with JSON", async () => {
		state.automatic = automatic;
		const res = await get("application/json");
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("30");
		expect(res.headers.get("content-type")).toContain("application/json");
	});
});
