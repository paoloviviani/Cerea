/** A database that fails while a token is being refreshed must not sign the user out. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { addMinutes, subMinutes } from "date-fns";

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				key === "OPENID_PROVIDER_URL"
					? "https://idp.invalid"
					: key === "OPENID_CLIENT_ID"
						? "test-client"
						: Reflect.get(target, key),
		}),
	};
});
vi.mock("openid-client", async (original) => {
	const real = await original<typeof import("openid-client")>();
	return {
		...real,
		discovery: vi.fn(
			async () =>
				new real.Configuration(
					{ issuer: "https://idp.invalid/", token_endpoint: "https://idp.invalid/token" },
					"client"
				)
		),
		refreshTokenGrant: vi.fn(async () => ({
			access_token: "new",
			token_type: "bearer",
			refresh_token: "rotated",
			expiresIn: () => 3600,
		})),
	};
});

const database = await import("#lib/server/database.ts");
const { findUser } = await import("./auth");

beforeAll(async () => {
	await database.ready;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await database.collections.sessions.deleteMany({});
	await database.collections.semaphores.deleteMany({});
});

async function session(expiresAt: Date) {
	await database.collections.sessions.insertOne({
		sessionId: "s1",
		oauth: { token: { value: "old", expiresAt }, refreshToken: "refresh" },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: addMinutes(new Date(), 60),
	} as never);
}

const find = () => findUser("s1", undefined, new URL("https://chat.invalid/"));

/** The read before the lock works; the one under it does not. */
function failSecondRead(before?: () => void) {
	const real = database.collections.sessions.findOne.bind(database.collections.sessions);
	let reads = 0;
	vi.spyOn(database.collections.sessions, "findOne").mockImplementation((async (filter: object) => {
		if (++reads === 2) {
			before?.();
			throw new Error("database away");
		}
		return real(filter);
	}) as never);
}

describe("findUser when the database fails during a token refresh", () => {
	it("keeps a token that is still good when the session cannot be read again", async () => {
		await session(addMinutes(new Date(), 2));
		failSecondRead();
		expect(await find()).toMatchObject({
			invalidateSession: false,
			oauth: { token: { value: "old" } },
		});
	});

	it("fails the request, without signing out, once the token has expired", async () => {
		await session(subMinutes(new Date(), 1));
		failSecondRead();
		await expect(find()).rejects.toThrow("database away");
	});

	it("does the same when the new token cannot be stored", async () => {
		await session(addMinutes(new Date(), 2));
		vi.spyOn(database.collections.sessions, "updateOne").mockRejectedValue(
			new Error("database away")
		);
		expect(await find()).toMatchObject({
			invalidateSession: false,
			oauth: { token: { value: "old" } },
		});
		await database.collections.sessions.deleteMany({});
		await session(subMinutes(new Date(), 1));
		await expect(find()).rejects.toThrow("database away");
	});
});
