/** `/api/v3/connectors` and `/api/v3/projects`, through the real request hook. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listConnectorsEndpoint } from "#lib/api/v3/connectors.ts";
import { listProjectsEndpoint } from "#lib/api/v3/projects.ts";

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
vi.mock("#lib/server/mcp/registry.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/registry.ts")>()),
	getMcpServers: () => [
		{
			name: "Search",
			url: "https://search.internal.test/mcp?apiKey=sk-env",
			headers: { Authorization: "Bearer sk-env-header" },
		},
	],
}));

/** A server on one of a user's computers, by that user's id. */
const computers = vi.hoisted(() => new Map<string, string>());
vi.mock("#lib/server/mcp/local.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/local.ts")>()),
	localConnectorViews: async (userId: unknown) => {
		const key = computers.get(String(userId));
		return key
			? [
					{
						key,
						name: "Folders",
						scope: "user",
						local: { state: "ready" },
						enabled: false,
						connected: true,
						tools: [],
					},
				]
			: [];
	},
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const connectors = await import("../../../../../routes/api/v3/connectors/+server.ts");
const projects = await import("../../../../../routes/api/v3/projects/+server.ts");

afterEach(async () => {
	await cleanupTestData();
	await Promise.all([
		collections.mcpConnectors.deleteMany({}),
		collections.connectorSwitches.deleteMany({}),
		collections.connectorModes.deleteMany({}),
		collections.projects.deleteMany({}),
	]);
});

type Caller = Awaited<ReturnType<typeof testCaller>>;

async function connector(owner: Caller, fields: object = {}) {
	const { insertedId } = await collections.mcpConnectors.insertOne({
		userId: owner.user._id,
		scope: "user",
		name: "Notes",
		url: "https://notes.secret.test/mcp?key=sk-url",
		auth: "token",
		tokenSealed: "sealed-secret",
		tokenHeader: "X-Secret-Header",
		tools: [{ name: "add_note", description: "Adds a note." }],
		createdAt: new Date(),
		updatedAt: new Date(),
		...fields,
	} as never);
	return `connector:${insertedId}`;
}

const list = async (who: Caller["app"], query = "") =>
	listConnectorsEndpoint.response.parse(
		await (await who(connectors.GET, `/api/v3/connectors${query}`)).json()
	);
const toggle = (who: Caller["app"], id: string, enabled: boolean) =>
	who(connectors.PATCH, "/api/v3/connectors", { method: "PATCH", body: { id, enabled } });

