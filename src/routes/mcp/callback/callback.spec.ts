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
