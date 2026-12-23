/**
 * The callback in a browser with no Cerea session, where the instance has a sign-in: nothing is
 * exchanged or spent; the user is told, or sent, to sign in and come back.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { signedInPage, takeReturn } = await import("#lib/server/mcp/signedInPage.ts");
const { load } = await import("../signed-in/+page.server");
const { GET } = await import("./+server");

const APP = "app.from-an-app";
const WEB = "from-the-web";
const query = (state: string) => `state=${state}&code=c-${state}`;

beforeAll(async () => {
	for (const [state, next] of [
		[APP, signedInPage()],
		[WEB, "/settings"],
	]) {
		await collections.mcpOauthPending.insertOne({
			_id: new ObjectId(),
			state,
			next,
			connectorId: new ObjectId(),
			userId: new ObjectId(),
			sessionId: "s",
			verifier: "v",
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
	}
}, 30_000);

const call = async (search: string, cookie?: string, locals?: object) => {
	const res = await testRequest(GET, {
		path: `/mcp/callback?${search}`,
		routeId: "/mcp/callback",
		...(cookie ? { headers: { cookie } } : {}),
		...(locals ? { locals } : {}),
	});
	const cookies = res.headers.getSetCookie().filter((c) => c.startsWith("mcp-return-"));
	return { res, location: new URL(res.headers.get("location") as string, "http://x"), cookies };
};
/** The `Cookie` header a browser would send back. */
const jar = (cookies: string[]) => cookies.map((c) => c.split(";")[0]).join("; ");

describe("signed out", () => {
	it("says to sign in for an app's flow, with the way back and no code in an address", async () => {
		const { res, location, cookies } = await call(query(APP));
		expect(res.status).toBe(303);
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		expect(location.pathname).toBe(signedInPage());
		expect(location.href).not.toMatch(/c-app|state/);
		expect(cookies).toHaveLength(1);
		expect(cookies[0]).toMatch(/HttpOnly/);
		expect(cookies[0]).toMatch(/SameSite=Lax/);
		const page = await load({ url: location, locals: {} } as never);
		expect(page).toMatchObject({ connected: false, problem: "no-session" });
		const signIn = new URL(page.signIn as string, "http://x");
		expect(signIn.pathname).toMatch(/\/login$/);
		expect(signIn.searchParams.get("next")).toMatch(/^\/mcp\/callback\?resume=app\.[\w-]{16}$/);
	});

	it("sends the web's flow to sign in and back, spending nothing", async () => {
		const { location, cookies } = await call(query(WEB));
		expect(location.pathname).toMatch(/\/login$/);
		expect(location.searchParams.get("next")).toMatch(/^\/mcp\/callback\?resume=[\w-]{16}$/);
		expect(cookies).toHaveLength(1);
		expect(await collections.mcpOauthPending.countDocuments()).toBe(2);
	});

	it("finishes each of two open flows from its own cookie, once", async () => {
		const app = await call(query(APP));
		const web = await call(query(WEB));
		const both = jar([...app.cookies, ...web.cookies]);
		const next = web.location.searchParams.get("next") as string;
		const resume = next.slice(next.indexOf("?") + 1);
		// Signed in as somebody else than the state was made for: the web's state is found and spent.
		const locals = { user: { _id: new ObjectId() }, sessionId: "s" };
		const done = await call(resume, both, locals);
		expect(done.location.searchParams.get("mcpDetail")).toBe("wrong-user");
		expect(done.location.pathname).not.toContain("signed-in");
		expect(done.cookies).toHaveLength(1);
		expect(done.cookies[0]).toContain("Max-Age=0");
		expect(await collections.mcpOauthPending.countDocuments({ state: APP })).toBe(1);
		// With the cookie gone there is nothing to finish.
		const again = await call(resume, jar(app.cookies), locals);
		expect(again.location.searchParams.get("mcpDetail")).toBe("incomplete");
	});

	it("says a declined sign-in was declined", async () => {
		for (const state of [APP, WEB]) {
			const { location, cookies } = await call(`state=${state}&error=access_denied`);
			expect(location.pathname).toBe(signedInPage());
			expect(cookies).toEqual([]);
			const page = await load({ url: location, locals: {} } as never);
			expect(page).toMatchObject({ problem: "declined", signIn: undefined });
		}
	});

	it("keeps a callback only for a state that is pending, and only what finishes it", async () => {
		const unknown = await call(query("app.never-issued"));
		expect(unknown.cookies).toEqual([]);
		expect(unknown.location.searchParams.get("resume")).toBeNull();
		const web = await call(query("never-issued"));
		expect(web.cookies).toEqual([]);
		expect(web.location.searchParams.get("next")).toBeNull();
		await collections.mcpOauthPending.insertOne({
			_id: new ObjectId(),
			state: "waiting",
			next: "/",
			connectorId: new ObjectId(),
			userId: new ObjectId(),
			sessionId: "s",
			verifier: "v",
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
		const { cookies } = await call(
			`${query("waiting")}&iss=https%3A%2F%2Fas&extra=${"x".repeat(40)}`
		);
		const kept = decodeURIComponent(cookies[0].split(";")[0]);
		expect(kept).toContain("iss=https%3A%2F%2Fas");
		expect(kept).not.toContain("extra");
	});

	it("clears the cookie with the attributes it was set with", async () => {
		const removed = vi.fn();
		takeReturn({ get: () => "code=c", delete: removed } as never, "a".repeat(16));
		expect(removed.mock.calls[0][1]).toMatchObject({
			httpOnly: true,
			sameSite: "lax",
			secure: expect.any(Boolean),
		});
	});

	it("offers no sign-in link to anywhere but the callback", async () => {
		const url = new URL("http://x/mcp/signed-in?resume=//evil.example/mcp/callback?a");
		expect(await load({ url, locals: {} } as never)).toMatchObject({ signIn: undefined });
	});
});
