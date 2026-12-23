/** Models and custom models of `/api/v3`, through the real request hook with an app's token. */
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCustomModelEndpoint, listCustomModelsEndpoint } from "#lib/api/v3/customModels.ts";
import { listModelsEndpoint } from "#lib/api/v3/models.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	// The gateway token names its user, so the gateway below can tell them apart.
	accessTokenFor: async (userId: unknown) => ({
		value: `gw-${String(userId)}`,
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

/** What each gateway token's `/models` lists. */
const gateway = vi.hoisted(() => ({
	lists: new Map<string, object[]>(),
	/** Billing accounts the gateway answers 403 for. */
	refused: new Set<string>(),
}));
vi.mock("#lib/server/gatewayFetch.ts", async (original) => {
	const real = await original<typeof import("#lib/server/gatewayFetch.ts")>();
	return {
		...real,
		// The catalogue is read without a user's token, and keeps the fixture's answer.
		gatewayFetch: async (...args: Parameters<typeof real.gatewayFetch>) => {
			if (String(args[0]).endsWith("/billing/groups")) return Response.json({ data: [] });
			const headers = args[1]?.headers as Record<string, string> | undefined;
			const list = gateway.lists.get(headers?.["Authorization"]?.replace("Bearer ", "") ?? "");
			if (list && gateway.refused.has(headers?.["x-bill-to"] ?? "")) {
				return new Response(null, { status: 403 });
			}
			return list ? Response.json({ data: list }) : real.gatewayFetch(...args);
		},
	};
});

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const list = await import("../../../../../routes/api/v3/models/+server.ts");
const webList = await import("../../../../../routes/api/v2/models/+server.ts");
const customs = await import("../../../../../routes/api/v3/custom-models/+server.ts");
const custom = await import("../../../../../routes/api/v3/custom-models/[id]/+server.ts");

const BASE = "test-org/test-model";
const OTHER = "test-org/text-only";
const valid = { name: "Menu helper", baseModelId: BASE, systemPrompt: "Plan menus." };

afterEach(async () => {
	await cleanupTestData();
	await collections.settings.deleteMany({});
	await collections.customModels.deleteMany({});
	gateway.lists.clear();
	gateway.refused.clear();
});

async function caller(own: object[] = []) {
	const who = await testCaller();
	gateway.lists.set(`gw-${who.user._id}`, [{ id: BASE }, { id: OTHER }, ...own]);
	return who;
}
type Caller = Awaited<ReturnType<typeof caller>>;

const getModel = (who: Caller, id: string) =>
	who.app(list.GET, `/api/v3/models?id=${encodeURIComponent(id)}`);
const withId = (
	who: Caller["app"],
	method: "GET" | "PATCH" | "DELETE",
	id: string,
	body?: object
) =>
	who(custom[method], `/api/v3/custom-models/${encodeURIComponent(id)}`, {
		method,
		params: { id },
		body,
	});
const create = async (who: Caller, fields: object = valid) =>
	who.app(customs.POST, "/api/v3/custom-models", { method: "POST", body: fields });

describe("GET /api/v3/models", () => {
	it("lists what the picker shows, with the user's switches and default, and no more", async () => {
		const who = await caller();
		await collections.settings.insertOne({
			userId: who.user._id,
			activeModel: OTHER,
			toolsOverrides: { [OTHER]: true },
			reasoningOverrides: { [OTHER]: true },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await who.app(list.GET, "/api/v3/models");
		expect(res.status).toBe(200);
		const text = await res.text();
		const body = listModelsEndpoint.response.parse(JSON.parse(text));
		expect(body.items.map((m) => m.id)).toEqual([BASE, OTHER]);
		const other = body.items[1];
		expect(other.isDefault).toBe(true);
		expect(body.items[0].isDefault).toBe(false);
		expect(other.abilities).toMatchObject({ tools: true, reasoning: true });
		expect(other.abilities.reasoningEfforts).toEqual(["low", "medium", "high"]);
		expect(other.unlisted).toBe(false);
		for (const secret of ["endpoints", "apiKey", "baseURL", "providers", "preprompt"]) {
			expect(text).not.toContain(secret);
		}
	});

	it("pages with a cursor, and refuses one that is not the list's", async () => {
		const who = await caller();
		const page = async (query: string) =>
			(await who.app(list.GET, `/api/v3/models${query}`)).json();
		const first = await page("?limit=1");
		expect(first.items.map((m: { id: string }) => m.id)).toEqual([BASE]);
		const second = await page(`?limit=1&cursor=${first.nextCursor}`);
		expect(second.items.map((m: { id: string }) => m.id)).toEqual([OTHER]);
		expect(second.nextCursor).toBeNull();
		expect((await page("?cursor=nonsense")).code).toBe("invalid_cursor");
	});

	it("gives one model by a query, and keeps another user's own model hidden", async () => {
		const mine = await caller([{ id: "my/private", byok: true }]);
		const other = await caller();
		const found = async (who: Caller, id: string) => {
			const res = await getModel(who, id);
			expect(res.status).toBe(200);
			return listModelsEndpoint.response.parse(await res.json()).items.map((m) => m.id);
		};
		expect(await found(mine, "my/private")).toEqual(["my/private"]);
		expect(await found(mine, BASE)).toEqual([BASE]);
		expect(await found(other, "my/private")).toEqual([]);
		expect(await found(other, "no/such-model")).toEqual([]);
	});

	it("refuses a signed-out request", async () => {
		const who = await caller();
		expect((await who.signedOut(list.GET, "/api/v3/models")).status).toBe(401);
		expect((await who.signedOut(list.GET, `/api/v3/models?id=${BASE}`)).status).toBe(401);
	});
});

describe("/api/v3/custom-models", () => {
	it("creates, lists by name in pages, reads, changes and deletes", async () => {
		const who = await caller();
		const made = await create(who, { ...valid, name: "beta", description: "Second" });
		expect(made.status).toBe(201);
		const beta = createCustomModelEndpoint.response.parse(await made.json());
		await create(who, { ...valid, name: "Alpha" });

		const page = async (query: string) =>
			listCustomModelsEndpoint.response.parse(
				await (await who.app(customs.GET, `/api/v3/custom-models${query}`)).json()
			);
		const first = await page("?limit=1");
		expect(first.items.map((m) => m.name)).toEqual(["Alpha"]);
		const second = await page(`?limit=1&cursor=${first.nextCursor}`);
		expect(second.items.map((m) => m.name)).toEqual(["beta"]);
		expect(second.nextCursor).toBeNull();

		const changed = await withId(who.app, "PATCH", beta.id, { description: null });
		expect(await changed.json()).toMatchObject({
			name: "beta",
			description: null,
			systemPrompt: "Plan menus.",
		});
		expect((await withId(who.app, "DELETE", beta.id)).status).toBe(204);
		expect((await withId(who.app, "GET", beta.id)).status).toBe(404);
	});

	it("refuses a taken name, a base the user has not, and a body off the contract", async () => {
		const who = await caller();
		await create(who);
		expect((await (await create(who)).json()).code).toBe("conflict");
		const base = await create(who, { ...valid, name: "x", baseModelId: "my/other" });
		expect(base.status).toBe(400);
		expect((await create(who, { name: "y" })).status).toBe(400);
	});

	it("lists no model, and takes no base, under an account the gateway refuses", async () => {
		const who = await caller();
		await collections.settings.insertOne({
			userId: who.user._id,
			billingOrganization: "not-mine",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		gateway.refused.add("not-mine");
		const listed = await (await who.app(list.GET, "/api/v3/models")).json();
		expect(listed.items).toEqual([]);
		expect((await create(who)).status).toBe(400);
	});

	it("keeps the web's catalogue under an account the gateway refuses", async () => {
		const who = await caller();
		await collections.settings.insertOne({
			userId: who.user._id,
			billingOrganization: "not-mine",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		gateway.refused.add("not-mine");
		const res = await who.web(webList.GET, "/api/v2/models", {
			locals: { token: `gw-${who.user._id}` },
		});
		const listed = superjson.parse<{ id: string }[]>(await res.text());
		// The deployment's list, which holds more than the two this user is granted elsewhere.
		expect(listed.map((m) => m.id)).toEqual(expect.arrayContaining([BASE, OTHER]));
		expect(listed.length).toBeGreaterThan(2);
	});

	it("answers 404 for another user's id and leaves it as it was", async () => {
		const owner = await caller();
		const other = await caller();
		const { id } = await (await create(owner)).json();
		for (const res of [
			await withId(other.app, "GET", id),
			await withId(other.app, "PATCH", id, { name: "Taken over" }),
			await withId(other.app, "DELETE", id),
		]) {
			expect(res.status).toBe(404);
		}
		expect((await (await withId(owner.app, "GET", id)).json()).name).toBe("Menu helper");
		const listed = await (await other.app(customs.GET, "/api/v3/custom-models")).json();
		expect(listed.items).toEqual([]);
	});

	it("refuses a signed-out request", async () => {
		const who = await caller();
		const id = "custom:0123456789abcdef01234567";
		for (const res of [
			await who.signedOut(customs.GET, "/api/v3/custom-models"),
			await who.signedOut(customs.POST, "/api/v3/custom-models", { method: "POST", body: valid }),
			await withId(who.signedOut, "GET", id),
			await withId(who.signedOut, "PATCH", id, { name: "z" }),
			await withId(who.signedOut, "DELETE", id),
		]) {
			expect(res.status).toBe(401);
		}
	});
});
