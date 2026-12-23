/**
 * Adding, changing and signing in to connectors over `/api/v3`, against a real MCP server that is
 * also its own authorization server (`tests/mock-mcp.ts`). The mock is reached as
 * `https://mock.test`, since the API takes only HTTPS: the two guarded fetches are the only thing
 * that knows where that is.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpConnector } from "#lib/types/McpConnector.ts";

const mockAt = vi.hoisted(() => ({ origin: "", requests: [] as string[] }));
const local = (url: string | URL) => {
	mockAt.requests.push(String(url));
	return String(url).replace("https://mock.test", mockAt.origin);
};
vi.mock("#lib/server/urlSafety.ts", async (original) => {
	const real = await original<typeof import("#lib/server/urlSafety.ts")>();
	const reach = (url: string | URL, init?: RequestInit) => real.mcpFetch(local(url), init);
	return {
		...real,
		ssrfSafeFetch: reach,
		mcpFetch: (url: string | URL, init?: RequestInit) =>
			String(url).startsWith("https://mock.test") ? reach(url, init) : real.mcpFetch(url, init),
	};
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
vi.mock("#lib/server/mcp/registry.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/registry.ts")>()),
	getMcpServers: () => [{ name: "Search", url: "https://search.internal.test/mcp?key=sk-env" }],
}));
const computers = vi.hoisted(() => new Map<string, string>());
vi.mock("#lib/server/mcp/local.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/local.ts")>()),
	localConnectorViews: async (userId: unknown) => {
		const keys = computers.get(String(userId))?.split(" ") ?? [];
		return keys.map((key) => ({
			key,
			name: "Folders",
			scope: "user",
			local: {
				deviceId: "machine",
				machineName: "laptop",
				server: "folders",
				transport: "stdio",
				state: "ready",
			},
			enabled: false,
			connected: true,
			tools: [],
		}));
	},
}));

const { env } = await import("$env/dynamic/private");
env.MCP_ALLOW_INSECURE_URLS = "true";
process.env.CHAT_SECRET_KEY ||= "connectors-api-spec";
const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { logger } = await import("#lib/server/logger.ts");
const { open, seal } = await import("#lib/server/mcp/secretBox.ts");
const { writeOwnerKey } = await import("#lib/server/identity/personKey.ts");
const { ringConnectors } = await import("#lib/server/bus/channels.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { eventReader } = await import("./apiHarness.ts");
const { eventStream } = await import("../events.ts");
const { eventSchemas } = await import("#lib/api/v3/events.ts");
const api = await import("#lib/api/v3/connectors.ts");
const { startMockMcp } = await import("../../../../../../tests/mock-mcp.ts");
const R = "../../../../../routes";
const connectors = await import(`${R}/api/v3/connectors/+server.ts`);
const detail = await import(`${R}/api/v3/connectors/detail/+server.ts`);
const check = await import(`${R}/api/v3/connectors/check/+server.ts`);
const signIn = await import(`${R}/api/v3/connectors/sign-in/+server.ts`);
const signOut = await import(`${R}/api/v3/connectors/sign-out/+server.ts`);
const key = await import(`${R}/api/v3/connectors/key/+server.ts`);
const callback = await import(`${R}/mcp/callback/+server.ts`);
const switches = await import(`${R}/api/v2/mcp/switches/+server.ts`);
const oldOne = await import(`${R}/api/v2/mcp/connectors/[id]/+server.ts`);
const { editConnector, reprobeConnector } = await import("#lib/server/mcp/manage.ts");
const { bearerFor, beginAuthorization } = await import("#lib/server/mcp/oauth.ts");
const { storeUserKey, checkUserKey } = await import("#lib/server/mcp/userKeys.ts");
const { checkConnectorTools } = await import("#lib/server/mcp/check.ts");
const { view } = await import("#lib/server/mcp/connectors.ts");
const { resolveConnectors } = await import("#lib/server/mcp/turnConnectors.ts");
const signedInPageLoad = await import(`${R}/mcp/signed-in/+page.server.ts`);

type Caller = Awaited<ReturnType<typeof testCaller>>;

let mock: Awaited<ReturnType<typeof startMockMcp>>;
let keyed: Awaited<ReturnType<typeof startMockMcp>>;
const logs: unknown[] = [];

beforeAll(async () => {
	mock = await startMockMcp(0, { oauth: { origin: "https://mock.test" } });
	mockAt.origin = mock.origin;
	keyed = await startMockMcp(0, { token: "sk-right-key" });
	for (const level of ["debug", "info", "warn", "error"] as const) {
		vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void logs.push(args));
	}
});

afterEach(async () => {
	logs.length = 0;
	mockAt.requests.length = 0;
	computers.clear();
	await cleanupTestData();
	await Promise.all(
		[
			collections.mcpConnectors,
			collections.mcpTokens,
			collections.mcpOauthPending,
			collections.connectorSwitches,
			collections.connectorModes,
		].map((c) => c.deleteMany({}))
	);
});

afterAll(async () => {
	await mock.close();
	await keyed.close();
});

const post = (who: Caller["app"], route: { POST: never } | object, path: string, body: object) =>
	who((route as { POST: Parameters<Caller["app"]>[0] }).POST, `/api/v3/connectors${path}`, {
		method: "POST",
		body,
	});
const add = (who: Caller["app"], body: object) => post(who, connectors, "", body);
const patch = (who: Caller["app"], body: object) =>
	who(connectors.PATCH, "/api/v3/connectors", { method: "PATCH", body });
const remove = (who: Caller["app"], id: string) =>
	who(connectors.DELETE, `/api/v3/connectors?id=${encodeURIComponent(id)}`, { method: "DELETE" });
const read = (who: Caller["app"], id: string) =>
	who(detail.GET, `/api/v3/connectors/detail?id=${encodeURIComponent(id)}`);
const putKey = (who: Caller["app"], body: object) =>
	who(key.PUT, "/api/v3/connectors/key", { method: "PUT", body });

async function seed(owner: Caller, fields: object = {}) {
	const _id = new ObjectId();
	await collections.mcpConnectors.insertOne({
		_id,
		userId: owner.user._id,
		scope: "user",
		name: "Notes",
		url: "https://mock.test/mcp",
		auth: "none",
		createdAt: new Date(),
		updatedAt: new Date(),
		...fields,
	} as never);
	return `connector:${_id}`;
}
const row = (id: string) =>
	collections.mcpConnectors.findOne({ _id: new ObjectId(id.slice("connector:".length)) });

/** Every call that names one connector. */
const everyCall = (who: Caller["app"], id: string) => ({
	detail: () => read(who, id),
	patch: () => patch(who, { id, name: "Renamed" }),
	delete: () => remove(who, id),
	check: () => post(who, check, "/check", { id }),
	signIn: () => post(who, signIn, "/sign-in", { id }),
	signOut: () => post(who, signOut, "/sign-out", { id }),
	key: () => putKey(who, { id, key: "sk-mine" }),
});
const statuses = async (calls: Record<string, () => Promise<Response>>) =>
	Object.fromEntries(
		await Promise.all(Object.entries(calls).map(async ([name, f]) => [name, (await f()).status]))
	);
const all = (status: number) =>
	Object.fromEntries(Object.keys(everyCall(null as never, "")).map((name) => [name, status]));

