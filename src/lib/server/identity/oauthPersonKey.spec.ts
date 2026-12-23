/**
 * Connector OAuth under ADR 0161: the tokens of a finished sign-in, and their removal when the server
 * refuses them, reach the user's row under either key. The SDK's exchange is replaced by one that
 * calls the provider as it does.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";

const sdk = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@modelcontextprotocol/client", async (original) => ({
	...(await original<typeof import("@modelcontextprotocol/client")>()),
	auth: sdk.auth,
}));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const oauth = await import("#lib/server/mcp/oauth.ts");
const { seal, open } = await import("#lib/server/mcp/secretBox.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;
let connectorId: ObjectId;

const connector = () => ({
	_id: connectorId,
	userId: a._id,
	scope: "user",
	name: "Tracker",
	url: "https://tracker.test/mcp",
	auth: "oauth",
	oauth: {
		issuer: "https://tracker.test",
		authorizationEndpoint: "https://tracker.test/authorize",
		tokenEndpoint: "https://tracker.test/token",
	},
	registration: { clientId: "c", source: "static" },
	createdAt: new Date(),
	updatedAt: new Date(),
});

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
	connectorId = new ObjectId();
	await dbm.collections.mcpConnectors.insertOne(connector() as never);
});
afterEach(async () => {
	sdk.auth.mockReset();
	await h.disableRekey();
	await dbm.collections.mcpConnectors.deleteMany({});
	await dbm.collections.mcpTokens.deleteMany({});
	await dbm.collections.mcpOauthPending.deleteMany({});
});

const token = (userId: ObjectId | string, expiresAt?: Date, fields: object = {}) =>
	dbm.collections.mcpTokens.insertOne({
		_id: new ObjectId(),
		connectorId,
		userId,
		accessTokenSealed: seal("old"),
		refreshTokenSealed: seal("r"),
		...(expiresAt ? { expiresAt } : {}),
		createdAt: new Date(),
		updatedAt: new Date(),
		...fields,
	} as never);

const tokens = async () =>
	(await dbm.collections.mcpTokens.find().toArray()).map((row) => [
		String(row.userId),
		open(row.accessTokenSealed),
	]);

async function pending(userId: ObjectId | string) {
	await dbm.collections.mcpOauthPending.insertOne({
		_id: new ObjectId(),
		state: "st",
		connectorId,
		userId,
		sessionId: "s",
		verifier: "v",
		next: "/",
		createdAt: new Date(),
		expiresAt: new Date(Date.now() + 60_000),
	} as never);
}

const exchange = () =>
	sdk.auth.mockImplementation(async (provider: OAuthClientProvider) => {
		await provider.saveTokens({ access_token: "new", token_type: "Bearer" });
		return "AUTHORIZED";
	});

describe("completing a sign-in", () => {
	it.each(["running", "done"])(
		"writes the one row of the user, whichever key held it (%s)",
		async (state) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			exchange();
			for (const [rowKey, pendingKey] of [
				[a._id, a.gatewayUserId],
				[a.gatewayUserId, a._id],
			] as const) {
				await dbm.collections.mcpTokens.deleteMany({});
				await token(rowKey);
				await token(b._id);
				await pending(pendingKey);
				await oauth.completeAuthorization({ state: "st", code: "c", userId: a._id });
				expect((await tokens()).sort()).toEqual(
					[
						[b._id.toString(), "old"],
						["gw-a", "new"],
					].sort()
				);
			}
		}
	);

	it("refuses another user's flow, under either key", async () => {
		await h.enableRekey();
		for (const key of [b._id, b.gatewayUserId]) {
			await pending(key);
			await expect(
				oauth.completeAuthorization({ state: "st", code: "c", userId: a._id })
			).rejects.toThrow(oauth.OAuthUserMismatchError);
		}
		expect(await tokens()).toEqual([]);
	});

	it("stores the account id while off", async () => {
		h.switchOffRekey();
		exchange();
		await pending(a._id);
		await oauth.completeAuthorization({ state: "st", code: "c", userId: a._id });
		expect(await tokens()).toEqual([[a._id.toString(), "new"]]);
	});

	it("tries again when a row for another address is stored before the write (off)", async () => {
		h.switchOffRekey();
		exchange();
		await pending(a._id);
		const real = dbm.collections.mcpTokens.deleteMany.bind(dbm.collections.mcpTokens);
		const spy = vi
			.spyOn(dbm.collections.mcpTokens, "deleteMany")
			.mockImplementationOnce(async (...args) => {
				const result = await real(...args);
				await token(a._id, undefined, { url: "https://elsewhere.test/mcp" });
				return result;
			});
		await oauth.completeAuthorization({ state: "st", code: "c", userId: a._id });
		expect(spy).toHaveBeenCalledTimes(2);
		spy.mockRestore();
		expect(await tokens()).toEqual([[a._id.toString(), "new"]]);
	});
});

describe("a refused token", () => {
	it.each(["running", "done"])(
		"is removed under both keys, only the user's (%s)",
		async (state) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			const expired = new Date(Date.now() - 1000);
			await token(a._id, expired);
			await token(a.gatewayUserId, expired);
			await token(b._id, expired);
			sdk.auth.mockImplementation(async (provider: OAuthClientProvider) => {
				await provider.invalidateCredentials?.("tokens");
				throw new Error("invalid_grant");
			});
			await oauth.bearerFor({ connector: connector() as never, userId: a._id });
			expect(await tokens()).toEqual([[b._id.toString(), "old"]]);
		}
	);

	/** The row a refresh uses is under the write key, the gateway id. */
	const expired = () => new Date(Date.now() - 1000);
	const run = () => oauth.bearerFor({ connector: connector() as never, userId: a._id });

	it("leaves a sign-in made during the refresh, whatever clock dated it", async () => {
		await h.enableRekey();
		await token(a.gatewayUserId, expired());
		sdk.auth.mockImplementation(async (provider: OAuthClientProvider) => {
			// As written by a process whose clock is an hour behind.
			const behind = new Date(Date.now() - 3_600_000);
			await token(a._id, undefined, {
				accessTokenSealed: seal("later"),
				signedInAt: behind,
				updatedAt: behind,
			});
			await provider.invalidateCredentials?.("tokens");
			throw new Error("invalid_grant");
		});
		expect(await run()).toBe("later");
		expect(await tokens()).toEqual([[a._id.toString(), "later"]]);
	});

	it.each(["running", "done"])(
		"keeps the other row when the one used has no refresh token (%s)",
		async (state) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			await token(a._id, undefined, { accessTokenSealed: seal("other") });
			await token(a.gatewayUserId, expired());
			await dbm.collections.mcpTokens.updateOne(
				{ userId: a.gatewayUserId },
				{ $unset: { refreshTokenSealed: "" } }
			);
			expect(await run()).toBeNull();
			expect(await tokens()).toEqual([[a._id.toString(), "other"]]);
		}
	);

	it.each(["running", "done"])(
		"keeps the other row when no server refused anything (%s)",
		async (state) => {
			await h.enableRekey();
			if (state === "done") await h.finishRekey();
			await token(a._id, undefined, { accessTokenSealed: seal("other") });
			await token(a.gatewayUserId, expired());
			// A timeout or a 5xx: the SDK throws and refuses nothing.
			sdk.auth.mockRejectedValue(new Error("timeout"));
			expect(await run()).toBe("other");
			expect(await tokens()).toEqual([[a._id.toString(), "other"]]);
		}
	);
});
