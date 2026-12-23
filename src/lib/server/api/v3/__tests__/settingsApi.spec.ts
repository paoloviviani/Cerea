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
const BASE = "test-org/test-model";
const TEXT = "test-org/text-only";
/** What the gateway says: its answer about groups, and the models each billed account grants. */
const gateway = vi.hoisted(() => ({
	groups: undefined as undefined | ((init?: RequestInit) => Response | Promise<Response>),
	granted: {} as Record<string, string[] | number>,
}));
vi.mock("#lib/server/gatewayFetch.ts", async (original) => {
	const real = await original<typeof import("#lib/server/gatewayFetch.ts")>();
	return {
		...real,
		gatewayFetch: async (...args: Parameters<typeof real.gatewayFetch>) => {
			const headers = args[1]?.headers as Record<string, string> | undefined;
			if (String(args[0]).endsWith("/billing/groups")) {
				return (
					gateway.groups?.(args[1]) ??
					Response.json({
						data: [
							{ id: "1", name: "lab", description: "The lab", is_default: false },
							{ id: "2", name: "course", is_default: true },
						],
					})
				);
			}
			// A user's own list: the catalogue's two models unless the test says otherwise.
			if (headers?.["Authorization"]?.startsWith("Bearer gw-")) {
				const granted = gateway.granted[headers["x-bill-to"] ?? ""] ?? [BASE, TEXT];
				return typeof granted === "number"
					? new Response(null, { status: granted })
					: Response.json({ data: granted.map((id) => ({ id })) });
			}
			return real.gatewayFetch(...args);
		},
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
const gatewayModule = await import("#lib/server/gatewayFetch.ts");
const { testCaller } = await import("./appCaller.ts");
const settings = await import("../../../../../routes/api/v3/settings/+server.ts");
const webSettings = await import("../../../../../routes/settings/(nav)/+server.ts");
const billing = await import("../../../../../routes/api/v3/billing-accounts/+server.ts");
const models = await import("../../../../../routes/api/v3/models/+server.ts");
const readers = await import("../../../../../routes/api/v3/document-readers/+server.ts");

const DOTTED = "org/model-1.5";

afterEach(async () => {
	gateway.groups = undefined;
	gateway.granted = {};
	vi.restoreAllMocks();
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

	it("answers 204 with no body to `Prefer: return=minimal`, the change made", async () => {
		const who = await testCaller();
		for (const prefer of ["return=minimal", 'respond-async, Return="minimal"; x=1']) {
			const res = await who.app(settings.PATCH, "/api/v3/settings", {
				method: "PATCH",
				body: { memoryEnabled: true },
				headers: { prefer },
			});
			expect(res.status, prefer).toBe(204);
			expect(res.headers.get("preference-applied")).toBe("return=minimal");
			expect(await res.text()).toBe("");
		}
		expect((await rowOf(who))?.memoryEnabled).toBe(true);
		const whole = await who.app(settings.PATCH, "/api/v3/settings", {
			method: "PATCH",
			body: { memoryEnabled: false },
			headers: { prefer: "return=representation, return=minimal" },
		});
		expect(await whole.json()).toMatchObject({ memoryEnabled: false });
	});

	it("asks the gateway nothing for a switch whose answer is not wanted", async () => {
		const who = await testCaller();
		const spy = vi.spyOn(gatewayModule, "gatewayFetch");
		const res = await who.app(settings.PATCH, "/api/v3/settings", {
			method: "PATCH",
			body: { webSearchEnabled: false, toolOverrides: { [BASE]: true } },
			headers: { prefer: "return=minimal" },
		});
		expect(res.status).toBe(204);
		expect(spy).not.toHaveBeenCalled();
		// What does need checking is still asked.
		await who.app(settings.PATCH, "/api/v3/settings", {
			method: "PATCH",
			body: { defaultModelId: TEXT },
			headers: { prefer: "return=minimal" },
		});
		expect(spy).toHaveBeenCalledTimes(1);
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

	it("refuses a billing account that is not the user's, and keeps the stored one", async () => {
		const who = await testCaller();
		const res = await patch(who.app, { billingAccountId: "someone-elses", memoryEnabled: true });
		expect(res.status).toBe(400);
		expect((await res.json()).fields).toEqual(["body.billingAccountId"]);
		expect(await rowOf(who)).toBeNull();
	});

	it("checks a default model sent with a billing account under that account", async () => {
		const who = await testCaller();
		gateway.granted = { lab: [TEXT], course: [BASE] };
		const refused = await patch(who.app, { billingAccountId: "lab", defaultModelId: BASE });
		expect(refused.status).toBe(400);
		expect(await rowOf(who)).toBeNull();
		const res = await patch(who.app, { billingAccountId: "lab", defaultModelId: TEXT });
		expect(res.status).toBe(200);
		expect((await res.json()).defaultModelId).toBe(TEXT);
	});

	it("accepts no default under an account the gateway refuses, but does in an outage", async () => {
		const who = await testCaller();
		gateway.granted = { "": 403 };
		expect((await patch(who.app, { defaultModelId: TEXT })).status).toBe(400);
		expect((await read(who)).defaultModelId).toBeNull();
		gateway.granted = { "": 500 };
		expect((await patch(who.app, { defaultModelId: TEXT })).status).toBe(200);
		expect((await read(who)).defaultModelId).toBe(TEXT);
	});

	it("says there is no default when the user is not granted the stored one", async () => {
		const who = await testCaller();
		await patch(who.app, { defaultModelId: TEXT });
		gateway.granted = { "": [BASE] };
		expect((await read(who)).defaultModelId).toBeNull();
		// Kept, not overwritten: it comes back with the grant.
		gateway.granted = {};
		expect((await read(who)).defaultModelId).toBe(TEXT);
	});

	it("does not undo a default chosen while a read was repairing a stale one", async () => {
		const who = await testCaller();
		const stale = "custom:0123456789abcdef01234567";
		await collections.settings.insertOne({
			userId: who.user._id,
			activeModel: stale,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const findOne = collections.customModels.findOne.bind(collections.customModels);
		vi.spyOn(collections.customModels, "findOne").mockImplementationOnce(async (...args) => {
			await collections.settings.updateOne(
				{ userId: who.user._id },
				{ $set: { activeModel: TEXT } }
			);
			return findOne(...(args as Parameters<typeof findOne>));
		});
		await read(who);
		expect((await rowOf(who))?.activeModel).toBe(TEXT);
	});

	it("answers despite malformed stored values, and can write over them", async () => {
		const who = await testCaller();
		await collections.settings.insertOne({
			userId: who.user._id,
			activeModel: null,
			multimodalOverrides: { a: null, b: "yes", c: true },
			toolsOverrides: null,
			reasoningOverrides: { [BASE]: "yes" },
			artifactsOverrides: "nonsense",
			reasoningEffortOverrides: { a: null, b: "high" },
			pushEvents: null,
			globalSystemPrompt: 7,
			billingOrganization: {},
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await read(who)).toMatchObject({
			defaultModelId: BASE,
			imageOverrides: { c: true },
			toolOverrides: {},
			reasoningEfforts: { b: "high" },
			instructions: null,
			billingAccountId: null,
			notifications: { permission: true },
		});
		expect((await who.app(models.GET, "/api/v3/models")).status).toBe(200);
		const res = await patch(who.app, {
			notifications: { chatTurn: true },
			imageOverrides: { d: false },
			toolOverrides: { d: true },
		});
		expect(res.status).toBe(200);
		expect(await rowOf(who)).toMatchObject({
			pushEvents: { chatTurn: true },
			multimodalOverrides: { c: true, d: false },
			toolsOverrides: { d: true },
		});
	});

	it("keeps the row under what the web's save of it accepts", async () => {
		const who = await testCaller();
		const many = (prefix: string) =>
			Object.fromEntries(
				Array.from({ length: 400 }, (_, i) => [`${prefix}/${"m".repeat(190)}-${i}`, true])
			);
		expect((await patch(who.app, { toolOverrides: many("a") })).status).toBe(200);
		const res = await patch(who.app, { imageOverrides: many("b"), memoryEnabled: true });
		expect([res.status, (await res.json()).code]).toEqual([413, "settings_too_large"]);
		expect(await rowOf(who)).not.toHaveProperty("multimodalOverrides");
		// A row already too large may still shrink.
		await collections.settings.updateOne(
			{ userId: who.user._id },
			{ $set: { multimodalOverrides: many("b") } }
		);
		const [first] = Object.keys(many("a"));
		expect((await patch(who.app, { toolOverrides: { [first]: null } })).status).toBe(200);
		const huge = await patch(who.app, { instructions: "x".repeat(300_000) });
		expect([huge.status, (await huge.json()).code]).toEqual([413, "body_too_large"]);
	});
});

describe("the row cap and the web's save", () => {
	// With the length a browser declares: the web's route judges that first, in bytes.
	const webSave = (who: Caller, body: object) =>
		who.web(webSettings.POST, "/settings", {
			method: "POST",
			body,
			headers: { "content-length": String(Buffer.byteLength(JSON.stringify(body))) },
		});

	it("keeps a row the API accepted saveable by the web, in any script", async () => {
		const who = await testCaller();
		const instructions = "字".repeat(20_000);
		expect((await patch(who.app, { instructions })).status).toBe(200);
		// What the web posts: its whole copy, the administrator's instructions included.
		const row = { ...((await rowOf(who)) as unknown as Record<string, unknown>) };
		for (const own of ["_id", "userId", "createdAt", "updatedAt"]) delete row[own];
		const res = await webSave(who, { ...row, adminInstructions: "管".repeat(4_000) });
		expect(res.status).toBe(200);
		expect((await rowOf(who))?.globalSystemPrompt).toBe(instructions);
	});

	it("counts bytes, not characters", async () => {
		const who = await testCaller();
		expect((await patch(who.app, { instructions: "字".repeat(20_000) })).status).toBe(200);
		// Under the cap in characters, over it in bytes.
		const toolOverrides = Object.fromEntries(
			Array.from({ length: 130 }, (_, i) => [`${"型".repeat(190)}-${i}`, true])
		);
		const res = await patch(who.app, { toolOverrides });
		expect([res.status, (await res.json()).code]).toEqual([413, "settings_too_large"]);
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

	it("gives up on a gateway that never answers", async () => {
		const who = await testCaller();
		gateway.groups = (init) =>
			new Promise((_, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
			);
		const real = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(20));
		const res = await who.app(billing.GET, "/api/v3/billing-accounts");
		expect([res.status, (await res.json()).code]).toEqual([502, "upstream_error"]);
		expect((await patch(who.app, { billingAccountId: "lab" })).status).toBe(502);
		expect(timeout).toHaveBeenCalledWith(5_000);
	});

	it("is empty without a gateway token, and never says the sign-in is bad", async () => {
		const who = await testCaller();
		const res = await who.web(billing.GET, "/api/v3/billing-accounts");
		expect(res.status).toBe(200);
		expect((await res.json()).items).toEqual([]);
		for (const status of [401, 500]) {
			gateway.groups = () => new Response(null, { status });
			const failed = await who.app(billing.GET, "/api/v3/billing-accounts");
			expect([failed.status, (await failed.json()).code]).toEqual([502, "upstream_error"]);
			expect(failed.headers.has("www-authenticate")).toBe(false);
		}
	});

	it("does not clear an account chosen while a read was clearing a stale one", async () => {
		const who = await testCaller();
		await collections.settings.insertOne({
			userId: who.user._id,
			billingOrganization: "gone",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const findOne = collections.settings.findOne.bind(collections.settings);
		let switched = false;
		vi.spyOn(collections.settings, "findOne").mockImplementation(async (...args) => {
			const row = await findOne(...(args as Parameters<typeof findOne>));
			if (!switched && row?.billingOrganization === "gone") {
				switched = true;
				await collections.settings.updateOne(
					{ userId: who.user._id },
					{ $set: { billingOrganization: "lab" } }
				);
			}
			return row;
		});
		await who.app(billing.GET, "/api/v3/billing-accounts");
		expect((await rowOf(who))?.billingOrganization).toBe("lab");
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