describe("who may call what", () => {
	it("is 404 for another user's connector, 401 signed out, and nothing changes", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const id = await seed(who);
		expect(await statuses(everyCall(other.app, id))).toEqual(all(404));
		expect(await statuses(everyCall(other.web, id))).toEqual(all(404));
		expect(await statuses(everyCall(who.signedOut, id))).toEqual(all(401));
		expect((await add(who.signedOut, { name: "A", url: "https://mock.test/mcp" })).status).toBe(
			401
		);
		expect((await row(id))?.name).toBe("Notes");
		expect(mockAt.requests).toEqual([]);
	});

	it("treats a deployment connector as read-only, also for an administrator's app", async () => {
		const admin = await testCaller();
		await collections.users.updateOne({ _id: admin.user._id }, { $set: { isAdmin: true } });
		const id = await seed(admin, {
			scope: "deployment",
			auth: "token",
			tokenSealed: seal("sk-deployment"),
			url: "https://mock.test/mcp?key=sk-in-url",
			lastError: "upstream said sk-echo",
		});
		for (const name of ["patch", "delete", "check"] as const) {
			const res = await everyCall(admin.app, id)[name]();
			expect([name, res.status]).toEqual([name, 403]);
		}
		expect((await patch(admin.app, { id: "base:Search", name: "X" })).status).toBe(403);
		expect((await remove(admin.app, "base:Search")).status).toBe(403);
		const seen = await (await read(admin.app, id)).text();
		expect(seen).not.toMatch(/sk-deployment|sk-in-url|sk-echo/);
		expect(api.getConnectorEndpoint.response.parse(JSON.parse(seen))).toMatchObject({
			manageable: false,
			lastError: "Could not list its tools",
			auth: { type: "key" },
			credentialStored: true,
		});
		const base = await (await read(admin.app, "base:Search")).text();
		expect(base).not.toContain("sk-env");
		expect(JSON.parse(base)).toMatchObject({ auth: { type: "managed" }, manageable: false });
		// No way to add one for the deployment: the field does not exist.
		const added = await add(admin.app, {
			name: "Mine",
			url: "https://mock.test/mcp",
			auth: { type: "none" },
			scope: "deployment",
		});
		expect(added.status).toBe(201);
		expect((await added.json()).kind).toBe("personal");
		expect((await row(id))?.name).toBe("Notes");

		// One the administrator switched off is offered to nobody.
		await collections.connectorModes.insertOne({
			key: id,
			mode: "off",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect((await read(admin.app, id)).status).toBe(404);
		expect((await post(admin.app, signIn, "/sign-in", { id })).status).toBe(404);
	});

	it("answers `conflict` for what a computer's connector has no call for", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const id = "local:machine:folders";
		computers.set(String(who.user._id), id);
		// Its detail is served (computersApi.spec.ts); this stand-in computer lists nothing.
		expect(await statuses(everyCall(who.app, id))).toEqual({ ...all(409), detail: 404 });
		expect(await statuses(everyCall(other.app, id))).toEqual(all(404));
		expect((await patch(who.app, { id, enabled: true })).status).toBe(200);
		expect((await patch(who.app, { id, enabled: true, name: "X" })).status).toBe(409);
	});
});

