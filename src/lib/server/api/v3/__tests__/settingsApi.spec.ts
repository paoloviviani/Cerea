/** Settings, billing accounts and document readers of `/api/v3`, through the real request hook. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listBillingAccountsEndpoint, listDocumentReadersEndpoint } from "#lib/api/v3/billing.ts";
import { getSettingsEndpoint } from "#lib/api/v3/settings.ts";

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
vi.mock("#lib/server/gatewayFetch.ts", async (original) => {
	const real = await original<typeof import("#lib/server/gatewayFetch.ts")>();
	return {
		...real,
		gatewayFetch: async (...args: Parameters<typeof real.gatewayFetch>) =>
			String(args[0]).endsWith("/billing/groups")
				? Response.json({
						data: [
							{ id: "1", name: "lab", description: "The lab", is_default: false },
							{ id: "2", name: "course", is_default: true },
						],
					})
				: real.gatewayFetch(...args),
	};
});
vi.mock("#lib/server/knowledge/readers.ts", () => ({
	readerModelsFor: async (token?: string) =>
		token
			? [
					{ id: "markitdown", local: true },
					{ id: "mistral-ocr", local: false },
				]
			: null,
}));
vi.mock("#lib/server/files/extractDocument.ts", () => ({
	resolveExtractorModel: async () => "markitdown",
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const settings = await import("../../../../../routes/api/v3/settings/+server.ts");
const billing = await import("../../../../../routes/api/v3/billing-accounts/+server.ts");
const readers = await import("../../../../../routes/api/v3/document-readers/+server.ts");

const BASE = "test-org/test-model";
const DOTTED = "org/model-1.5";

afterEach(async () => {
	await cleanupTestData();
	await collections.settings.deleteMany({});
});

type Caller = Awaited<ReturnType<typeof testCaller>>;
const read = async (who: Caller) =>
	getSettingsEndpoint.response.parse(
		await (await who.app(settings.GET, "/api/v3/settings")).json()
	);
const patch = (who: Caller["app"], body: object) =>
	who(settings.PATCH, "/api/v3/settings", { method: "PATCH", body });
const rowOf = (who: Caller) => collections.settings.findOne({ userId: who.user._id });

describe("GET /api/v3/settings", () => {
	it("gives the defaults of a new user, and nothing the web page alone uses", async () => {
		const who = await testCaller();
		const res = await who.app(settings.GET, "/api/v3/settings");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(getSettingsEndpoint.response.strict().safeParse(body).success).toBe(true);
		expect(body).toMatchObject({
			defaultModelId: BASE,
			instructions: null,
			language: null,
			webSearchEnabled: true,
			toolApprovalPolicy: "manual",
			memoryEnabled: false,
			locationMode: "off",
			notifications: { permission: true, chatTurn: false },
		});
		expect(body.languages).toContain("en");
		for (const web of ["accent", "streamingMode", "directPaste", "hidePromptExamples"]) {
			expect(body).not.toHaveProperty(web);
		}
		expect(await rowOf(who)).toBeNull();
	});

	it("refuses a signed-out request", async () => {
		const who = await testCaller();
		expect((await who.signedOut(settings.GET, "/api/v3/settings")).status).toBe(401);
		expect((await patch(who.signedOut, { memoryEnabled: true })).status).toBe(401);
		expect(await collections.settings.countDocuments()).toBe(0);
	});
});

describe("PATCH /api/v3/settings", () => {
	it("changes only what is sent, and keeps what only the web uses", async () => {
		const who = await testCaller();
		await collections.settings.insertOne({
			userId: who.user._id,
			activeModel: BASE,
			accent: "teal",
			globalSystemPrompt: "Be brief.",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await patch(who.app, { memoryEnabled: true, language: "it" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ memoryEnabled: true, language: "it" });
		expect(await rowOf(who)).toMatchObject({
			accent: "teal",
			globalSystemPrompt: "Be brief.",
			activeModel: BASE,
			memoryEnabled: true,
			locale: "it",
		});
		await patch(who.app, { instructions: null, language: null });
		const row = await rowOf(who);
		expect(row).not.toHaveProperty("globalSystemPrompt");
		expect(row).not.toHaveProperty("locale");
		expect(row?.memoryEnabled).toBe(true);
	});

	it("changes per-model records one id at a time, ids with dots included", async () => {
		const who = await testCaller();
		await patch(who.app, { reasoningEfforts: { [DOTTED]: "high", [BASE]: "low" } });
		await patch(who.app, { reasoningEfforts: { [BASE]: null }, toolOverrides: { [BASE]: true } });
		expect(await read(who)).toMatchObject({
			reasoningEfforts: { [DOTTED]: "high" },
			toolOverrides: { [BASE]: true },
			defaultModelId: BASE,
		});
		expect((await read(who)).reasoningEfforts).not.toHaveProperty([BASE]);
	});

	it("keeps every change of devices writing at once", async () => {
		const who = await testCaller();
		const ids = ["a", "b", "c", "d", "e"];
		const answers = await Promise.all([
			...ids.map((id) => patch(who.app, { reasoningEfforts: { [id]: "high" } })),
			patch(who.app, { instructions: "Be brief." }),
			patch(who.app, { notifications: { chatTurn: true } }),
			patch(who.app, { notifications: { permission: false } }),
		]);
		expect(answers.map((res) => res.status)).toEqual(answers.map(() => 200));
		const after = await read(who);
		expect(Object.keys(after.reasoningEfforts).sort()).toEqual(ids);
		expect(after.instructions).toBe("Be brief.");
		expect(after.notifications).toMatchObject({ chatTurn: true, permission: false });
		expect(await collections.settings.countDocuments()).toBe(1);
	});

	it("changes nothing when one field is refused", async () => {
		const who = await testCaller();
		for (const bad of [
			{ defaultModelId: "no/such-model" },
			{ language: "tlh" },
			{ documentReaderId: "not-a-reader" },
			{ reasoningEfforts: { [BASE]: "enormous" } },
			{ toolOverrides: { $where: true } },
		]) {
			const res = await patch(who.app, { memoryEnabled: true, ...bad });
			expect(res.status, JSON.stringify(bad)).toBe(400);
		}
		expect(await rowOf(who)).toBeNull();
	});

	it("sets the default model, the billing account and the document reader", async () => {
		const who = await testCaller();
		const res = await patch(who.app, {
			defaultModelId: "test-org/text-only",
			billingAccountId: "lab",
			documentReaderId: "mistral-ocr",
		});
		expect(res.status).toBe(200);
		expect(await rowOf(who)).toMatchObject({
			activeModel: "test-org/text-only",
			billingOrganization: "lab",
			documentReader: "mistral-ocr",
			documentReaderLocal: false,
		});
		expect((await patch(who.web, { memoryEnabled: true })).status).toBe(200);
		await patch(who.app, { billingAccountId: null, documentReaderId: null });
		expect(await read(who)).toMatchObject({ billingAccountId: null, documentReaderId: null });
	});

	it("touches only the caller's row, and refuses another user's custom model", async () => {
		const owner = await testCaller();
		const other = await testCaller();
		const { insertedId } = await collections.customModels.insertOne({
			userId: owner.user._id,
			name: "Mine",
			nameKey: "mine",
			baseModelId: BASE,
			systemPrompt: "x",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const id = `custom:${insertedId}`;
		expect((await patch(owner.app, { defaultModelId: id, instructions: "Mine." })).status).toBe(
			200
		);
		expect((await patch(other.app, { defaultModelId: id })).status).toBe(400);
		expect(await read(other)).toMatchObject({ instructions: null, defaultModelId: BASE });
		await collections.customModels.deleteMany({});
	});
});

describe("GET /api/v3/billing-accounts and /document-readers", () => {
	it("lists the accounts in pages, saying the default and the current one", async () => {
		const who = await testCaller();
		const page = async (query: string) =>
			listBillingAccountsEndpoint.response.parse(
				await (await who.app(billing.GET, `/api/v3/billing-accounts${query}`)).json()
			);
		const first = await page("?limit=1");
		expect(first.items).toEqual([{ id: "lab", name: "The lab", isDefault: false, current: false }]);
		const second = await page(`?limit=1&cursor=${first.nextCursor}`);
		expect(second.items).toEqual([
			{ id: "course", name: "course", isDefault: true, current: true },
		]);
	});

	it("lists the readers and the server's default", async () => {
		const who = await testCaller();
		const res = await who.app(readers.GET, "/api/v3/document-readers");
		expect(listDocumentReadersEndpoint.response.parse(await res.json()).items).toEqual([
			{ id: "markitdown", isDefault: true },
			{ id: "mistral-ocr", isDefault: false },
		]);
	});

	it("refuses a signed-out request", async () => {
		const who = await testCaller();
		expect((await who.signedOut(billing.GET, "/api/v3/billing-accounts")).status).toBe(401);
		expect((await who.signedOut(readers.GET, "/api/v3/document-readers")).status).toBe(401);
	});
});
