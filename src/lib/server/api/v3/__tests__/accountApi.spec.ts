/** Public links, usage and export of `/api/v3`, through the real request hook. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const state = vi.hoisted(() => ({ report: vi.fn(), usageOn: true, exportOn: true }));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	const appConfig = new Proxy({} as typeof real.appConfig, {
		get: (_, key: keyof typeof real.appConfig) =>
			key === "ENABLE_DATA_EXPORT" ? state.exportOn : real.appConfig[key],
	});
	return { ...real, appConfig };
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async (userId: unknown) => ({
		value: `gw-${String(userId)}`,
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
vi.mock("#lib/server/usage/registry.ts", () => ({
	usageProviders: [{ id: "p", isEnabled: () => state.usageOn, getReport: state.report }],
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestConversation } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { setSharingEnabled, forgetSharingSettingsCache } =
	await import("#lib/server/sharing/settings.ts");
const { MAX_ACTIVE_SHARES_PER_USER } = await import("#lib/server/sharing/shares.ts");
const shares = await import("../../../../../routes/api/v3/shares/+server.ts");
const share = await import("../../../../../routes/api/v3/shares/[id]/+server.ts");
const usage = await import("../../../../../routes/api/v3/usage/+server.ts");
const exported = await import("../../../../../routes/api/v3/export/+server.ts");

type Who = Awaited<ReturnType<typeof testCaller>>;
type Caller = Who["app"];

afterEach(async () => {
	state.usageOn = true;
	state.exportOn = true;
	await collections.sharedArtifacts.deleteMany({});
	await collections.shareSettings.deleteMany({});
	await collections.messageEvents.deleteMany({});
	forgetSharingSettingsCache();
	await cleanupTestData();
});

const artifact = '<artifact identifier="n" type="markdown" title="Notes"># n</artifact>';

async function chatOf(who: Who) {
	const chat = await createTestConversation(who.locals, {
		title: "Chat",
		messages: [
			{
				id: "m1",
				from: "assistant",
				content: artifact,
				createdAt: new Date(),
				updatedAt: new Date(),
				children: [],
			} as never,
		],
	});
	return chat._id.toString();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const create = (as: Caller, body: unknown) =>
	as(shares.POST, "/api/v3/shares", { method: "POST", body });
const list = async (as: Caller, query = "") => json(await as(shares.GET, `/api/v3/shares${query}`));
const patch = (as: Caller, id: string, body: unknown) =>
	as(share.PATCH, `/api/v3/shares/${id}`, { method: "PATCH", params: { id }, body });
const revoke = (as: Caller, id: string) =>
	as(share.DELETE, `/api/v3/shares/${id}`, { method: "DELETE", params: { id } });
const textLink = (conversationId: string, extra: object = {}) => ({
	kind: "text",
	conversationId,
	identifier: "n",
	...extra,
});

describe("/api/v3/shares", () => {
	it("makes a link, lists it without its address, changes and revokes it", async () => {
		const who = await testCaller();
		const chat = await chatOf(who);
		const res = await create(who.app, textLink(chat, { expiryDays: 7 }));
		expect(res.status, await res.clone().text()).toBe(201);
		const made = await json(res);
		expect(made.url).toContain("/");
		expect(made.share).toMatchObject({ title: "Notes", audience: "signed_in", status: "active" });
		expect(made.share).not.toHaveProperty("ownerId");
		expect(made.share).not.toHaveProperty("tokenHash");
		const id = made.share.id as string;

		// The same thing again is refused, so a retried call makes no second link.
		const again = await create(who.app, textLink(chat));
		expect(again.status).toBe(409);
		expect((await json(again)).code).toBe("conflict");

		const listed = await list(who.web);
		expect(listed).toMatchObject({ enabled: true, nextCursor: null });
		expect(listed.items).toHaveLength(1);
		expect(listed.items[0]).not.toHaveProperty("url");

		const changed = await json(await patch(who.app, id, { expiryDays: null }));
		expect(changed.share).not.toHaveProperty("expiresAt");
		expect(changed).not.toHaveProperty("url");
		const opened = await json(await patch(who.app, id, { audience: "anyone" }));
		expect(opened.share.audience).toBe("anyone");
		expect(opened.url).toBeTruthy();
		expect((await patch(who.app, id, { expiryDays: 3 })).status).toBe(400);

		expect((await revoke(who.app, id)).status).toBe(204);
		expect((await revoke(who.app, id)).status).toBe(404);
		expect((await list(who.app)).items[0].status).toBe("revoked");
	});

	it("pages the list", async () => {
		const who = await testCaller();
		for (let i = 0; i < 3; i++) await create(who.app, textLink(await chatOf(who)));
		const first = await list(who.app, "?limit=2");
		expect(first.items).toHaveLength(2);
		const rest = await list(who.app, `?limit=2&cursor=${first.nextCursor}`);
		expect(rest.items).toHaveLength(1);
		expect(rest.nextCursor).toBeNull();
	});

	it("keeps another user's chats and links out of reach", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const chat = await chatOf(who);
		const id = (await json(await create(who.app, textLink(chat)))).share.id as string;
		expect((await create(other.app, textLink(chat))).status).toBe(404);
		expect((await patch(other.app, id, { rotate: true })).status).toBe(404);
		expect((await revoke(other.app, id)).status).toBe(404);
		expect((await list(other.app)).items).toEqual([]);
		for (const res of [
			await who.signedOut(shares.GET, "/api/v3/shares"),
			await create(who.signedOut, textLink(chat)),
			await patch(who.signedOut, id, {}),
			await revoke(who.signedOut, id),
		]) {
			expect(res.status).toBe(401);
		}
	});

	it("follows the sharing switch and the per-user limit", async () => {
		const who = await testCaller();
		const chat = await chatOf(who);
		const id = (await json(await create(who.app, textLink(chat)))).share.id as string;
		await setSharingEnabled(false);
		expect((await create(who.app, textLink(await chatOf(who)))).status).toBe(403);
		expect((await patch(who.app, id, { rotate: true })).status).toBe(403);
		expect((await list(who.app)).enabled).toBe(false);
		expect((await revoke(who.app, id)).status).toBe(204);
		await setSharingEnabled(true);

		const row = await collections.sharedArtifacts.findOne({});
		await collections.sharedArtifacts.insertMany(
			Array.from({ length: MAX_ACTIVE_SHARES_PER_USER }, (_, i) => ({
				...(row as NonNullable<typeof row>),
				_id: new ObjectId(),
				tokenHash: `h${i}`,
				artifactId: `a${i}`,
				revokedAt: null,
			}))
		);
		const over = await create(who.app, textLink(await chatOf(who)));
		expect((await json(over)).code).toBe("limit_reached");
	});

	it("refuses an agent's file where coding agents are not available", async () => {
		const who = await testCaller();
		const res = await create(who.app, {
			kind: "agent",
			fileId: "0".repeat(24),
			sha256: "a".repeat(64),
			type: "file",
		});
		expect(res.status).toBe(404);
	});
});

describe("/api/v3/usage", () => {
	it("answers the report, with no figure for a counter nobody read", async () => {
		const who = await testCaller();
		state.report.mockResolvedValue({
			sections: [
				{
					title: "Quotas",
					entries: [
						{ label: "Spend", used: 1.5, limit: 10, unit: "EUR", scope: "user" },
						{ label: "Unread", used: 0, limit: 10, unit: "EUR", unknown: true },
					],
				},
			],
		});
		for (const as of [who.app, who.web]) {
			const res = await as(usage.GET, "/api/v3/usage");
			expect(res.status).toBe(200);
			const [section] = (await json(res)).sections;
			expect(section.entries[0].used).toBe(1.5);
			expect(section.entries[1]).not.toHaveProperty("used");
		}
		// The report is read with the caller's own token.
		expect(state.report.mock.calls[0][0].locals.token).toBe(`gw-${who.user._id}`);
		expect((await who.signedOut(usage.GET, "/api/v3/usage")).status).toBe(401);
	});

	it("has no sections where usage is off", async () => {
		const who = await testCaller();
		state.usageOn = false;
		expect(await json(await who.app(usage.GET, "/api/v3/usage"))).toEqual({ sections: [] });
	});
});

describe("/api/v3/export", () => {
	const download = (as: Caller, admin: boolean) =>
		as(exported.GET, "/api/v3/export", { locals: { isAdmin: admin } });

	it("is never an app's, and needs an administrator and the operator's switch", async () => {
		const who = await testCaller();
		expect((await who.signedOut(exported.GET, "/api/v3/export")).status).toBe(401);
		state.exportOn = false;
		expect((await download(who.web, true)).status).toBe(403);
		state.exportOn = true;
		expect((await download(who.web, false)).status).toBe(403);
		expect((await download(who.app, true)).status).toBe(403);
	});

	it("streams a zip once an hour", async () => {
		const who = await testCaller();
		await chatOf(who);
		const res = await download(who.web, true);
		expect(res.status, await res.clone().text()).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/zip");
		expect(res.headers.get("content-disposition")).toMatch(
			/attachment; filename="cerea-export-\d{4}-\d\d-\d\d\.zip"/
		);
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.subarray(0, 2).toString()).toBe("PK");
		await vi.waitFor(async () =>
			expect(await collections.messageEvents.countDocuments({ type: "export" })).toBe(1)
		);
		expect((await download(who.web, true)).status).toBe(429);
	});
});