describe("adding and changing", () => {
	it("adds with a key, lists the tools and never answers the key", async () => {
		const who = await testCaller();
		const url = "https://mock.test/mcp";
		mockAt.origin = keyed.origin;
		const res = await add(who.app, {
			name: "Keyed",
			url,
			description: "Sums.",
			auth: { type: "key", key: "sk-right-key" },
		});
		mockAt.origin = mock.origin;
		expect(res.status).toBe(201);
		const text = await res.text();
		expect(text).not.toContain("sk-right-key");
		const added = api.createConnectorEndpoint.response.parse(JSON.parse(text));
		expect(added).toMatchObject({
			auth: { type: "key", header: null },
			credentialStored: true,
			manageable: true,
			description: "Sums.",
			lastError: null,
		});
		expect(added.tools.map((t) => t.name).sort()).toEqual(["add", "echo"]);
		expect(await row(added.id)).toMatchObject({ tokenPrefix: "Bearer " });
		expect(JSON.stringify(logs)).not.toContain("sk-right-key");

		// A header of its own carries the key bare.
		const changed = await patch(who.app, {
			id: added.id,
			auth: { type: "key", header: "X-API-Key" },
		});
		expect(changed.status).toBe(200);
		expect(await row(added.id)).toMatchObject({ tokenHeader: "X-API-Key", tokenPrefix: "" });
		expect((await patch(who.app, { id: added.id, auth: { type: "none" } })).status).toBe(200);
		expect((await row(added.id))?.tokenSealed).toBeUndefined();
	});

	it("keeps a typed secret out of answers and logs when another field is wrong", async () => {
		const who = await testCaller();
		const secret = "sk-typed-secret";
		for (const body of [
			{ name: "A", url: "not a url", auth: { type: "key", key: secret } },
			{ name: "A", url: "http://mock.test/mcp", auth: { type: "key", key: secret } },
			{ name: "A", url: "https://mock.test/mcp", auth: { type: "key", key: `${secret}\n` + "é" } },
			{ name: "", url: "https://mock.test/mcp", auth: { type: "key", key: secret } },
			{
				name: "A",
				url: "https://mock.test/mcp",
				scopes: ["x"],
				auth: { type: "key", key: secret },
			},
		]) {
			const res = await add(who.app, body);
			expect(res.status).toBe(400);
			expect(await res.text()).not.toContain(secret);
		}
		expect(JSON.stringify(logs)).not.toContain(secret);
		expect(mockAt.requests).toEqual([]);
		expect(await collections.mcpConnectors.countDocuments()).toBe(0);
	});

	it("names the field of a refusal, before any outbound request", async () => {
		const who = await testCaller();
		await seed(who);
		const clash = await add(who.app, { name: "notes", url: "https://mock.test/mcp" });
		expect(await clash.json()).toMatchObject({ status: 409, code: "conflict" });
		const http = await add(who.app, { name: "B", url: "http://mock.test/mcp" });
		expect(await http.json()).toMatchObject({ status: 400, fields: ["body.url"] });
		const scopes = await add(who.app, {
			name: "B",
			url: "https://mock.test/mcp",
			auth: { type: "none" },
			scopes: ["read"],
		});
		expect(await scopes.json()).toMatchObject({ status: 400, fields: ["body.scopes"] });
		expect(mockAt.requests).toEqual([]);
	});

	it("changes only what is sent, and a new address drops sign-ins and tools", async () => {
		const who = await testCaller();
		const id = await seed(who, {
			description: "Keep me",
			scopes: ["a"],
			tools: [{ name: "old" }],
		});
		const connectorId = new ObjectId(id.slice("connector:".length));
		const token = () =>
			collections.mcpTokens.insertOne({
				_id: new ObjectId(),
				connectorId,
				userId: who.user._id,
				accessTokenSealed: seal("t"),
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
		await token();
		expect((await patch(who.app, { id, name: "Renamed", appsAllowed: false })).status).toBe(200);
		expect(await row(id)).toMatchObject({
			name: "Renamed",
			description: "Keep me",
			scopes: ["a"],
			appsAllowed: false,
		});
		expect(await collections.mcpTokens.countDocuments({ connectorId })).toBe(1);

		expect((await patch(who.app, { id, scopes: ["b"] })).status).toBe(200);
		expect(await collections.mcpTokens.countDocuments({ connectorId })).toBe(0);

		await token();
		const moved = await patch(who.app, { id, url: "https://mock.test/mcp2", description: "" });
		expect(moved.status).toBe(200);
		expect(await collections.mcpTokens.countDocuments({ connectorId })).toBe(0);
		expect((await row(id))?.description).toBeUndefined();
		expect((await row(id))?.tools ?? []).not.toContainEqual({ name: "old" });
	});

	it("switches and changes together, or neither", async () => {
		const who = await testCaller();
		const id = await seed(who);
		await seed(who, { name: "Taken" });
		expect((await patch(who.app, { id, enabled: false, name: "Taken" })).status).toBe(409);
		expect(await collections.connectorSwitches.countDocuments()).toBe(0);
		await collections.connectorSwitches.insertOne({
			userId: who.user._id,
			off: Array.from({ length: 500 }, (_, i) => `connector:${i}`),
			on: [],
		} as never);
		expect((await patch(who.app, { id, enabled: false, name: "New" })).status).toBeGreaterThan(399);
		expect((await row(id))?.name).toBe("Notes");
	});

	it("removes a personal connector and its sign-ins", async () => {
		const who = await testCaller();
		const id = await seed(who);
		await collections.mcpTokens.insertOne({
			connectorId: new ObjectId(id.slice("connector:".length)),
			userId: who.user._id,
			accessTokenSealed: seal("t"),
		} as never);
		expect((await remove(who.app, id)).status).toBe(204);
		expect(await row(id)).toBeNull();
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	it("checks by listing the tools again, and probes one without a key", async () => {
		const who = await testCaller();
		mockAt.origin = keyed.origin;
		const id = await seed(who, { auth: "token", tokenSealed: seal("sk-wrong-key") });
		const failed = await (await post(who.app, check, "/check", { id })).text();
		expect(failed).not.toContain("sk-wrong-key");
		expect(JSON.parse(failed).lastError).toBeTruthy();
		await collections.mcpConnectors.updateOne({}, { $set: { tokenSealed: seal("sk-right-key") } });
		const ok = await (await post(who.app, check, "/check", { id })).json();
		expect(ok.lastError).toBeNull();
		expect(ok.tools).toHaveLength(2);

		mockAt.origin = mock.origin;
		const open = await seed(who, { name: "Wants sign-in" });
		const probed = await (await post(who.app, check, "/check", { id: open })).json();
		expect(probed).toMatchObject({ auth: { type: "oauth" }, status: "needs_sign_in" });
	});
});

describe("an own key", () => {
	it("stores and tries the user's key for a connector where each brings one", async () => {
		const admin = await testCaller();
		const who = await testCaller();
		mockAt.origin = keyed.origin;
		const id = await seed(admin, { scope: "deployment", auth: "user-key" });
		const refused = await (await putKey(who.app, { id, key: "sk-bad-key" })).text();
		expect(refused).not.toContain("sk-bad-key");
		expect(JSON.parse(refused)).toMatchObject({ keyRefused: true, credentialStored: true });
		const ok = await (await putKey(who.app, { id, key: "sk-right-key" })).json();
		expect(ok).toMatchObject({ keyRefused: false, credentialStored: true, status: "ready" });
		expect((await (await putKey(who.app, { id })).json()).status).toBe("ready");
		expect((await read(admin.app, id).then((r) => r.json())).credentialStored).toBe(false);
		expect((await post(who.app, signOut, "/sign-out", { id })).status).toBe(200);
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
		expect((await putKey(who.app, { id })).status).toBe(409);
		mockAt.origin = mock.origin;
		expect((await putKey(who.app, { id: await seed(who), key: "k" })).status).toBe(409);
		expect(JSON.stringify(logs)).not.toMatch(/sk-bad-key|sk-right-key/);
	});
});

describe("signing in", () => {
	it("goes round: add, sign in, the browser comes back to the small page, ready", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const res = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
		const { id, status, auth, canSignIn } = await res.json();
		expect([status, auth.type, canSignIn]).toEqual(["needs_sign_in", "oauth", true]);

		const started = await post(who.app, signIn, "/sign-in", { id });
		expect(started.status).toBe(200);
		const { authorizeUrl } = await started.json();
		expect(authorizeUrl).toMatch(/^https:\/\/mock\.test\/authorize\?/);
		const consent = await fetch(authorizeUrl.replace("https://mock.test", mock.origin), {
			redirect: "manual",
		});
		const back = new URL(consent.headers.get("location") as string);
		const path = `${back.pathname}${back.search}`;

		// Another user's browser cannot finish it, and is told so on the same page.
		const wrong = await other.web(callback.GET, path);
		expect(wrong.headers.get("location")).toContain(
			"/mcp/signed-in?mcp=failed&mcpDetail=wrong-user"
		);

		// The state was spent by that: start again.
		const again = await (await post(who.app, signIn, "/sign-in", { id })).json();
		const second = await fetch(again.authorizeUrl.replace("https://mock.test", mock.origin), {
			redirect: "manual",
		});
		const good = new URL(second.headers.get("location") as string);
		const done = await who.web(callback.GET, `${good.pathname}${good.search}`);
		expect(done.headers.get("location")).toContain("/mcp/signed-in?mcp=connected");
		const after = await (await read(who.app, id)).json();
		expect(after).toMatchObject({ status: "ready", credentialStored: true, lastError: null });
		expect((await (await read(who.app, id)).text()).includes("mock-access-")).toBe(false);
		expect(JSON.stringify(logs)).not.toContain("mock-access-");

		const out = await (await post(who.app, signOut, "/sign-out", { id })).json();
		expect(out).toMatchObject({ status: "needs_sign_in", credentialStored: false });
	});

	it("refuses one with no sign-in, or no way to register", async () => {
		const who = await testCaller();
		const none = await seed(who);
		expect((await post(who.app, signIn, "/sign-in", { id: none })).status).toBe(409);
		expect((await post(who.app, signIn, "/sign-in", { id: "base:Search" })).status).toBe(409);
	});
});

/** Adds an OAuth connector and goes round the sign-in once. */
async function signedIn(who: Caller) {
	const added = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
	const { id } = await added.json();
	await signInAgain(who, id);
	return id as string;
}
async function signInAgain(who: Caller, id: string) {
	const { authorizeUrl } = await (await post(who.app, signIn, "/sign-in", { id })).json();
	const consent = await fetch(authorizeUrl.replace("https://mock.test", mock.origin), {
		redirect: "manual",
	});
	const back = new URL(consent.headers.get("location") as string);
	const done = await who.web(callback.GET, `${back.pathname}${back.search}`);
	expect(done.headers.get("location")).toContain("mcp=connected");
}

describe("checking a signed-in connector", () => {
	afterEach(() => {
		mockAt.origin = mock.origin;
	});

	it("only lists its tools, so a failing server does not turn it into one without sign-in", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		const failing = createServer((_req, res) => res.writeHead(503).end());
		await new Promise<void>((done) => failing.listen(0, "127.0.0.1", done));
		mockAt.origin = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`;
		mockAt.requests.length = 0;
		const checked = await (await post(who.app, check, "/check", { id })).json();
		failing.closeAllConnections();
		failing.close();
		expect(checked).toMatchObject({ auth: { type: "oauth" }, credentialStored: true });
		expect(checked.lastError).toBeTruthy();
		// No discovery: neither the anonymous request nor the metadata documents.
		expect(mockAt.requests.filter((url) => url.includes(".well-known"))).toEqual([]);
		expect((await row(id))?.auth).toBe("oauth");
	});
});

describe("a new address on another server", () => {
	const moved = "https://elsewhere.test/mcp";
	const tokenRow = (who: Caller) => seed(who, { auth: "token", tokenSealed: seal("sk-stored") });

	it("is refused for a stored key unless the request says what to send there", async () => {
		const who = await testCaller();
		const id = await tokenRow(who);
		for (const auth of [undefined, { type: "key" }, { type: "key", header: "X-Key" }]) {
			const res = await patch(who.app, { id, url: moved, ...(auth ? { auth } : {}) });
			expect([res.status, (await res.json()).fields]).toEqual([400, ["body.auth.key"]]);
		}
		expect((await row(id))?.url).toBe("https://mock.test/mcp");
		expect(mockAt.requests).toEqual([]);
		// The same server: the key may stay.
		expect((await patch(who.app, { id, url: "https://mock.test/other" })).status).toBe(200);
		expect((await patch(who.app, { id, url: moved, auth: { type: "none" } })).status).toBe(200);
		expect((await row(id))?.tokenSealed).toBeUndefined();
		const other = await tokenRow(who);
		await collections.mcpConnectors.updateOne(
			{ _id: new ObjectId(other.slice(10)) },
			{ $set: { name: "Other" } }
		);
		const rekeyed = await patch(who.app, {
			id: other,
			url: moved,
			auth: { type: "key", key: "sk-new" },
		});
		expect(rekeyed.status).toBe(200);
	});

	it("is refused for a stored client secret unless a client, or none, comes with it", async () => {
		const who = await testCaller();
		const registration = {
			clientId: "by-hand",
			clientSecretSealed: seal("sk-client"),
			source: "static",
			registeredAt: new Date(),
		};
		const id = await seed(who, { auth: "oauth", registration });
		const res = await patch(who.app, { id, url: moved });
		expect([res.status, (await res.json()).fields]).toEqual([400, ["body.auth.clientSecret"]]);
		expect((await row(id))?.registration?.clientId).toBe("by-hand");
		expect((await patch(who.app, { id, url: moved, auth: { type: "none" } })).status).toBe(200);
		expect((await row(id))?.registration).toBeUndefined();
	});

	it("keeps the old route as it is", async () => {
		const who = await testCaller();
		const id = await tokenRow(who);
		const res = await who.web(oldOne.POST, `/api/v2/mcp/connectors/${id.slice(10)}`, {
			method: "POST",
			params: { id: id.slice(10) },
			body: { action: "update", url: "https://mock.test/x" },
		});
		expect(res.status).toBe(200);
	});
});

describe("how a key is sent", () => {
	it("stays when the same header is sent again without a prefix", async () => {
		const who = await testCaller();
		const id = await seed(who, {
			auth: "token",
			tokenSealed: seal("sk-stored"),
			tokenHeader: "X-Key",
			tokenPrefix: "Token ",
		});
		await patch(who.app, { id, auth: { type: "key", header: "x-key" } });
		expect((await row(id))?.tokenPrefix).toBe("Token ");
		const schema = api.updateConnectorEndpoint.body.shape.auth.unwrap().options[1];
		for (const name of ["header", "prefix"] as const) {
			expect(
				(schema.shape as Record<string, { description?: string }>)[name].description
			).toContain("Absent: unchanged");
		}
	});
});

describe("two edits at once", () => {
	const snapshot = async (id: string) => (await row(id)) as McpConnector;

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("works the second out again from the row as it is, also within one millisecond", async () => {
		const who = await testCaller();
		const id = await seed(who);
		const read = await snapshot(id);
		vi.useFakeTimers({ toFake: ["Date"], now: read.updatedAt });
		await editConnector(read, who.user._id, { url: "https://mock.test/moved" });
		// Read before that: it asks for the address it saw, which is a change by now.
		await editConnector(read, who.user._id, { url: "https://mock.test/mcp", name: "Both" });
		expect(await row(id)).toMatchObject({ url: "https://mock.test/mcp", name: "Both" });
	});

	it("answers a conflict after a few misses, and keeps the sign-ins", async () => {
		const who = await testCaller();
		const id = await seed(who, { scopes: ["a"] });
		await collections.mcpTokens.insertOne({
			connectorId: new ObjectId(id.slice(10)),
			userId: who.user._id,
			accessTokenSealed: seal("t"),
		} as never);
		const miss = vi
			.spyOn(collections.mcpConnectors, "updateOne")
			.mockResolvedValue({ matchedCount: 0 } as never);
		const res = await patch(who.app, { id, scopes: ["b"] });
		expect([res.status, (await res.json()).code]).toEqual([409, "conflict"]);
		expect(miss).toHaveBeenCalledTimes(3);
		const old = await who.web(oldOne.POST, `/api/v2/mcp/connectors/${id.slice(10)}`, {
			method: "POST",
			params: { id: id.slice(10) },
			body: { action: "update", scopes: "b" },
		});
		expect(old.status).toBe(409);
		expect((await old.json()).message).toContain("changed at the same time");
		expect(await collections.mcpTokens.countDocuments()).toBe(1);
	});
});

describe("the event feed", () => {
	it("says which connector changed, to its user", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const open = (caller: Caller) => {
			const stop = new AbortController();
			const stream = eventStream(
				new Request("http://localhost/api/v3/events", { signal: stop.signal }),
				caller.locals,
				{ minGapMs: 0 }
			);
			return { ...eventReader(stream), stop: () => stop.abort() };
		};
		const mine = open(who);
		const theirs = open(other);
		await mine.next();
		await theirs.next();
		const next = async (stream: ReturnType<typeof open>) => {
			const got = await stream.next();
			if (got === "closed") throw new Error("closed");
			expect(got.event).toBe("connector");
			return eventSchemas.connector.strict().parse(got.data);
		};
		const added = await (
			await add(who.app, { name: "A", url: "https://mock.test/x", auth: { type: "none" } })
		).json();
		expect(await next(mine)).toEqual({ connectorId: added.id, change: "created" });
		// A change made in the web, by the old route's switch.
		const switched = await who.web(switches.PUT, "/api/v2/mcp/switches", {
			method: "PUT",
			body: { key: added.id, enabled: false },
		});
		expect(switched.status).toBe(200);
		expect(await next(mine)).toEqual({ connectorId: added.id, change: "changed" });
		await remove(who.app, added.id);
		expect(await next(mine)).toEqual({ connectorId: added.id, change: "deleted" });
		await expect(theirs.next(300)).rejects.toThrow("no event in time");
		mine.stop();
		theirs.stop();
	});

	const feed = async (who: Caller) => {
		const stop = new AbortController();
		const stream = eventStream(
			new Request("http://localhost/api/v3/events", { signal: stop.signal }),
			who.locals,
			{ minGapMs: 0 }
		);
		const events = eventReader(stream);
		await events.next();
		return {
			stop: () => stop.abort(),
			async next() {
				const got = await events.next();
				if (got === "closed") throw new Error("closed");
				return got.data;
			},
			quiet: () => expect(events.next(1500)).rejects.toThrow("no event in time"),
		};
	};
	const policy = async (who: Caller, key: string, fields: object) => {
		await collections.connectorModes.updateOne({ key }, { $set: fields }, { upsert: true });
		ringConnectors(who.user._id);
	};

	it("drops what the administrator switched off, and follows their mode and apps setting", async () => {
		const who = await testCaller();
		const id = await seed(who, { scope: "deployment", userId: new ObjectId() });
		const mine = await feed(who);
		for (const key of [id, "base:Search"]) {
			await policy(who, key, { mode: "locked" });
			expect(await mine.next()).toEqual({ connectorId: key, change: "changed" });
			await policy(who, key, { mode: "locked", appsAllowed: false });
			expect(await mine.next()).toEqual({ connectorId: key, change: "changed" });
			await policy(who, key, { mode: "off" });
			expect(await mine.next()).toEqual({ connectorId: key, change: "deleted" });
		}
		mine.stop();
	});

	it("says a new sign-in, and not a refresh", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		const mine = await feed(who);
		const connectorId = new ObjectId(id.slice(10));
		const stored = () => collections.mcpTokens.findOne({ connectorId });
		const first = (await stored())?.signedInAt;
		expect(first).toBeInstanceOf(Date);

		// A refresh leaves the time of sign-in. (The mock issues no refresh token: give it one.)
		await collections.mcpTokens.updateOne(
			{ connectorId },
			{ $set: { expiresAt: new Date(0), refreshTokenSealed: seal("r") } }
		);
		const realFetch = mockAt.origin;
		const fresh = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: "refreshed", token_type: "Bearer" }));
		});
		await new Promise<void>((done) => fresh.listen(0, "127.0.0.1", done));
		mockAt.origin = `http://127.0.0.1:${(fresh.address() as AddressInfo).port}`;
		const connector = (await row(id)) as McpConnector;
		expect(await bearerFor({ connector, userId: who.user._id })).toBe("refreshed");
		fresh.closeAllConnections();
		fresh.close();
		mockAt.origin = realFetch;
		expect((await stored())?.signedInAt).toEqual(first);
		await mine.quiet();

		await signInAgain(who, id);
		expect(await mine.next()).toEqual({ connectorId: id, change: "changed" });
		mine.stop();
	});
});

/** A server for the length of a test, at the address the fake HTTPS host leads to. */
const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
	mockAt.origin = mock.origin;
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});
async function serve(handler: Parameters<typeof createServer>[1]) {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const oid = (id: string) => new ObjectId(id.slice("connector:".length));
const NEW_URL = "https://mock.test/new";

/** A server with no sign-in: what it answers to the anonymous `{}` can be chosen. */
async function openServer(probeStatus?: number) {
	const plain = await startMockMcp(0);
	servers.push({
		closeAllConnections: () => {},
		close: () => void plain.close(),
	} as never);
	return serve((req, res) => {
		void (async () => {
			let body = "";
			for await (const chunk of req) body += chunk;
			if (body === "{}" && probeStatus) return void res.writeHead(probeStatus).end();
			// No listening stream: it would still be open when the servers close.
			if (req.method === "GET") return void res.writeHead(405).end();
			const answer = await fetch(`${plain.origin}${req.url}`, {
				method: req.method,
				headers: req.headers as Record<string, string>,
				...(body ? { body } : {}),
			});
			res.writeHead(answer.status, {
				"content-type": answer.headers.get("content-type") ?? "text/plain",
			});
			res.end(await answer.text());
		})();
	});
}

/** A token endpoint that, before it answers, lets the connector move. */
const tokenServerThat = (meanwhile: () => Promise<unknown>) =>
	serve((_req, res) => {
		void meanwhile().then(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: "old-server-token", token_type: "Bearer" }));
		});
	});

