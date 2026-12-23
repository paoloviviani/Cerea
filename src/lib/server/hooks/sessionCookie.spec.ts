/** Every write of a web session keeps its cookie, and nothing of an app's token does (ADR 0169). */
import { afterEach, describe, expect, it, vi } from "vitest";

const login = vi.hoisted(() => ({ on: false }));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	get loginEnabled() {
		return login.on;
	},
}));

// An app's request acts with the user's grant; there is no gateway here to give one.
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async () => ({ value: "gw", expiresAt: new Date(Date.now() + 3_600_000) }),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { config } = await import("#lib/server/config.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("#lib/server/api/v3/__tests__/appCaller.ts");
const settings = await import("../../../routes/api/v3/settings/+server.ts");
const webSettings = await import("../../../routes/settings/(nav)/+server.ts");

afterEach(async () => {
	login.on = false;
	await cleanupTestData();
	await collections.settings.deleteMany({});
});

const save = (
	handler: Parameters<typeof testRequest>[0],
	path: string,
	body: object,
	cookie?: string
) =>
	testRequest(handler, {
		path,
		method: "PATCH",
		routeId: (path === "/settings" ? "/settings/(nav)" : path) as never,
		headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
		body: JSON.stringify(body),
	});

/** The cookie a browser would send back. */
const cookieOf = (res: Response) =>
	res.headers.get("set-cookie")?.match(new RegExp(`${config.COOKIE_NAME}=[^;]+`))?.[0];

describe("the session cookie of a write", () => {
	it("is given to a new visitor, whose next save lands in the same row", async () => {
		const first = await save(settings.PATCH, "/api/v3/settings", { memoryEnabled: true });
		const cookie = cookieOf(first);
		expect(cookie).toBeDefined();
		const second = await save(webSettings.PATCH, "/settings", { directPaste: true }, cookie);
		expect(cookieOf(second)).toBe(cookie);
		const rows = await collections.settings.find().toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ memoryEnabled: true, directPaste: true });
	});

	it.each(["PUT", "PATCH", "DELETE"])("moves the session's expiry on %s", async (method) => {
		login.on = true;
		const { cookie } = await createTestUser();
		const soon = new Date(Date.now() + 60_000);
		await collections.sessions.updateMany({}, { $set: { expiresAt: soon } });
		const res = await testRequest(async () => new Response(), {
			path: "/api/v3/settings",
			method,
			headers: { cookie },
		});
		expect(cookieOf(res)).toBe(cookie);
		const session = await collections.sessions.findOne();
		expect(session?.expiresAt.getTime()).toBeGreaterThan(soon.getTime());
	});

	it("is not given to an app's token", async () => {
		login.on = true;
		const who = await testCaller();
		const res = await who.app(settings.PATCH, "/api/v3/settings", {
			method: "PATCH",
			body: { memoryEnabled: true },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toBeNull();
	});
});
