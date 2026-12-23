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
const { signedInPage } = await import("#lib/server/mcp/signedInPage.ts");
const { load } = await import("../signed-in/+page.server");
const { GET } = await import("./+server");

const query = (state: string) => `state=${state}&code=c`;

beforeAll(async () => {
	for (const [state, next] of [
		["from-an-app", signedInPage()],
		["from-the-web", "/settings"],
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

const call = async (state: string) => {
	const res = await testRequest(GET, {
		path: `/mcp/callback?${query(state)}`,
		routeId: "/mcp/callback",
	});
	return [res.status, res.headers.get("location") as string] as const;
};

describe("signed out", () => {
	it("says to sign in for an app's flow, with the way back", async () => {
		const [status, location] = await call("from-an-app");
		expect(status).toBe(303);
		const to = new URL(location, "http://x");
		expect(to.pathname).toBe(signedInPage());
		const page = await load({ url: to, locals: {} } as never);
		expect(page).toMatchObject({ connected: false, problem: "no-session" });
		const signIn = new URL(page.signIn as string, "http://x");
		expect(signIn.pathname).toMatch(/\/login$/);
		expect(signIn.searchParams.get("next")).toBe(`/mcp/callback?${query("from-an-app")}`);
	});

	it("sends the web's flow to sign in and back, spending nothing", async () => {
		const [, location] = await call("from-the-web");
		const to = new URL(location, "http://x");
		expect(to.pathname).toMatch(/\/login$/);
		expect(to.searchParams.get("next")).toBe(`/mcp/callback?${query("from-the-web")}`);
		expect(await collections.mcpOauthPending.countDocuments()).toBe(2);
	});

	it("offers no sign-in link to anywhere but the callback", async () => {
		const url = new URL("http://x/mcp/signed-in?resume=//evil.example/mcp/callback?a");
		expect(await load({ url, locals: {} } as never)).toMatchObject({ signIn: undefined });
	});
});