/** What an edit of the address does to the row and its sign-ins. */
const moveTo = async (id: string, url = NEW_URL) => {
	await collections.mcpTokens.deleteMany({ connectorId: oid(id) });
	await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { url } });
};
const tokenFor = async (who: Caller, id: string, fields: object = {}) =>
	collections.mcpTokens.insertOne({
		_id: new ObjectId(),
		connectorId: oid(id),
		userId: who.user._id,
		accessTokenSealed: seal("t"),
		createdAt: new Date(),
		updatedAt: new Date(),
		...fields,
	} as never);
const usable = async (who: Caller, id: string) => {
	const connector = (await row(id)) as McpConnector;
	const listed = await resolveConnectors(who.user._id);
	const page = await signedInPageLoad.load({
		url: new URL(`http://x/mcp/signed-in?mcp=connected&mcpConnector=${id.slice(10)}`),
		locals: who.locals,
	} as never);
	return {
		bearer: await bearerFor({ connector, userId: who.user._id }),
		view: (await view(connector, who.user._id)).connected,
		turn: listed.connectors.some((c) => c.key === id),
		page: (page as { connected: boolean }).connected,
	};
};
const none = { bearer: null, view: false, turn: false, page: false };

describe("a sign-in belongs to the address it was made for", () => {
	it("is not used, and not deleted, at another address; one from before the upgrade is", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "oauth" });
		await tokenFor(who, id, { url: "https://mock.test/other" });
		expect(await usable(who, id)).toEqual(none);
		expect(await collections.mcpTokens.countDocuments()).toBe(1);
		await collections.mcpTokens.updateOne({}, { $unset: { url: "" } });
		expect(await usable(who, id)).toEqual({ bearer: "t", view: true, turn: true, page: true });
	});

	it("is stamped with the old address before the address changes", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "user-key", scope: "user" });
		await tokenFor(who, id);
		// As between the write of the edit and its delete of the sign-ins.
		vi.spyOn(collections.mcpTokens, "deleteMany").mockResolvedValueOnce({} as never);
		await editConnector((await row(id)) as McpConnector, who.user._id, { url: NEW_URL });
		expect((await collections.mcpTokens.findOne({}))?.url).toBe("https://mock.test/mcp");
		expect(await usable(who, id)).toEqual(none);
		vi.restoreAllMocks();
	});

	it("is not taken from a refresh that was under way while the address changed", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		await collections.mcpTokens.updateOne(
			{},
			{ $set: { expiresAt: new Date(0), refreshTokenSealed: seal("r") } }
		);
		const before = (await row(id)) as McpConnector;
		mockAt.origin = await tokenServerThat(() => moveTo(id));
		await bearerFor({ connector: before, userId: who.user._id });
		mockAt.origin = mock.origin;
		expect(await usable(who, id)).toEqual(none);
	});

	it("keeps a new sign-in when a refresh for the old address is refused", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		await collections.mcpTokens.updateOne(
			{},
			{ $set: { expiresAt: new Date(0), refreshTokenSealed: seal("r") } }
		);
		const before = (await row(id)) as McpConnector;
		mockAt.origin = await serve((_req, res) => {
			void (async () => {
				await moveTo(id);
				await tokenFor(who, id, { url: NEW_URL });
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "invalid_grant" }));
			})();
		});
		expect(await bearerFor({ connector: before, userId: who.user._id })).toBeNull();
		mockAt.origin = mock.origin;
		expect((await collections.mcpTokens.findOne({}))?.url).toBe(NEW_URL);
	});

	it("is not taken from a code exchange that was under way while the address changed", async () => {
		const who = await testCaller();
		const added = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
		const { id } = await added.json();
		const { authorizeUrl } = await (await post(who.app, signIn, "/sign-in", { id })).json();
		const consent = await fetch(authorizeUrl.replace("https://mock.test", mock.origin), {
			redirect: "manual",
		});
		const back = new URL(consent.headers.get("location") as string);
		mockAt.origin = await tokenServerThat(() => moveTo(id));
		await who.web(callback.GET, `${back.pathname}${back.search}`);
		mockAt.origin = mock.origin;
		expect(await usable(who, id)).toEqual(none);
	});

	it("is not taken from a key saved from a screen that showed the old address", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "user-key" });
		const before = (await row(id)) as McpConnector;
		await moveTo(id);
		await storeUserKey(before, who.user._id, "sk-mine");
		expect(await usable(who, id)).toEqual(none);
		expect((await read(who.app, id).then((r) => r.json())).status).toBe("needs_sign_in");
		// Its check of that key leaves a key stored for the new address alone.
		await storeUserKey((await row(id)) as McpConnector, who.user._id, "sk-new");
		mockAt.origin = keyed.origin;
		await checkUserKey(before, who.user._id, "sk-mine");
		expect((await collections.mcpTokens.findOne({}))?.refusedAt).toBeUndefined();
	});

	it("is not reported by the feed for another address", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "oauth" });
		const stop = new AbortController();
		const stream = eventStream(
			new Request("http://localhost/api/v3/events", { signal: stop.signal }),
			who.locals,
			{ minGapMs: 0 }
		);
		const events = eventReader(stream);
		await events.next();
		await tokenFor(who, id, { url: "https://mock.test/other", signedInAt: new Date() });
		ringConnectors(who.user._id);
		await expect(events.next(1500)).rejects.toThrow("no event in time");
		stop.abort();
	});
});

