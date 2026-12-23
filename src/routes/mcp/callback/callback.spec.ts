/**
 * The MCP connector OAuth callback route (ADR 0064): a code is accepted only for the user that
 * started the flow, and a refusal lands back in the app with a short code the UI can explain.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { seal } from "#lib/server/mcp/secretBox.ts";
import { APP_STATE_PREFIX, signedInPage } from "#lib/server/mcp/signedInPage.ts";
import { load } from "../signed-in/+page.server";
import { GET } from "./+server";

let owner: TestUser;
let stranger: TestUser;

beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(async () => {
	await collections.mcpOauthPending.deleteMany({});
	owner = await createTestUser();
	stranger = await createTestUser();
	await collections.mcpOauthPending.insertOne({
		_id: new ObjectId(),
		state: "a-state-we-issued",
		connectorId: new ObjectId(),
		userId: owner.user._id,
		sessionId: owner.locals.sessionId,
		verifier: "a-verifier",
		next: "/chat/",
		createdAt: new Date(),
		expiresAt: new Date(Date.now() + 60_000),
	} as never);
}, 30000);

afterAll(async () => {
	await collections.mcpConnectors.deleteMany({});
	await collections.mcpTokens.deleteMany({});
	await collections.mcpOauthPending.deleteMany({});
	await cleanupTestData();
});

function params(res: Response) {
	return new URL(res.headers.get("location") as string, "http://x").searchParams;
}

describe("GET /mcp/callback", () => {
	it("sends a different signed-in user back with wrong-user", async () => {
		const res = await testRequest(GET, {
			path: "/mcp/callback?state=a-state-we-issued&code=whatever",
			locals: stranger.locals,
		});
		expect(res.status).toBe(303);
		expect(params(res).get("mcp")).toBe("failed");
		expect(params(res).get("mcpDetail")).toBe("wrong-user");
	});

	it("sends a request with nobody signed in back with no-session", async () => {
		const res = await testRequest(GET, {
			path: "/mcp/callback?state=a-state-we-issued&code=whatever",
			locals: { user: undefined, sessionId: undefined },
		});
		expect(res.status).toBe(303);
		expect(params(res).get("mcp")).toBe("failed");
		expect(params(res).get("mcpDetail")).toBe("no-session");
	});
});

/** A sign-in an app started ends on the small page, whatever happened. */
describe("an app's sign-in", () => {
	const connectorId = new ObjectId();
	beforeEach(async () => {
		await collections.mcpConnectors.deleteMany({});
		await collections.mcpTokens.deleteMany({});
		await collections.mcpConnectors.insertOne({
			_id: connectorId,
			userId: owner.user._id,
			scope: "user",
			name: "Notes",
			url: "https://notes.example/mcp",
			auth: "oauth",
		} as never);
		await collections.mcpOauthPending.updateOne(
			{ state: "a-state-we-issued" },
			{ $set: { state: APP, next: signedInPage(), connectorId } }
		);
	});

	const APP = `${APP_STATE_PREFIX}a-state-we-issued`;
	const call = (query: string, locals: Partial<App.Locals>) =>
		testRequest(GET, { path: `/mcp/callback?${query}`, routeId: "/mcp/callback", locals });

	it("says declined there, and keeps the web's own flow in the chat", async () => {
		const res = await call(`state=${APP}&error=access_denied`, owner.locals);
		expect(res.headers.get("location")).toMatch(/\/mcp\/signed-in\?mcp=failed&mcpDetail=declined/);
		const web = await call("state=never-issued&error=access_denied", owner.locals);
		expect(web.headers.get("location")).not.toContain("signed-in");
	});

	it("ends on the small page also when its state expired or was used", async () => {
		const res = await call(`state=${APP_STATE_PREFIX}gone&code=c`, owner.locals);
		expect(res.headers.get("location")).toContain("/mcp/signed-in?mcp=failed&mcpDetail=exchange");
		// The mark alone does nothing to a flow of the web's.
		const forged = await call(`state=${APP_STATE_PREFIX}forged&code=c`, stranger.locals);
		expect(forged.headers.get("location")).toContain("signed-in?mcp=failed");
		expect(await collections.mcpOauthPending.countDocuments()).toBe(1);
	});

	it("shows success only when the user's sign-in is stored", async () => {
		const at = (query: string, user = owner.locals.user) =>
			load({ url: new URL(`http://x/mcp/signed-in?${query}`), locals: { user } } as never);
		const query = `mcp=connected&mcpConnector=${connectorId}`;
		expect(await at(query)).toMatchObject({ connected: false, name: "Notes" });
		await collections.mcpTokens.insertOne({
			connectorId,
			userId: owner.user._id,
			accessTokenSealed: seal("t"),
		} as never);
		expect(await at(query)).toMatchObject({ connected: true, name: "Notes" });
		expect(await at(query, stranger.locals.user)).toMatchObject({ connected: false, name: null });
		expect(await at("mcp=failed&mcpDetail=<script>")).toMatchObject({ problem: "failed" });
	});
});
