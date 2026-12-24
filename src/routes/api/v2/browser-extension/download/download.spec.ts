import { beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync } from "fflate";

const switches = vi.hoisted(() => ({ connectors: true, browser: true, issuer: "https://id.test" }));

vi.mock("#lib/server/codeEnabled.ts", () => ({
	localConnectorsEnabled: () => switches.connectors,
}));
vi.mock("#lib/server/browser/settings.ts", () => ({ browserEnabled: () => switches.browser }));
vi.mock("#lib/server/code/machineAuth.ts", () => ({
	machineIssuer: () => {
		if (!switches.issuer) throw new Error("No OIDC issuer is configured");
		return switches.issuer;
	},
}));

const { GET } = await import("./+server");

const get = async (headers: Record<string, string> = {}, locals = { sessionId: "s" }) =>
	GET({ locals, request: new Request("http://x/download", { headers }) } as never);

describe("GET /api/v2/browser-extension/download", () => {
	beforeEach(() =>
		Object.assign(switches, { connectors: true, browser: true, issuer: "https://id.test" })
	);

	it("serves the extension as a zip attachment", async () => {
		const response = await get();
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/zip");
		expect(response.headers.get("content-disposition")).toBe(
			'attachment; filename="cerea-browser-extension.zip"'
		);
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("cache-control")).toBe("private, no-cache");
		const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
		expect(Object.keys(files)).toContain("manifest.json");
	});

	it("answers 304 to the tag it gave", async () => {
		const etag = (await get()).headers.get("etag") as string;
		expect((await get({ "if-none-match": etag })).status).toBe(304);
	});

	it("refuses a request with no user and no session", async () => {
		await expect(get({}, {} as never)).rejects.toMatchObject({ status: 401 });
	});

	it.each([["connectors"], ["browser"], ["issuer"]] as const)(
		"is 404 without %s",
		async (which) => {
			Object.assign(switches, { [which]: which === "issuer" ? "" : false });
			await expect(get()).rejects.toMatchObject({ status: 404 });
		}
	);
});
