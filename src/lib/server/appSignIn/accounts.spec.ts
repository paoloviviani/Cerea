/**
 * Connected apps: what a user can list and remove from the web session only, and what an account
 * merge and an erasure do with their sign-ins (both end them).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import superjson from "superjson";

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { mergeChatUsers } from "#lib/server/identity/mergeChatUsers.ts";
import { runErasure } from "#lib/server/identity/erasure.ts";
import { GET } from "../../../routes/api/v2/user/app-sign-ins/+server.ts";
import { DELETE } from "../../../routes/api/v2/user/app-sign-ins/[id]/+server.ts";
import { exchange, makeCode, signIn } from "./testSignIn.ts";
import { useAccessToken } from "./store.ts";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await cleanupTestData();
	await collections.erasures.deleteMany({});
});

describe("the settings endpoints", () => {
	let me: Awaited<ReturnType<typeof createTestUser>>;
	beforeEach(async () => {
		me = await createTestUser();
	});

	const list = (locals: Partial<App.Locals> = {}) =>
		testRequest(GET, {
			path: "/api/v2/user/app-sign-ins",
			headers: { cookie: me.cookie },
			locals,
		});
	const remove = (id: string, locals: Partial<App.Locals> = {}) =>
		testRequest(DELETE, {
			path: `/api/v2/user/app-sign-ins/${id}`,
			method: "DELETE",
			headers: { cookie: me.cookie, origin: "http://localhost:5173" },
			params: { id },
			locals,
		});

	it("lists the user's own, with no hashes or internal fields", async () => {
		const mine = await signIn(me.user._id);
		await signIn((await createTestUser()).user._id);
		const res = await list();
		const { data } = superjson.parse<{ data: Record<string, unknown>[] }>(await res.text());
		expect(data).toHaveLength(1);
		expect(Object.keys(data[0]).sort()).toEqual([
			"appName",
			"createdAt",
			"deviceName",
			"id",
			"lastUsedAt",
		]);
		expect(data[0].id).toBe(mine.signInId);
	});

	it("removes one, ending its tokens", async () => {
		const mine = await signIn(me.user._id);
		expect((await remove(mine.signInId)).status).toBe(200);
		expect(await useAccessToken(mine.accessToken)).toBeNull();
		expect((await remove(mine.signInId)).status).toBe(404);
	});

	it("does not remove another user's", async () => {
		const theirs = await signIn((await createTestUser()).user._id);
		expect((await remove(theirs.signInId)).status).toBe(404);
		expect((await remove("nope")).status).toBe(404);
		expect(await useAccessToken(theirs.accessToken)).not.toBeNull();
	});

	it("answers only a web session: not an app, not nobody", async () => {
		const mine = await signIn(me.user._id);
		const app = { appSignIn: { id: mine.signInId, appName: "a", deviceName: "b" } };
		expect((await list(app)).status).toBe(401);
		expect((await remove(mine.signInId, app)).status).toBe(401);
		expect((await list({ user: undefined })).status).toBe(401);
		expect((await remove(mine.signInId, { user: undefined })).status).toBe(401);
		expect(await useAccessToken(mine.accessToken)).not.toBeNull();
	});
});

describe("accounts that go away", () => {
	it("a merge ends the stray's sign-ins and codes, and keeps the target's", async () => {
		const stray = (await createTestUser()).user._id;
		const target = (await createTestUser()).user._id;
		const old = await signIn(stray);
		const kept = await signIn(target);
		const pending = await makeCode(stray);
		await mergeChatUsers(stray, target);
		expect(await useAccessToken(old.accessToken)).toBeNull();
		expect((await exchange(pending)).ok).toBe(false);
		expect(await useAccessToken(kept.accessToken)).not.toBeNull();
		// Nothing moved: the target has its own sign-in only.
		expect(await collections.appSignIns.countDocuments()).toBe(1);
		expect(await collections.appSignInRequests.countDocuments({ userId: stray })).toBe(0);
	});

	it("an erasure removes every sign-in and code", async () => {
		const user = (await createTestUser()).user._id;
		const gatewayUserId = `gw-${new ObjectId()}`;
		await collections.users.updateOne({ _id: user }, { $set: { gatewayUserId } });
		const tokens = await signIn(user);
		const pending = await makeCode(user);
		await runErasure(new ObjectId().toString(), gatewayUserId, []);
		expect(await useAccessToken(tokens.accessToken)).toBeNull();
		expect((await exchange(pending)).ok).toBe(false);
		expect(await collections.appSignIns.countDocuments()).toBe(0);
		expect(await collections.appSignInRequests.countDocuments()).toBe(0);
	});
});
