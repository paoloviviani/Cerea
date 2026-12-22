/**
 * `updateUser.ts`'s gateway-preset wiring (ADR 0093 §4.2-4.3), isolated from
 * real config: `isGatewayPreset`/`resolveGatewayLogin`/`foldPendingStrays`
 * are mocked wholesale, since `config` is a process-wide snapshot no spec
 * can flip per-test (see `vitest-setup-server.ts`'s note on
 * `CODE_MACHINE_ISSUER`). `resolveGatewayLogin` itself is exercised for
 * real, against `mockGateway()`, in `gatewayLogin.spec.ts`; this file is
 * only about whether `updateUser.ts` wires the three calls correctly.
 */
import { afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { Cookies } from "@sveltejs/kit";
import type { TokenSet } from "#lib/server/auth.ts";

import { collections, ready } from "#lib/server/database.ts";
import { GatewayLoginError } from "#lib/server/identity/gatewayLogin.ts";
import { setPersonKeyMigrationEnabledForTests } from "#lib/server/identity/personKey.ts";

const resolveGatewayLogin = vi.fn();
const foldPendingStrays = vi.fn();
const isGatewayPreset = vi.fn(() => true);

vi.mock("#lib/server/identity/gatewayLogin.ts", async () => {
	const actual = await vi.importActual<typeof import("#lib/server/identity/gatewayLogin.ts")>(
		"#lib/server/identity/gatewayLogin.ts"
	);
	return {
		...actual,
		isGatewayPreset: () => isGatewayPreset(),
		resolveGatewayLogin: (...args: unknown[]) => resolveGatewayLogin(...args),
		foldPendingStrays: (...args: unknown[]) => foldPendingStrays(...args),
	};
});

const { updateUser } = await import("./updateUser");

const userData = {
	preferred_username: "gw-username",
	name: "Gateway Person",
	sub: "gw-sub",
	email: "gw-person@example.org",
};
Object.freeze(userData);

const token = {
	access_token: "gw-access-token",
	expires_at: Math.floor(Date.now() / 1000) + 3600,
	expires_in: 3600,
} as unknown as TokenSet;

// @ts-expect-error SvelteKit cookies dumb mock
const cookiesMock: Cookies = { set: vi.fn() };

beforeAll(async () => {
	await ready;
});

afterEach(() => {
	setPersonKeyMigrationEnabledForTests(undefined);
	vi.clearAllMocks();
});

describe("updateUser on a gateway preset", () => {
	it.each(["a new account", "an existing account"])(
		"stores the session of %s under the person key once the re-key is on",
		async (kind) => {
			setPersonKeyMigrationEnabledForTests(true);
			const gatewayUserId = `gw-${new ObjectId().toString()}`;
			const existing =
				kind === "an existing account"
					? {
							_id: new ObjectId(),
							createdAt: new Date(),
							updatedAt: new Date(),
							name: "n",
							hfUserId: new ObjectId().toString(),
							gatewayUserId,
						}
					: null;
			if (existing) await collections.users.insertOne(existing as never);
			resolveGatewayLogin.mockResolvedValueOnce({
				user: existing,
				gatewayUserId,
				pendingStrays: [],
			});

			const sessionId = new ObjectId().toString();
			const locals = { sessionId } as unknown as App.Locals;
			await updateUser({ userData, token, locals, cookies: cookiesMock });

			// `locals.sessionId` is replaced at sign-in.
			const session = await collections.sessions.findOne({ sessionId: locals.sessionId });
			expect(session?.userId).toBe(gatewayUserId);
			const user = await collections.users.findOne({ gatewayUserId });
			assert(user);
			await collections.users.deleteOne({ _id: user._id });
			await collections.sessions.deleteMany({ sessionId: locals.sessionId });
			await collections.settings.deleteMany({
				userId: { $in: [user._id, gatewayUserId] as never[] },
			});
		}
	);

	it("stamps gatewayUserId on a brand-new account and folds the pending strays", async () => {
		const gatewayUserId = `gw-${new ObjectId().toString()}`;
		const strayId = new ObjectId();
		resolveGatewayLogin.mockResolvedValueOnce({
			user: null,
			gatewayUserId,
			pendingStrays: [strayId],
		});

		const locals = { sessionId: new ObjectId().toString() } as unknown as App.Locals;
		await updateUser({ userData, token, locals, cookies: cookiesMock });

		const created = await collections.users.findOne({ gatewayUserId });
		assert(created);
		expect(foldPendingStrays).toHaveBeenCalledWith(created._id, [strayId]);

		await collections.users.deleteOne({ _id: created._id });
		await collections.sessions.deleteMany({ userId: created._id });
		await collections.settings.deleteMany({ userId: created._id });
	});

	it("updates the resolved target in place and does not fold anything", async () => {
		const gatewayUserId = `gw-existing-${new ObjectId().toString()}`;
		const { insertedId } = await collections.users.insertOne({
			_id: new ObjectId(),
			createdAt: new Date(),
			updatedAt: new Date(),
			name: "old name",
			hfUserId: "irrelevant-on-a-gateway-preset",
			gatewayUserId,
		} as never);
		resolveGatewayLogin.mockResolvedValueOnce({
			user: await collections.users.findOne({ _id: insertedId }),
			gatewayUserId,
			pendingStrays: [],
		});

		const locals = { sessionId: new ObjectId().toString() } as unknown as App.Locals;
		await updateUser({ userData, token, locals, cookies: cookiesMock });

		const updated = await collections.users.findOne({ _id: insertedId });
		expect(updated?.name).toBe(userData.name);
		expect(updated?.hfUserId).toBe(userData.sub);
		expect(foldPendingStrays).not.toHaveBeenCalled();

		await collections.users.deleteOne({ _id: insertedId });
		await collections.sessions.deleteMany({ userId: insertedId });
	});

	it("re-keys a flagged account's rows at its first gateway login (ADR 0161) and clears the flag", async () => {
		const gatewayUserId = `gw-pending-${new ObjectId().toString()}`;
		const userId = new ObjectId();
		await collections.users.insertOne({
			_id: userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			name: "waiting",
			hfUserId: "irrelevant-on-a-gateway-preset",
			gatewayUserId,
			personKeyPending: true,
		} as never);
		const conversationId = new ObjectId();
		await collections.conversations.insertOne({
			_id: conversationId,
			userId,
			title: "t",
			messages: [],
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		setPersonKeyMigrationEnabledForTests(true);
		resolveGatewayLogin.mockResolvedValueOnce({
			user: await collections.users.findOne({ _id: userId }),
			gatewayUserId,
			pendingStrays: [],
		});

		const locals = { sessionId: new ObjectId().toString() } as unknown as App.Locals;
		await updateUser({ userData, token, locals, cookies: cookiesMock });

		const row = await collections.conversations.findOne({ _id: conversationId });
		expect(row?.userId as unknown).toBe(gatewayUserId);
		expect((await collections.users.findOne({ _id: userId }))?.personKeyPending).toBeUndefined();

		await collections.conversations.deleteMany({ _id: conversationId });
		await collections.users.deleteOne({ _id: userId });
		await collections.sessions.deleteMany({ userId });
	});

	it("claims a visitor's chats under the person key at login (ADR 0161)", async () => {
		const gatewayUserId = `gw-claim-${new ObjectId().toString()}`;
		const userId = new ObjectId();
		await collections.users.insertOne({
			_id: userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			name: "claimer",
			hfUserId: "irrelevant-on-a-gateway-preset",
			gatewayUserId,
		} as never);
		const sessionId = new ObjectId().toString();
		const conversationId = new ObjectId();
		await collections.conversations.insertOne({
			_id: conversationId,
			sessionId,
			title: "t",
			messages: [],
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		setPersonKeyMigrationEnabledForTests(true);
		resolveGatewayLogin.mockResolvedValueOnce({
			user: await collections.users.findOne({ _id: userId }),
			gatewayUserId,
			pendingStrays: [],
		});

		const locals = { sessionId } as unknown as App.Locals;
		await updateUser({ userData, token, locals, cookies: cookiesMock });

		const row = await collections.conversations.findOne({ _id: conversationId });
		expect(row?.userId as unknown).toBe(gatewayUserId);
		expect(row?.sessionId).toBeUndefined();

		await collections.conversations.deleteMany({ _id: conversationId });
		await collections.users.deleteOne({ _id: userId });
		await collections.sessions.deleteMany({ userId });
	});

	// About the re-key switched off.
	it.skipIf(process.env.PERSON_KEY_FORCE)(
		"leaves a flagged account's rows alone while the re-key is switched off",
		async () => {
			setPersonKeyMigrationEnabledForTests(false);
			const gatewayUserId = `gw-pending-${new ObjectId().toString()}`;
			const userId = new ObjectId();
			await collections.users.insertOne({
				_id: userId,
				createdAt: new Date(),
				updatedAt: new Date(),
				name: "waiting",
				hfUserId: "irrelevant-on-a-gateway-preset",
				gatewayUserId,
				personKeyPending: true,
			} as never);
			const conversationId = new ObjectId();
			await collections.conversations.insertOne({
				_id: conversationId,
				userId,
				title: "t",
				messages: [],
				model: "m",
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			resolveGatewayLogin.mockResolvedValueOnce({
				user: await collections.users.findOne({ _id: userId }),
				gatewayUserId,
				pendingStrays: [],
			});

			const locals = { sessionId: new ObjectId().toString() } as unknown as App.Locals;
			await updateUser({ userData, token, locals, cookies: cookiesMock });

			const row = await collections.conversations.findOne({ _id: conversationId });
			expect(row?.userId as unknown).toEqual(userId);
			expect((await collections.users.findOne({ _id: userId }))?.personKeyPending).toBe(true);

			await collections.conversations.deleteMany({ _id: conversationId });
			await collections.users.deleteOne({ _id: userId });
			await collections.sessions.deleteMany({ userId });
		}
	);

	it("fails the login closed and never touches the database when the gateway refuses", async () => {
		resolveGatewayLogin.mockRejectedValueOnce(
			new GatewayLoginError(403, "This account is not enabled here.")
		);
		const countBefore = await collections.users.countDocuments({});

		const locals = { sessionId: new ObjectId().toString() } as unknown as App.Locals;
		await expect(
			updateUser({ userData, token, locals, cookies: cookiesMock })
		).rejects.toMatchObject({ status: 403 });

		expect(await collections.users.countDocuments({})).toBe(countBefore);
	});
});