describe("/api/v3/connectors", () => {
	it("lists what the user can use, with no address, header or secret", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const mine = await connector(who);
		const needsSignIn = await connector(who, { name: "Wiki", auth: "oauth" });
		await connector(other, { name: "Theirs" });

		const res = await who.app(connectors.GET, "/api/v3/connectors");
		expect(res.status).toBe(200);
		const text = await res.text();
		for (const secret of ["sk-env", "sk-url", "sealed-secret", "X-Secret", "secret.test", "http"]) {
			expect(text).not.toContain(secret);
		}
		const { items } = listConnectorsEndpoint.response.parse(JSON.parse(text));
		expect(items.map((c) => [c.id, c.kind, c.enabled, c.status])).toEqual([
			[mine, "personal", true, "ready"],
			["base:Search", "deployment", true, "ready"],
			[needsSignIn, "personal", true, "needs_sign_in"],
		]);
		expect(items[0].tools).toEqual([{ name: "add_note", description: "Adds a note." }]);

		const first = await list(who.app, "?limit=2");
		const second = await list(who.app, `?limit=2&cursor=${first.nextCursor}`);
		expect(second.items.map((c) => c.id)).toEqual([needsSignIn]);
	});

	it("switches one for this user only, and not one that is locked or another's", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const mine = await connector(who);
		const res = await toggle(who.app, "base:Search", false);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ id: "base:Search", enabled: false });
		expect((await list(other.app)).items[0]).toMatchObject({ enabled: true });
		expect((await toggle(who.web, "base:Search", true)).status).toBe(200);

		expect((await toggle(other.app, mine, false)).status).toBe(404);
		expect((await toggle(who.app, "base:Nothing", false)).status).toBe(404);

		await collections.connectorModes.insertOne({
			key: "base:Search",
			mode: "locked",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect((await toggle(who.app, "base:Search", false)).status).toBe(409);
		expect((await list(who.app)).items.find((c) => c.id === "base:Search")?.locked).toBe(true);
	});

	it("does not ask the web's session for a recent sign-in, as the web never did", async () => {
		const who = await testCaller();
		const key = "local:machine:folders";
		computers.set(String(who.user._id), key);
		const res = await who.web(connectors.PATCH, "/api/v3/connectors", {
			method: "PATCH",
			body: { id: key, enabled: true },
			locals: { authTime: new Date(Date.now() - 8 * 24 * 3_600_000) },
		});
		expect(res.status).toBe(200);
		expect(await collections.connectorSwitches.countDocuments()).toBe(1);
	});

	it("needs a recent sign-in from an app to turn a computer's connector on, not off", async () => {
		const who = await testCaller();
		const key = "local:machine:folders";
		computers.set(String(who.user._id), key);
		const set = (enabled: boolean, authTime: Date) =>
			who.app(connectors.PATCH, "/api/v3/connectors", {
				method: "PATCH",
				body: { id: key, enabled },
				locals: { authTime },
			});
		const stale = new Date(Date.now() - 8 * 24 * 3_600_000);

		const refused = await set(true, stale);
		expect([refused.status, (await refused.json()).code]).toEqual([401, "reauth_required"]);
		expect(refused.headers.get("www-authenticate")).toContain("max_age");
		expect(await collections.connectorSwitches.countDocuments()).toBe(0);
		expect((await set(false, stale)).status).toBe(200);
		expect((await set(true, new Date())).status).toBe(200);
	});

	it("stores nothing for an id written in another case", async () => {
		const who = await testCaller();
		const mine = await connector(who);
		const upper = `connector:${mine.slice("connector:".length).toUpperCase()}`;
		expect((await toggle(who.app, upper, false)).status).toBe(404);
		expect(await collections.connectorSwitches.countDocuments()).toBe(0);
	});

	it("refuses a signed-out request", async () => {
		const who = await testCaller();
		expect((await who.signedOut(connectors.GET, "/api/v3/connectors")).status).toBe(401);
		expect((await toggle(who.signedOut, "base:Search", false)).status).toBe(401);
		expect(await collections.connectorSwitches.countDocuments()).toBe(0);
	});
});

describe("GET /api/v3/projects", () => {
	const project = async (owner: Caller, name: string, at: number, shares: object[] = []) =>
		(
			await collections.projects.insertOne({
				userId: owner.user._id,
				name,
				instructions: "Private instructions.",
				knowledgeBaseIds: [],
				indexPastChats: false,
				retrievalLimit: 6,
				shares,
				createdAt: new Date(at),
				updatedAt: new Date(at),
			} as never)
		).insertedId.toString();

	it("lists own and given projects in pages, with the user's role", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const email = "member@example.org";
		await collections.users.updateOne({ _id: who.user._id }, { $set: { email } });
		const old = await project(who, "Old", 1000);
		const given = await project(other, "Given", 2000, [{ kind: "user", email }]);
		await project(other, "Not mine", 3000);

		const page = async (query: string) => {
			const res = await who.app(projects.GET, `/api/v3/projects${query}`);
			const text = await res.text();
			expect(text).not.toContain("Private instructions");
			return listProjectsEndpoint.response.parse(JSON.parse(text));
		};
		const first = await page("?limit=1");
		expect(first.items).toMatchObject([{ id: given, name: "Given", shared: true, role: "member" }]);
		const second = await page(`?limit=1&cursor=${first.nextCursor}`);
		expect(second.items).toMatchObject([{ id: old, name: "Old", shared: false, role: "owner" }]);
		expect(second.nextCursor).toBeNull();
	});

	it("pages past 200, projects changed at the same moment included", async () => {
		const who = await testCaller();
		const made: string[] = [];
		for (let i = 0; i < 205; i++) {
			made.push(await project(who, `P${i}`, 1000 + Math.floor(i / 3)));
		}
		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const res = await who.app(
				projects.GET,
				`/api/v3/projects?limit=100${cursor ? `&cursor=${cursor}` : ""}`
			);
			const body = listProjectsEndpoint.response.parse(await res.json());
			seen.push(...body.items.map((p) => p.id));
			cursor = body.nextCursor;
		} while (cursor);
		expect(seen).toEqual([...made].reverse());
	});

	it("refuses a signed-out request", async () => {
		const who = await testCaller();
		expect((await who.signedOut(projects.GET, "/api/v3/projects")).status).toBe(401);
	});
});
