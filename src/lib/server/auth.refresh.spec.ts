/**
 * A database that fails while a token is being refreshed must not sign the user out, and a refresh
 * token is sent to the provider once.
 */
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
const { refreshTokenGrant } = await import("openid-client");

beforeAll(async () => {
	await database.ready;
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.mocked(refreshTokenGrant).mockClear();
	await database.collections.sessions.deleteMany({});
	await database.collections.semaphores.deleteMany({});
});

/** A session of its own for each test: what a failed write keeps is kept by session. */
let id = "";
let next = 0;
async function session(expiresAt: Date) {
	id = `s${++next}`;
	await database.collections.sessions.insertOne({
		sessionId: id,
		oauth: { token: { value: "old", expiresAt }, refreshToken: "refresh" },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: addMinutes(new Date(), 60),
	} as never);
}

const find = () => findUser(id, undefined, new URL("https://chat.invalid/"));
const stored = async () => (await database.collections.sessions.findOne({ sessionId: id }))?.oauth;
const locks = () => database.collections.semaphores.countDocuments();
const lockKey = () => `oauth.token.refresh:${id}`;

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
});

describe("findUser when the refreshed tokens cannot be stored", () => {
	const away = () =>
		vi
			.spyOn(database.collections.sessions, "updateOne")
			.mockRejectedValue(new Error("database away"));

	it.each([
		["about to expire", 2],
		["expired", -1],
	])("serves the new tokens and never sends the spent one again (%s)", async (_name, minutes) => {
		await session(addMinutes(new Date(), minutes));
		const write = away();
		for (let request = 0; request < 2; request++) {
			expect(await find()).toMatchObject({
				invalidateSession: false,
				oauth: { token: { value: "new" }, refreshToken: "rotated" },
			});
		}
		expect(refreshTokenGrant).toHaveBeenCalledTimes(1);
		// No other process may refresh while the database has the spent token.
		expect(await locks()).toBe(1);

		write.mockRestore();
		expect((await find()).oauth?.token.value).toBe("new");
		expect(await stored()).toMatchObject({ refreshToken: "rotated" });
		expect(refreshTokenGrant).toHaveBeenCalledTimes(1);
		expect(await locks()).toBe(0);
	});

	it("tries the write again before giving it up", async () => {
		await session(addMinutes(new Date(), 2));
		vi.spyOn(database.collections.sessions, "updateOne").mockRejectedValueOnce(
			new Error("database away")
		);
		await find();
		expect(await stored()).toMatchObject({ refreshToken: "rotated" });
		expect(await locks()).toBe(0);
	});

	it("does not store them over a session that has other tokens by then", async () => {
		await session(addMinutes(new Date(), 2));
		const write = away();
		await find();
		write.mockRestore();
		await database.collections.sessions.updateOne(
			{ sessionId: id },
			{
				$set: {
					"oauth.refreshToken": "newer",
					"oauth.token": { value: "other", expiresAt: addMinutes(new Date(), 60) },
				},
			}
		);
		expect((await find()).oauth?.token.value).toBe("other");
		expect(await stored()).toMatchObject({ refreshToken: "newer" });
	});
});

describe("findUser and a refresh lock that is held", () => {
	const hold = () =>
		database.collections.semaphores.insertOne({
			key: lockKey(),
			createdAt: new Date(),
			updatedAt: new Date(),
			deleteAt: addMinutes(new Date(), 3),
		} as never);

	it("releases the lock again when the first release fails", async () => {
		await session(addMinutes(new Date(), 2));
		vi.spyOn(database.collections.semaphores, "deleteOne").mockRejectedValueOnce(
			new Error("database away")
		);
		await find();
		expect(await locks()).toBe(0);
	});

	it("fails the request, without signing out, while the lock stays held", async () => {
		await session(subMinutes(new Date(), 1));
		await hold();
		await expect(find()).rejects.toThrow("could not be refreshed");
		expect(refreshTokenGrant).not.toHaveBeenCalled();
	}, 15_000);

	it("never passes an expired token as signed in once the lock is gone", async () => {
		await session(subMinutes(new Date(), 1));
		await hold();
		const request = find();
		const outcome = expect(request).rejects.toThrow("could not be refreshed");
		await new Promise((resolve) => setTimeout(resolve, 500));
		await database.collections.semaphores.deleteMany({});
		await outcome;
	});

	it("takes the token the lock's holder stored", async () => {
		await session(subMinutes(new Date(), 1));
		await hold();
		const request = find();
		await new Promise((resolve) => setTimeout(resolve, 500));
		await database.collections.sessions.updateOne(
			{ sessionId: id },
			{ $set: { "oauth.token": { value: "theirs", expiresAt: addMinutes(new Date(), 60) } } }
		);
		await database.collections.semaphores.deleteMany({});
		expect((await request).oauth?.token.value).toBe("theirs");
	});
});
