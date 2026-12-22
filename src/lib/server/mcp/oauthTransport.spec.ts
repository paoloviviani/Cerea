/**
 * Every request the connector OAuth flow makes goes through `ssrfSafeFetch`
 * (ADR 0163). The SDK drives the protocol now, so this is the test that fails
 * if a code path ever reaches for plain `fetch`: registration, the code
 * exchange and a refresh are each run, and the global `fetch` must stay unused.
 */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";

const safeFetch = vi.fn();
vi.mock("#lib/server/urlSafety.ts", () => ({
	ssrfSafeFetch: (...a: unknown[]) => safeFetch(...a),
}));

beforeAll(async () => {
	await ready;
}, 30000);

function connector(over: Record<string, unknown> = {}) {
	return {
		_id: new ObjectId(),
		userId: new ObjectId(),
		scope: "user" as const,
		name: "Example",
		url: "https://mcp.example.com/mcp",
		auth: "oauth" as const,
		oauth: {
			issuer: "https://auth.example.com",
			authorizationEndpoint: "https://auth.example.com/authorize",
			tokenEndpoint: "https://auth.example.com/token",
			registrationEndpoint: "https://auth.example.com/register",
			resource: "https://mcp.example.com/mcp",
			supportsS256: true,
		},
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	};
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the connector OAuth transport", () => {
	let globalFetch: ReturnType<typeof vi.spyOn>;

	beforeEach(async () => {
		safeFetch.mockReset();
		globalFetch = vi.spyOn(globalThis, "fetch");
		await collections.mcpConnectors.deleteMany({});
		await collections.mcpOauthPending.deleteMany({});
		await collections.mcpTokens.deleteMany({});
	}, 20000);

	afterEach(() => globalFetch.mockRestore());

	it("registers, begins, exchanges a code and refreshes, all through ssrfSafeFetch", async () => {
		const { beginAuthorization, completeAuthorization, bearerFor } = await import("./oauth");
		const { seal } = await import("./secretBox");
		const c = connector();
		await collections.mcpConnectors.insertOne(c as never);

		// 1. No registration yet, so beginning registers dynamically.
		safeFetch.mockResolvedValueOnce(
			json(
				{ client_id: "dcr-client", redirect_uris: ["https://chat.example.org/mcp/callback"] },
				201
			)
		);
		const url = new URL(
			await beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "sess" })
		);
		expect(safeFetch).toHaveBeenCalledTimes(1);
		expect(String(safeFetch.mock.calls[0][0])).toBe("https://auth.example.com/register");
		expect(url.searchParams.get("client_id")).toBe("dcr-client");

		// 2. The code comes back to the same user.
		safeFetch.mockResolvedValueOnce(
			json({ access_token: "a1", refresh_token: "r1", token_type: "Bearer", expires_in: 1 })
		);
		await completeAuthorization({
			state: url.searchParams.get("state") as string,
			code: "the-code",
			userId: c.userId,
			sessionId: "sess",
		});
		expect(safeFetch).toHaveBeenCalledTimes(2);
		expect(String(safeFetch.mock.calls[1][0])).toBe("https://auth.example.com/token");
		const exchange = new URLSearchParams(safeFetch.mock.calls[1][1].body);
		expect(exchange.get("grant_type")).toBe("authorization_code");
		expect(exchange.get("code")).toBe("the-code");
		expect(exchange.get("client_id")).toBe("dcr-client");
		expect(exchange.get("resource")).toBe("https://mcp.example.com/mcp");

		// 3. The access token is about to expire, so a call refreshes it.
		const stored = await collections.mcpConnectors.findOne({ _id: c._id });
		await collections.mcpTokens.updateOne(
			{ connectorId: c._id },
			{ $set: { expiresAt: new Date(Date.now() - 1000), accessTokenSealed: seal("a1") } }
		);
		safeFetch.mockResolvedValueOnce(json({ access_token: "a2", token_type: "Bearer" }));
		expect(await bearerFor({ connector: stored as never, userId: c.userId })).toBe("a2");
		expect(safeFetch).toHaveBeenCalledTimes(3);
		expect(String(safeFetch.mock.calls[2][0])).toBe("https://auth.example.com/token");
		expect(new URLSearchParams(safeFetch.mock.calls[2][1].body).get("grant_type")).toBe(
			"refresh_token"
		);

		// The point of the test: nothing took another road.
		expect(globalFetch).not.toHaveBeenCalled();
		for (const call of safeFetch.mock.calls) expect(call[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it("makes no discovery request of its own: the stored metadata is used", async () => {
		const { beginAuthorization, staticRegistration } = await import("./oauth");
		const c = connector({ registration: staticRegistration({ clientId: "pasted" }) });
		await collections.mcpConnectors.insertOne(c as never);
		await beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s" });
		expect(safeFetch).not.toHaveBeenCalled();
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("drops the token when a refresh is refused, rather than starting a sign-in", async () => {
		const { bearerFor, staticRegistration } = await import("./oauth");
		const { seal } = await import("./secretBox");
		const c = connector({ registration: staticRegistration({ clientId: "pasted" }) });
		await collections.mcpTokens.insertOne({
			_id: new ObjectId(),
			connectorId: c._id,
			userId: c.userId,
			accessTokenSealed: seal("old"),
			refreshTokenSealed: seal("dead"),
			expiresAt: new Date(Date.now() - 1000),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		safeFetch.mockImplementation(() => Promise.resolve(json({ error: "invalid_grant" }, 400)));

		expect(await bearerFor({ connector: c as never, userId: c.userId })).toBeNull();
		expect(await collections.mcpTokens.findOne({ connectorId: c._id })).toBeNull();
		expect(await collections.mcpOauthPending.countDocuments({ connectorId: c._id })).toBe(0);
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("sends a pathless resource exactly as stored", async () => {
		const { beginAuthorization, completeAuthorization, staticRegistration } =
			await import("./oauth");
		const base = connector();
		const c = connector({
			url: "https://mcp.example.com/mcp",
			oauth: { ...base.oauth, resource: "https://mcp.example.com" },
			registration: staticRegistration({ clientId: "pasted" }),
		});
		await collections.mcpConnectors.insertOne(c as never);
		const url = new URL(
			await beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s" })
		);
		expect(url.searchParams.get("resource")).toBe("https://mcp.example.com");

		safeFetch.mockResolvedValueOnce(json({ access_token: "a", token_type: "Bearer" }));
		await completeAuthorization({
			state: url.searchParams.get("state") as string,
			code: "c",
			userId: c.userId,
			sessionId: "s",
		});
		const body = new URLSearchParams(safeFetch.mock.calls[0][1].body);
		expect(body.get("resource")).toBe("https://mcp.example.com");
	});

	it("exchanges a code once, and keeps an existing token when the server refuses it", async () => {
		const { beginAuthorization, completeAuthorization, staticRegistration } =
			await import("./oauth");
		const { seal } = await import("./secretBox");
		const c = connector({ registration: staticRegistration({ clientId: "pasted" }) });
		await collections.mcpConnectors.insertOne(c as never);
		const url = new URL(
			await beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s" })
		);
		await collections.mcpTokens.insertOne({
			_id: new ObjectId(),
			connectorId: c._id,
			userId: c.userId,
			accessTokenSealed: seal("held"),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		safeFetch.mockImplementation(() => Promise.resolve(json({ error: "invalid_grant" }, 400)));
		await expect(
			completeAuthorization({
				state: url.searchParams.get("state") as string,
				code: "spent",
				userId: c.userId,
				sessionId: "s",
			})
		).rejects.toThrow(/token exchange failed/);
		expect(safeFetch).toHaveBeenCalledTimes(1);
		expect(await collections.mcpTokens.countDocuments({ connectorId: c._id })).toBe(1);
	});

	it("begins a sign-in even when a refresh token is held, without a refresh call", async () => {
		const { beginAuthorization, staticRegistration } = await import("./oauth");
		const { seal } = await import("./secretBox");
		const c = connector({ registration: staticRegistration({ clientId: "pasted" }) });
		await collections.mcpConnectors.insertOne(c as never);
		await collections.mcpTokens.insertOne({
			_id: new ObjectId(),
			connectorId: c._id,
			userId: c.userId,
			accessTokenSealed: seal("held"),
			refreshTokenSealed: seal("refresh"),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const url = new URL(
			await beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s" })
		);
		expect(url.searchParams.get("client_id")).toBe("pasted");
		expect(safeFetch).not.toHaveBeenCalled();
	});

	it("uses the registration that won when two sign-ins register at once", async () => {
		const { beginAuthorization } = await import("./oauth");
		const c = connector();
		await collections.mcpConnectors.insertOne(c as never);
		let calls = 0;
		safeFetch.mockImplementation(() => {
			calls += 1;
			return Promise.resolve(
				json(
					{
						client_id: `client-${calls}`,
						redirect_uris: ["https://chat.example.org/mcp/callback"],
					},
					201
				)
			);
		});
		const [a, b] = await Promise.all([
			beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s1" }),
			beginAuthorization({ connector: c as never, userId: c.userId, sessionId: "s2" }),
		]);
		const stored = await collections.mcpConnectors.findOne({ _id: c._id });
		const winner = stored?.registration?.clientId;
		expect(new URL(a).searchParams.get("client_id")).toBe(winner);
		expect(new URL(b).searchParams.get("client_id")).toBe(winner);
	});

	it("logs only the class, code and status of a refused refresh, never the body", async () => {
		const { logger } = await import("#lib/server/logger.ts");
		const info = vi.spyOn(logger, "info");
		const { bearerFor, staticRegistration } = await import("./oauth");
		const { seal } = await import("./secretBox");
		const c = connector({ registration: staticRegistration({ clientId: "pasted" }) });
		await collections.mcpTokens.insertOne({
			_id: new ObjectId(),
			connectorId: c._id,
			userId: c.userId,
			accessTokenSealed: seal("old"),
			refreshTokenSealed: seal("dead"),
			expiresAt: new Date(Date.now() - 1000),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		safeFetch.mockImplementation(() =>
			Promise.resolve(json({ error: "invalid_request", error_description: "SECRET-BODY" }, 400))
		);
		await bearerFor({ connector: c as never, userId: c.userId });
		const logged = JSON.stringify(info.mock.calls, (_k, v) =>
			v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v
		);
		expect(logged).toContain("mcp_oauth_refresh_failed");
		expect(logged).not.toContain("SECRET-BODY");
		info.mockRestore();
	});
});