describe("a write made from a row that has moved", () => {
	const edited = async () => {
		const who = await testCaller();
		const id = await seed(who);
		const before = (await row(id)) as McpConnector;
		await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { url: NEW_URL } });
		return { who, id, before };
	};

	it("leaves it alone after a check, a re-check or a tried key", async () => {
		const { who, id, before } = await edited();
		const as = await row(id);
		await checkConnectorTools(before, who.user._id);
		await reprobeConnector(before, who.user._id);
		expect(await row(id)).toEqual(as);
		mockAt.origin = keyed.origin;
		await checkUserKey({ ...before, auth: "user-key" }, who.user._id, "sk-right-key");
		expect(await row(id)).toEqual(as);
	});

	it("does not register it, nor sign in with what the edited row holds", async () => {
		const { who, id, before } = await edited();
		const added = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
		const oauth = (await row((await added.json()).id))?.oauth;
		const stale = { ...before, auth: "oauth" as const, oauth };
		const start = () =>
			beginAuthorization({ connector: stale, userId: who.user._id, sessionId: "s" });
		await expect(start()).rejects.toThrow();
		expect((await row(id))?.registration).toBeUndefined();
		const registration = { clientId: "c", source: "static", registeredAt: new Date() };
		await collections.mcpConnectors.updateOne({ _id: oid(id) }, {
			$set: { registration },
		} as never);
		await expect(start()).rejects.toThrow();
		expect(await collections.mcpOauthPending.countDocuments()).toBe(0);
	});
});

describe("a server that answers an error to the anonymous request", () => {
	it("is added and lists its tools", async () => {
		const who = await testCaller();
		for (const [name, status] of [
			["Five", 500],
			["Busy", 429],
		] as const) {
			mockAt.origin = await openServer(status);
			const added = await (await add(who.app, { name, url: "https://mock.test/mcp" })).json();
			expect(added).toMatchObject({ auth: { type: "none" }, lastError: null, status: "ready" });
			expect(added.tools.length).toBeGreaterThan(0);
		}
	});
});

