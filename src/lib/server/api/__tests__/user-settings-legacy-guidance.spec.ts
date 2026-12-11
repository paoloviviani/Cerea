import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { collections, ready } from "$lib/server/database";
import { authCondition } from "$lib/server/auth";
import { createTestUser, cleanupTestData } from "./testHelpers";
import { testRequest } from "$lib/server/__tests__/testRequest";
import { GET, POST } from "../../../../routes/api/v2/user/settings/+server";
import { POST as legacyPOST } from "../../../../routes/settings/(nav)/+server";

/**
 * The per-model "extra guidance" switch is gone. A settings document (or an older client's save) that
 * still carries `guidanceOverrides` must keep loading and saving: the field is ignored, never a 400.
 */
beforeAll(async () => {
	await ready;
});

const call = (handler: typeof POST, path: string, locals: App.Locals, body: unknown) =>
	testRequest(handler, {
		path,
		locals,
		method: "POST",
		body: JSON.stringify(body),
		headers: { "Content-Type": "application/json" },
	});

describe("an old settings document with guidanceOverrides", () => {
	beforeEach(async () => {
		await cleanupTestData();
		await collections.settings.deleteMany({});
	}, 20000);

	it("still reads, without exposing the field", async () => {
		const { locals } = await createTestUser();
		await collections.settings.insertOne({
			...authCondition(locals),
			guidanceOverrides: { "some-model": false },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await testRequest(GET, { path: "/api/v2/user/settings", locals });
		expect(res.status).toBe(200);
		expect(JSON.stringify(await res.json())).not.toContain("guidanceOverrides");
	}, 20000);

	it.each([
		["v2", POST, "/api/v2/user/settings"],
		["legacy", legacyPOST, "/settings"],
	])(
		"still saves a body that carries it (%s)",
		async (_n, handler, path) => {
			const { locals } = await createTestUser();
			const res = await call(handler as typeof POST, path, locals, {
				guidanceOverrides: { "some-model": false },
				accent: "teal",
			});
			expect(res.status).toBe(200);
			const doc = await collections.settings.findOne(authCondition(locals));
			expect(doc).toBeTruthy();
			expect((doc as Record<string, unknown>).guidanceOverrides).toBeUndefined();
		},
		20000
	);
});
