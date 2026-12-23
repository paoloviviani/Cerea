/** What the web interface reads and changes on an instance without sign-in, through `/api/v3`. */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: false,
}));
vi.mock("#lib/server/visibleModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/visibleModels.ts")>()),
	visibleModels: async () => [{ id: "m" }],
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { config } = await import("#lib/server/config.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const R = "../../../../../routes/api/v3";
const customs = await import(`${R}/custom-models/+server.ts`);
const connectors = await import(`${R}/connectors/+server.ts`);
const { apiRouteEntry } = await import("../route.ts");

afterEach(async () => {
	await Promise.all([collections.customModels.deleteMany({})]);
});

/** A visitor's cookie: the hook takes its value for the session. */
const cookie = `${config.COOKIE_NAME}=${crypto.randomUUID()}`;
async function visit(
	handler: Parameters<typeof testRequest>[0],
	params: Record<string, string> = {},
	body?: unknown
) {
	const entry = apiRouteEntry(handler);
	if (!entry) throw new Error("not an apiRoute handler");
	const res = await testRequest(handler, {
		path: entry.path.replace(/\{(\w+)\}/g, (_, name) => params[name]),
		method: entry.method,
		routeId: entry.path.replace(/\{(\w+)\}/g, "[$1]") as never,
		params,
		headers: {
			cookie,
			origin: TEST_ORIGIN,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

describe("custom models without sign-in", () => {
	it("are made and listed for the visitor's session", async () => {
		const made = await visit(
			customs.POST,
			{},
			{
				name: "Menu helper",
				baseModelId: "m",
				systemPrompt: "Plan menus.",
			}
		);
		expect(made.status).toBe(201);
		const listed = await visit(customs.GET);
		expect(listed.status).toBe(200);
		expect(listed.body.items.map((c: { name: string }) => c.name)).toEqual(["Menu helper"]);
	});
});

describe("connector switches without sign-in", () => {
	it("are refused: a switch belongs to a user", async () => {
		const res = await visit(connectors.PATCH, {}, { id: "base:Search", enabled: false });
		expect([res.status, res.body.detail]).toEqual([403, "Sign in to choose connectors."]);
	});
});