describe("a server that stopped asking for a sign-in", () => {
	const oauth = {
		issuer: "https://mock.test",
		authorizationEndpoint: "https://mock.test/authorize",
		tokenEndpoint: "https://mock.test/token",
		resource: "https://mock.test/mcp",
		supportsS256: true,
	};

	it("takes `none` when asked to", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "oauth", oauth });
		mockAt.origin = await openServer();
		const res = await patch(who.app, { id, auth: { type: "none" } });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ status: "ready" });
		const stored = await row(id);
		expect(stored).toMatchObject({ auth: "none" });
		expect(stored?.oauth).toBeUndefined();
		expect(stored?.tools?.length).toBeGreaterThan(0);
	});

	it("is repaired by the web's Re-check, only where nothing can be lost", async () => {
		const who = await testCaller();
		const reprobe = async (id: string) => {
			const res = await who.web(oldOne.POST, `/api/v2/mcp/connectors/${id.slice(10)}`, {
				method: "POST",
				params: { id: id.slice(10) },
				body: { action: "reprobe" },
			});
			expect(res.status).toBe(200);
			return row(id);
		};
		const id = await seed(who, { auth: "oauth", oauth });
		// It answers, but lists nothing without a credential.
		mockAt.origin = await serve((_req, res) => res.writeHead(400).end());
		expect((await reprobe(id))?.auth).toBe("oauth");
		mockAt.origin = await openServer();
		await tokenFor(who, id);
		expect((await reprobe(id))?.auth).toBe("oauth");
		await collections.mcpTokens.deleteMany({});
		const repaired = await reprobe(id);
		expect(repaired).toMatchObject({ auth: "none" });
		expect(repaired?.oauth).toBeUndefined();
		expect(repaired?.tools?.length).toBeGreaterThan(0);
	});
});

describe("moving with a client of one's own", () => {
	it("takes it in place of a stored key, which goes", async () => {
		const who = await testCaller();
		const id = await seed(who, {
			url: "https://elsewhere.test/mcp",
			auth: "token",
			tokenSealed: seal("sk-stored"),
			tokenHeader: "X-Key",
			tokenPrefix: "",
		});
		const res = await patch(who.app, {
			id,
			url: "https://mock.test/mcp",
			auth: { type: "oauth_client", clientId: "mine" },
		});
		expect(res.status).toBe(200);
		const stored = await row(id);
		expect(stored).toMatchObject({ auth: "oauth", registration: { clientId: "mine" } });
		expect(Object.keys(stored ?? {})).not.toEqual(expect.arrayContaining(["tokenSealed"]));
		expect([stored?.tokenHeader, stored?.tokenPrefix]).toEqual([undefined, undefined]);
		// The new server was asked how it signs users in.
		expect(stored?.oauth?.tokenEndpoint).toBe("https://mock.test/token");
	});

	it("needs `auth` for any new address where the client was given by hand", async () => {
		const who = await testCaller();
		const registration = { clientId: "by-hand", source: "static", registeredAt: new Date() };
		const id = await seed(who, { auth: "oauth", registration });
		const res = await patch(who.app, { id, url: "https://mock.test/other" });
		expect([res.status, (await res.json()).fields]).toEqual([400, ["body.auth.clientId"]]);
		expect((await row(id))?.registration?.clientId).toBe("by-hand");
	});

	it("keeps the failure of the probe that the edit just made", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "oauth", oauth: undefined });
		mockAt.origin = await serve((_req, res) => res.writeHead(401).end());
		for (const change of [{ token: "k" }, { clientId: "c" }]) {
			await collections.mcpConnectors.updateOne(
				{ _id: oid(id) },
				{ $set: { auth: "oauth", url: "https://mock.test/mcp" } }
			);
			const writes = vi.spyOn(collections.mcpConnectors, "updateOne");
			await editConnector((await row(id)) as McpConnector, who.user._id, {
				url: NEW_URL,
				...change,
			});
			expect(writes.mock.calls[0][1]).toHaveProperty("$set.lastError");
			writes.mockRestore();
		}
	});
});

describe("replacing one's own key", () => {
	it("is said by the feed", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "user-key" });
		const connector = (await row(id)) as McpConnector;
		await storeUserKey(connector, who.user._id, "first");
		const stop = new AbortController();
		const stream = eventStream(
			new Request("http://localhost/api/v3/events", { signal: stop.signal }),
			who.locals,
			{ minGapMs: 0 }
		);
		const events = eventReader(stream);
		await events.next();
		await new Promise((done) => setTimeout(done, 5));
		await storeUserKey(connector, who.user._id, "second");
		ringConnectors(who.user._id);
		const got = await events.next();
		expect(got === "closed" ? got : got.data).toEqual({ connectorId: id, change: "changed" });
		stop.abort();
	});
});

it("indexes the sign-ins by user", async () => {
	const indexes = await collections.mcpTokens.indexes();
	expect(indexes.map((index) => index.key)).toContainEqual({ userId: 1 });
});

/** A token endpoint that does something first, then issues a full set of the old server's tokens. */
const issuingAfter = (meanwhile: () => Promise<unknown>) =>
	serve((_req, res) => {
		void meanwhile().then(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					access_token: "old-access",
					refresh_token: "old-refresh",
					expires_in: 9999,
					scope: "old-scope",
					token_type: "Bearer",
				})
			);
		});
	});

/** Starts a sign-in and answers the path the browser comes back to. */
async function consented(who: Caller, id: string) {
	const { authorizeUrl } = await (await post(who.app, signIn, "/sign-in", { id })).json();
	const consent = await fetch(authorizeUrl.replace("https://mock.test", mock.origin), {
		redirect: "manual",
	});
	const back = new URL(consent.headers.get("location") as string);
	return `${back.pathname}${back.search}`;
}
/** Ready to be refreshed by the next call. */
const expire = () =>
	collections.mcpTokens.updateOne(
		{},
		{ $set: { expiresAt: new Date(0), refreshTokenSealed: seal("r") } }
	);
const tokenRequests = () => mockAt.requests.filter((url) => url.endsWith("/token"));
/** Under the same OAuth resource, so the mock signs users in for it too. */
const MOVED_URL = "https://mock.test/mcp/moved";

