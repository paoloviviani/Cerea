import { beforeEach, describe, expect, it, vi } from "vitest";

const switches = vi.hoisted(() => ({ connectors: true, browser: true, issuer: "https://id.test" }));

vi.mock("#lib/server/codeEnabled.ts", () => ({
	localConnectorsEnabled: () => switches.connectors,
}));
vi.mock("#lib/server/browser/settings.ts", () => ({ browserEnabled: () => switches.browser }));
vi.mock("#lib/server/code/machineAuth.ts", () => ({
	machineClientId: () => "machines",
	machineFlow: () => "device",
	machineIssuer: () => {
		if (!switches.issuer) throw new Error("No OIDC issuer is configured");
		return switches.issuer;
	},
}));
vi.mock("#lib/server/appConfig.ts", () => ({ appConfig: { PUBLIC_APP_NAME: "Cerea" } }));

const { GET } = await import("./+server");

const read = async () => {
	const response = await GET({} as never);
	return { response, body: await response.json() };
};

describe("GET /api/v2/browser-extension/config", () => {
	beforeEach(() =>
		Object.assign(switches, { connectors: true, browser: true, issuer: "https://id.test" })
	);

	it("says how to sign in, and nothing else", async () => {
		const { response, body } = await read();
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(body).toEqual({
			available: true,
			issuer: "https://id.test",
			clientId: "machines",
			flow: "device",
			name: "Cerea",
		});
	});

	it.each([["connectors"], ["browser"], ["issuer"]] as const)(
		"is unavailable without %s",
		async (which) => {
			Object.assign(switches, { [which]: which === "issuer" ? "" : false });
			expect((await read()).body.available).toBe(false);
		}
	);
});
