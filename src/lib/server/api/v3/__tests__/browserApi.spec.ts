/** The choice of browser over `/api/v3/browser`, with the computers and their browser stood in. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const state = vi.hoisted(() => ({
	enabled: true,
	ready: new Map<string, Array<{ id: string; name: string; headless?: boolean }>>(),
	call: vi.fn(),
	held: new Set<string>(),
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async () => ({ value: "gw", expiresAt: new Date(Date.now() + 3_600_000) }),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
vi.mock("#lib/server/browser/settings.ts", async (original) => ({
	...(await original<typeof import("#lib/server/browser/settings.ts")>()),
	browserEnabled: () => state.enabled,
	browserSettings: () => ({
		enabled: state.enabled,
		rules: { allow: [], deny: ["blocked.example.com"] },
	}),
}));
vi.mock("#lib/server/browser/availability.ts", () => ({
	browseMachinesFor: async (locals: App.Locals) => state.ready.get(String(locals.user?._id)) ?? [],
}));
vi.mock("#lib/server/mcp/httpClient.ts", async (original) => ({
	...(await original<typeof import("#lib/server/mcp/httpClient.ts")>()),
	callMcpTool: (_server: unknown, tool: string, args: unknown) => state.call(tool, args),
}));
vi.mock("#lib/server/browser/lease.ts", () => ({
	mongoLeaseStore: {
		async acquire(deviceId: string) {
			if (state.held.has(deviceId)) return null;
			return { release: async () => undefined, check: async () => true };
		},
	},
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const api = await import("#lib/api/v3/browser.ts");
const R = "../../../../../routes/api/v3/browser";
const computers = await import(`${R}/computers/+server.ts`);
const setDefault = await import(`${R}/default/+server.ts`);
const open = await import(`${R}/open/+server.ts`);

type Caller = Awaited<ReturnType<typeof testCaller>>;

async function device(owner: Caller, name: string, status = "paired") {
	const _id = new ObjectId();
	await collections.codeDevices.insertOne({
		_id,
		userId: owner.user._id,
		name,
		status,
		machineId: _id.toString(),
		sub: "s",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id.toString();
}
async function conversation(owner: Caller, fields: object = {}) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title: "t",
		messages: [],
		model: "m",
		createdAt: new Date(),
		updatedAt: new Date(),
		...fields,
	} as never);
	return _id.toString();
}

const list = (who: Caller["app"], query = "") =>
	who(computers.GET, `/api/v3/browser/computers${query}`);
const choose = (who: Caller["app"], computerId: string | null) =>
	who(setDefault.PUT, "/api/v3/browser/default", { method: "PUT", body: { computerId } });
const openPage = (who: Caller["app"], body: object) =>
	who(open.POST, "/api/v3/browser/open", { method: "POST", body });
const code = async (res: Promise<Response>) => {
	const got = await res;
	return [got.status, (await got.json()).code];
};

beforeEach(async () => {
	await cleanupTestData();
	await collections.codeDevices.deleteMany({});
	state.enabled = true;
	state.ready.clear();
	state.held.clear();
	state.call.mockReset();
	state.call.mockResolvedValue({
		text: "### Page\n- Page URL: https://a.example.com/\n- Page Title: Home",
		isError: false,
	});
});

describe("/api/v3/browser", () => {
	it("needs a signed-in user, and is not there when browser use is off", async () => {
		const who = await testCaller();
		expect((await list(who.signedOut)).status).toBe(401);
		expect((await choose(who.signedOut, null)).status).toBe(401);
		expect((await openPage(who.signedOut, { computerId: "x" })).status).toBe(401);
		state.enabled = false;
		expect((await list(who.app)).status).toBe(404);
		expect((await choose(who.app, null)).status).toBe(404);
		expect((await openPage(who.app, { computerId: "x" })).status).toBe(404);
	});

	it("lists the ready computers, the default first and the chat's marked", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const a = await device(who, "Alpha");
		const b = await device(who, "Beta");
		state.ready.set(String(who.user._id), [
			{ id: a, name: "Alpha" },
			{ id: b, name: "Beta", headless: true },
		]);
		const chat = await conversation(who, { browserDeviceId: a });
		expect((await choose(who.app, b)).status).toBe(200);
		const res = await list(who.app, `?conversationId=${chat}`);
		expect(api.listBrowserComputersEndpoint.response.parse(await res.json())).toEqual({
			items: [
				{ id: b, name: "Beta", headless: true, default: true, current: false },
				{ id: a, name: "Alpha", headless: false, default: false, current: true },
			],
			nextCursor: null,
		});
		expect((await list(other.app, `?conversationId=${chat}`)).status).toBe(404);
		expect((await (await list(other.app)).json()).items).toEqual([]);
		expect((await choose(who.app, null)).status).toBe(200);
		expect((await (await list(who.web)).json()).items[0]).toMatchObject({ default: false });
	});

	it("does not set or open another user's computer, or a revoked one", async () => {
		const who = await testCaller();
		const other = await testCaller();
		const theirs = await device(other, "Theirs");
		const gone = await device(who, "Gone", "revoked");
		state.ready.set(String(who.user._id), [{ id: theirs, name: "Theirs" }]);
		for (const id of [theirs, gone, "nonsense"]) {
			expect(await code(choose(who.app, id))).toEqual([404, "not_found"]);
			expect(await code(openPage(who.app, { computerId: id }))).toEqual([404, "not_found"]);
		}
		const mine = await device(who, "Mine");
		const chat = await conversation(other);
		expect(await code(openPage(who.app, { computerId: mine, conversationId: chat }))).toEqual([
			404,
			"not_found",
		]);
		expect(state.call).not.toHaveBeenCalled();
	});

	it("opens a page, and tells each refusal apart by its code", async () => {
		const who = await testCaller();
		const id = await device(who, "Laptop");
		expect(await code(openPage(who.app, { computerId: id }))).toEqual([409, "computer_offline"]);
		state.ready.set(String(who.user._id), [{ id, name: "Laptop" }]);
		const chat = await conversation(who);
		const res = await openPage(who.app, {
			computerId: id,
			url: "a.example.com",
			conversationId: chat,
		});
		expect(await res.json()).toEqual({
			computer: "Laptop",
			title: "Home",
			url: "https://a.example.com/",
			tied: true,
		});
		expect(await code(openPage(who.app, { computerId: id, url: "file:///etc" }))).toEqual([
			400,
			"invalid_request",
		]);
		expect(
			await code(openPage(who.app, { computerId: id, url: "https://blocked.example.com" }))
		).toEqual([403, "site_blocked"]);
		state.held.add(id);
		expect(await code(openPage(who.app, { computerId: id }))).toEqual([409, "computer_busy"]);
		state.held.clear();
		state.call.mockRejectedValueOnce(new Error("boom"));
		expect(await code(openPage(who.app, { computerId: id }))).toEqual([502, "upstream_error"]);
		state.ready.set(String(who.user._id), [{ id, name: "Laptop", headless: true }]);
		expect(await code(openPage(who.app, { computerId: id }))).toEqual([409, "browser_headless"]);
	});
});