describe("what is left of a sign-in that an edit or a sign-out overtook", () => {
	it("gives a sign-in at a new address nothing of a late one at the old", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		await expire();
		const before = (await row(id)) as McpConnector;
		const path = await consented(who, id);

		mockAt.origin = await issuingAfter(() => moveTo(id, MOVED_URL));
		await bearerFor({ connector: before, userId: who.user._id });
		await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { url: before.url } });
		mockAt.origin = await issuingAfter(async () => {});
		await who.web(callback.GET, path);
		expect((await collections.mcpTokens.findOne({}))?.url).toBe(before.url);

		// The address moves on, leaving that row behind.
		await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { url: MOVED_URL } });
		mockAt.origin = mock.origin;
		await signInAgain(who, id);
		const stored = await collections.mcpTokens.find({}).toArray();
		expect(stored.map((t) => t.url)).toEqual([MOVED_URL]);
		expect(stored[0].refreshTokenSealed).toBeUndefined();
		expect(stored[0].scope).not.toBe("old-scope");
	});

	it.each([
		["a sign-out", (who: Caller, id: string) => post(who.app, signOut, "/sign-out", { id })],
		["a change of scopes", (who: Caller, id: string) => patch(who.app, { id, scopes: ["other"] })],
	])("is not brought back by a refresh under way during %s", async (_name, meanwhile) => {
		const who = await testCaller();
		const id = await signedIn(who);
		await expire();
		let status = 0;
		mockAt.origin = await issuingAfter(async () => {
			status = (await meanwhile(who, id)).status;
		});
		expect(
			await bearerFor({ connector: (await row(id)) as McpConnector, userId: who.user._id })
		).toBeNull();
		expect(status).toBe(200);
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	const pendingSignIn = async () => {
		const who = await testCaller();
		const added = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
		const { id } = await added.json();
		const path = await consented(who, id);
		// A client of one's own stays through an edit, so nothing else stops the old callback.
		await collections.mcpConnectors.updateOne(
			{ _id: oid(id) },
			{ $set: { "registration.source": "static" } }
		);
		mockAt.requests.length = 0;
		return { who, id: id as string, path };
	};

	it("drops a pending sign-in with the tokens when the address changes", async () => {
		const { who, id } = await pendingSignIn();
		const res = await patch(who.app, {
			id,
			url: MOVED_URL,
			auth: { type: "oauth_client", clientId: "mine" },
		});
		expect(res.status).toBe(200);
		expect(await collections.mcpOauthPending.countDocuments()).toBe(0);
	});

	it("sends nothing for a callback made for another address", async () => {
		const { who, id, path } = await pendingSignIn();
		// As a sign-in started while the edit was writing: its row outlives the edit.
		await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { url: MOVED_URL } });
		const done = await who.web(callback.GET, path);
		expect(done.headers.get("location")).toContain("mcp=failed");
		expect(mockAt.requests).toEqual([]);
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	it("stores nothing for a callback from before a change of scopes", async () => {
		const { who, id, path } = await pendingSignIn();
		expect((await patch(who.app, { id, scopes: ["other"] })).status).toBe(200);
		const done = await who.web(callback.GET, path);
		expect(done.headers.get("location")).toContain("mcp=failed");
		expect(tokenRequests()).toEqual([]);
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	const changed = "the connector changed; sign in again";

	it("keeps the sign-in at a new address when the old address answers last", async () => {
		const { who, id, path } = await pendingSignIn();
		mockAt.origin = await tokenServerThat(async () => {
			await moveTo(id, MOVED_URL);
			await tokenFor(who, id, {
				userId: await writeOwnerKey(who.user._id),
				url: MOVED_URL,
			});
		});
		const warn = vi.spyOn(logger, "warn");
		const done = await who.web(callback.GET, path);
		expect(done.headers.get("location")).toContain("mcp=failed");
		expect(JSON.stringify(warn.mock.calls)).toContain(changed);
		const stored = await collections.mcpTokens.find({}).toArray();
		expect(stored.map((t) => [t.url, open(t.accessTokenSealed)])).toEqual([[MOVED_URL, "t"]]);
	});

	it.each([
		["scopes", (who: Caller, id: string) => patch(who.app, { id, scopes: ["other"] })],
		[
			"client id",
			(who: Caller, id: string) =>
				patch(who.app, { id, auth: { type: "oauth_client", clientId: "other" } }),
		],
		["being there", (who: Caller, id: string) => remove(who.app, id)],
	])("stores nothing when an exchange outlasts a change of the %s", async (_name, meanwhile) => {
		const { who, id, path } = await pendingSignIn();
		let status = 0;
		mockAt.origin = await tokenServerThat(async () => {
			status = (await meanwhile(who, id)).status;
		});
		const warn = vi.spyOn(logger, "warn");
		const done = await who.web(callback.GET, path);
		expect(status).toBeLessThan(300);
		expect(done.headers.get("location")).toContain("mcp=failed");
		expect(JSON.stringify(warn.mock.calls)).toContain(changed);
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	it("takes back what it wrote when an edit lands between the check and the write", async () => {
		const { who, id, path } = await pendingSignIn();
		const real = collections.mcpTokens.updateOne.bind(collections.mcpTokens);
		vi.spyOn(collections.mcpTokens, "updateOne").mockImplementationOnce(async (...args) => {
			await collections.mcpConnectors.updateOne({ _id: oid(id) }, { $set: { scopes: ["x"] } });
			return real(...args);
		});
		mockAt.origin = await tokenServerThat(async () => {});
		const done = await who.web(callback.GET, path);
		vi.mocked(collections.mcpTokens.updateOne).mockRestore();
		expect(done.headers.get("location")).toContain("mcp=failed");
		expect(await collections.mcpTokens.countDocuments()).toBe(0);
	});

	it("signs in through a new name, and for a sign-in begun by the previous release", async () => {
		const { who, id, path } = await pendingSignIn();
		// 0.96.0 kept no address on a pending sign-in.
		await collections.mcpOauthPending.updateOne({}, { $unset: { url: "" } });
		mockAt.origin = await tokenServerThat(async () => {
			expect((await patch(who.app, { id, name: "Renamed", description: "d" })).status).toBe(200);
		});
		const done = await who.web(callback.GET, path);
		expect(done.headers.get("location")).toContain("mcp=connected");
		expect(await collections.mcpTokens.countDocuments()).toBe(1);
	});

	it("is kept by a Re-check while another user is signed in", async () => {
		const admin = await testCaller();
		const other = await testCaller();
		const id = await seed(admin, {
			scope: "deployment",
			auth: "oauth",
			oauth: {
				issuer: "https://mock.test",
				authorizationEndpoint: "https://mock.test/authorize",
				tokenEndpoint: "https://mock.test/token",
				resource: "https://mock.test/mcp",
				supportsS256: true,
			},
		});
		await tokenFor(other, id, { url: "https://mock.test/mcp" });
		mockAt.origin = await openServer();
		await reprobeConnector((await row(id)) as McpConnector, admin.user._id);
		expect(await row(id)).toMatchObject({ auth: "oauth", oauth: expect.anything() });
	});

	it("leaves nothing on a new sign-in of one stored between its delete and its write", async () => {
		const who = await testCaller();
		const added = await add(who.app, { name: "OAuth", url: "https://mock.test/mcp" });
		const { id } = await added.json();
		const path = await consented(who, id);
		const real = collections.mcpTokens.deleteMany.bind(collections.mcpTokens);
		vi.spyOn(collections.mcpTokens, "deleteMany").mockImplementationOnce(async (...args) => {
			const result = await real(...args);
			// A late exchange for another address stores its row here.
			await tokenFor(who, id, {
				userId: await writeOwnerKey(who.user._id),
				url: MOVED_URL,
				refreshTokenSealed: seal("other-refresh"),
			});
			return result;
		});
		mockAt.origin = await tokenServerThat(async () => {});
		await who.web(callback.GET, path);
		vi.mocked(collections.mcpTokens.deleteMany).mockRestore();
		const stored = await collections.mcpTokens.find({}).toArray();
		expect(stored.map((t) => t.url)).toEqual(["https://mock.test/mcp"]);
		expect(stored[0].refreshTokenSealed).toBeUndefined();
	});

	it("keeps a client saved while a Re-check was listing the tools", async () => {
		const who = await testCaller();
		const oauth = {
			issuer: "https://mock.test",
			authorizationEndpoint: "https://mock.test/authorize",
			tokenEndpoint: "https://mock.test/token",
			resource: "https://mock.test/mcp",
			supportsS256: true,
		};
		const id = await seed(who, { auth: "oauth", oauth });
		mockAt.origin = await openServer();
		const real = collections.mcpTokens.countDocuments.bind(collections.mcpTokens);
		vi.spyOn(collections.mcpTokens, "countDocuments").mockImplementationOnce(async (...args) => {
			await editConnector((await row(id)) as McpConnector, who.user._id, {
				clientId: "mine",
				clientSecret: "sk-mine",
			});
			return real(...args);
		});
		const res = await post(who.app, check, "/check", { id });
		vi.mocked(collections.mcpTokens.countDocuments).mockRestore();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ auth: { type: "oauth", ownClient: true } });
		expect(await row(id)).toMatchObject({
			auth: "oauth",
			oauth,
			registration: { clientId: "mine" },
		});
	});

	/** What a new sign-in does to the row while a refresh is under way. */
	const signInOver = () =>
		collections.mcpTokens.updateOne(
			{},
			{
				$set: {
					accessTokenSealed: seal("new-access"),
					refreshTokenSealed: seal("new-refresh"),
					signedInAt: new Date(),
					expiresAt: new Date(Date.now() + 3_600_000),
				},
			}
		);
	const answer = (res: ServerResponse, status: number, body: object) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};

	it.each([
		["answered", 200, { access_token: "old-access", token_type: "Bearer" }],
		["refused", 400, { error: "invalid_grant" }],
	])(
		"neither overwrites nor deletes a newer sign-in when a refresh is %s",
		async (_n, status, body) => {
			const who = await testCaller();
			const id = await signedIn(who);
			await expire();
			mockAt.origin = await serve((_req, res) => {
				void signInOver().then(() => answer(res, status, body));
			});
			const bearer = await bearerFor({
				connector: (await row(id)) as McpConnector,
				userId: who.user._id,
			});
			expect(bearer).toBe("new-access");
			const stored = await collections.mcpTokens.findOne({});
			expect(open(stored?.refreshTokenSealed as string)).toBe("new-refresh");
		}
	);

	it("stays signed in through two refreshes at once, keeping the rotated token", async () => {
		const who = await testCaller();
		const id = await signedIn(who);
		await expire();
		let asked = 0;
		mockAt.origin = await serve((_req, res) => {
			// The refresh token is good once; the refusal of its second use comes back first.
			if (asked++) return answer(res, 400, { error: "invalid_grant" });
			setTimeout(
				() =>
					answer(res, 200, {
						access_token: "a2",
						refresh_token: "r2",
						expires_in: 9999,
						token_type: "Bearer",
					}),
				300
			);
		});
		const connector = (await row(id)) as McpConnector;
		const call = () => bearerFor({ connector, userId: who.user._id });
		expect(await Promise.all([call(), call()])).toEqual(["a2", "a2"]);
		const stored = await collections.mcpTokens.findOne({});
		expect(open(stored?.refreshTokenSealed as string)).toBe("r2");
	});
});

describe("what the web interface asks of the same calls", () => {
	const listDetailed = async (who: Caller["app"], query = "") =>
		(await who(connectors.GET, `/api/v3/connectors?include=detail${query}`)).json();

	it("lists what a settings screen needs, on request, page by page", async () => {
		const who = await testCaller();
		const id = await seed(who, {
			auth: "token",
			tokenSealed: seal("sk-listed"),
			lastError: "it broke",
		});
		computers.set(String(who.user._id), "local:machine:folders");

		const plain = await (await who.web(connectors.GET, "/api/v3/connectors")).json();
		expect(plain.items.every((item: object) => !("detail" in item))).toBe(true);

		const text = JSON.stringify(await listDetailed(who.web));
		expect(text).not.toMatch(/sk-listed|sk-env/);
		const listed = api.listConnectorsEndpoint.response.parse(JSON.parse(text));
		const mine = listed.items.find((item) => item.id === id);
		expect(mine?.detail).toMatchObject({
			url: "https://mock.test/mcp",
			manageable: true,
			connected: true,
			lastError: "it broke",
			auth: { type: "key" },
		});
		expect(mine?.detail?.updatedAt).toBeTruthy();
		expect(listed.items.find((item) => item.kind === "computer")?.computer).toEqual({
			id: "machine",
			name: "laptop",
			server: "folders",
			position: 0,
			transport: "stdio",
			description: null,
			state: "ready",
			reason: null,
			allowedTools: null,
		});
		// The same settings as one connector's own call.
		const one = await (await read(who.web, id)).json();
		expect(one).toMatchObject(mine?.detail as object);

		const first = await listDetailed(who.web, "&limit=1");
		const rest = await listDetailed(who.web, `&limit=200&cursor=${first.nextCursor}`);
		expect([...first.items, ...rest.items]).toHaveLength(listed.items.length);
		expect(first.items[0].computer).toBeDefined();
	});

	it("says what is stored, what is not reachable yet, and each computer server's place", async () => {
		const who = await testCaller();
		const registration = { clientId: "c", source: "static", registeredAt: new Date() };
		const withSecret = await seed(who, {
			auth: "oauth",
			registration: { ...registration, clientSecretSealed: seal("sk-client") },
		});
		const without = await seed(who, { name: "Public", auth: "oauth", registration });
		computers.set(String(who.user._id), "local:machine:a local:machine:b");
		const { items } = api.listConnectorsEndpoint.response.parse(await listDetailed(who.web));
		const detailOf = (id: string) => items.find((item) => item.id === id)?.detail;
		expect(detailOf(withSecret)).toMatchObject({
			connected: false,
			auth: { clientSecretStored: true },
		});
		expect(detailOf(without)?.auth.clientSecretStored).toBe(false);
		expect(
			items.flatMap((item) => (item.computer ? [[item.id, item.computer.position]] : []))
		).toEqual([
			["local:machine:a", 0],
			["local:machine:b", 1],
		]);
	});

	it("takes a long scope, key and address, but no longer an own key than before", async () => {
		const who = await testCaller();
		const url = `https://mock.test/mcp?tenant=${"a".repeat(4000)}`;
		const added = await add(who.web, {
			name: "Long",
			url,
			auth: { type: "key", key: "k".repeat(8000) },
		});
		expect(added.status).toBe(201);
		const scoped = await seed(who, { name: "Scoped", auth: "oauth" });
		expect((await patch(who.web, { id: scoped, scopes: ["s".repeat(512)] })).status).toBe(200);
		expect((await patch(who.web, { id: scoped, scopes: ["s".repeat(513)] })).status).toBe(400);
		const own = await seed(who, { name: "Own", scope: "deployment", auth: "user-key" });
		expect((await putKey(who.web, { id: own, key: "k".repeat(4097) })).status).toBe(400);
	});

	it("does not come back to a path that a browser reads as another server", async () => {
		const who = await testCaller();
		const added = await (await add(who.web, { name: "O", url: "https://mock.test/mcp" })).json();
		for (const next of ["/.//other.test/a", "/a/..//other.test/a"]) {
			const res = await post(who.web, signIn, "/sign-in", { id: added.id, next });
			const { authorizeUrl } = await res.json();
			const consent = await fetch(authorizeUrl.replace("https://mock.test", mock.origin), {
				redirect: "manual",
			});
			const back = new URL(consent.headers.get("location") as string);
			const done = await who.web(callback.GET, `${back.pathname}${back.search}`);
			expect(done.headers.get("location")).toMatch(/^\/\?mcp=connected&/);
		}
	});

	it("comes back to the page the sign-in started from, for the web's session only", async () => {
		const who = await testCaller();
		const added = await (await add(who.web, { name: "O", url: "https://mock.test/mcp" })).json();
		const nextOf = async (caller: Caller["app"]) => {
			const res = await post(caller, signIn, "/sign-in", {
				id: added.id,
				next: "/resources",
			});
			expect(res.status).toBe(200);
			const state = new URL((await res.json()).authorizeUrl).searchParams.get("state") as string;
			return (await collections.mcpOauthPending.findOne({ state }))?.next;
		};
		expect(await nextOf(who.web)).toBe("/resources");
		expect(await nextOf(who.app)).toBe("/mcp/signed-in");
	});

	it("moves a stored key to a new address as the web always could, an app not", async () => {
		const who = await testCaller();
		const id = await seed(who, { auth: "token", tokenSealed: seal("sk-kept") });
		const move = { id, url: "https://elsewhere.test/mcp" };
		expect((await patch(who.app, move)).status).toBe(400);
		expect((await row(id))?.url).toBe("https://mock.test/mcp");
		expect((await patch(who.web, move)).status).toBe(200);
		expect((await row(id))?.url).toBe("https://elsewhere.test/mcp");
		expect(open((await row(id))?.tokenSealed as string)).toBe("sk-kept");
	});

	it("says in the web's words that nothing can be stored", async () => {
		const who = await testCaller();
		const id = await seed(who, { scope: "deployment", auth: "user-key" });
		const secret = process.env.CHAT_SECRET_KEY;
		delete process.env.CHAT_SECRET_KEY;
		const stored = env.CHAT_SECRET_KEY;
		delete env.CHAT_SECRET_KEY;
		try {
			const said = async (res: Response) => [res.status, (await res.json()).detail];
			const body = { name: "A", url: "https://mock.test/mcp" };
			expect(await said(await add(who.web, body))).toEqual([
				503,
				"This deployment has no CHAT_SECRET_KEY, so connector credentials cannot be stored.",
			]);
			expect(await said(await add(who.app, body))).toEqual([
				503,
				"This server cannot store connector credentials.",
			]);
			expect((await said(await putKey(who.web, { id, key: "k" })))[1]).toContain(
				"Your administrator has not set up key storage"
			);
		} finally {
			process.env.CHAT_SECRET_KEY = secret;
			if (stored !== undefined) env.CHAT_SECRET_KEY = stored;
		}
	});

	it("gives the web what went wrong with a server's sign-in", async () => {
		const who = await testCaller();
		const id = await seed(who, {
			auth: "oauth",
			oauth: {
				issuer: "https://gone.invalid",
				authorizationEndpoint: "https://gone.invalid/authorize",
				tokenEndpoint: "https://gone.invalid/token",
				registrationEndpoint: "https://gone.invalid/register",
				resource: "https://mock.test/mcp",
				supportsS256: true,
			},
		});
		const detailOf = async (caller: Caller["app"]) => {
			const res = await post(caller, signIn, "/sign-in", { id });
			expect(res.status).toBe(502);
			return (await res.json()).detail as string;
		};
		expect(await detailOf(who.app)).toBe("Could not start the sign-in with that server.");
		expect(await detailOf(who.web)).not.toBe("Could not start the sign-in with that server.");
	});
});
