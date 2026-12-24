/** What the web interface reads and changes on an instance without sign-in, through `/api/v3`. */
import { ObjectId } from "mongodb";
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
const { sha256 } = await import("#lib/utils/sha256.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const R = "../../../../../routes/api/v3";
const customs = await import(`${R}/custom-models/+server.ts`);
const sub = await import(`${R}/conversations/[id]/subagents/[uuid]/+server.ts`);
const tasks = await import(`${R}/conversations/[id]/tasks/+server.ts`);
const connectors = await import(`${R}/connectors/+server.ts`);
const schedules = await import(`${R}/schedules/+server.ts`);
const computers = await import(`${R}/computers/+server.ts`);
const workspaces = await import(`${R}/workspaces/+server.ts`);
const { apiRouteEntry } = await import("../route.ts");

afterEach(async () => {
	await Promise.all([
		collections.customModels.deleteMany({}),
		collections.conversations.deleteMany({}),
		collections.subAgentTranscripts.deleteMany({}),
	]);
});

/** A visitor's cookie: the hook takes its value for the session. */
const cookie = `${config.COOKIE_NAME}=${crypto.randomUUID()}`;
async function visit(
	handler: Parameters<typeof testRequest>[0],
	params: Record<string, string> = {},
	body?: unknown,
	query = ""
) {
	const entry = apiRouteEntry(handler);
	if (!entry) throw new Error("not an apiRoute handler");
	const res = await testRequest(handler, {
		path: entry.path.replace(/\{(\w+)\}/g, (_, name) => params[name]) + query,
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

describe("sub-agents and tasks without sign-in", () => {
	/** A chat of the visitor's, made the way the hook knows them: by their session. */
	async function chat() {
		const _id = new ObjectId();
		await collections.conversations.insertOne({
			_id,
			sessionId: await sha256(cookie.split("=")[1]),
			title: "Chat",
			model: "m",
			messages: [
				{
					id: "a",
					from: "assistant",
					content: "",
					updates: [{ type: "subAgent", uuid: "sub-1", title: "Look", status: "done" }],
				},
			],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.subAgentTranscripts.insertOne({
			_id: new ObjectId(),
			conversationId: _id,
			messageId: "a",
			uuid: "sub-1",
			title: "Look",
			model: "m",
			status: "done",
			entries: [{ kind: "wrote", text: "Found" }],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		return { id: _id.toString(), uuid: "sub-1" };
	}

	it("reads, archives and deletes the visitor's sub-agent", async () => {
		const params = await chat();
		expect((await visit(sub.GET, params)).body.transcript.items).toHaveLength(1);
		expect((await visit(sub.PATCH, params, { archived: true })).status).toBe(204);
		expect((await visit(sub.DELETE, params)).status).toBe(204);
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("has no background tasks, which belong to a user", async () => {
		const { id } = await chat();
		expect((await visit(tasks.GET, { id })).status).toBe(401);
	});
});

describe("what needs a recent sign-in, without sign-in", () => {
	it.each([
		["schedules", schedules.GET],
		["a computer's workspaces", workspaces.GET],
	])("%s: says to sign in, not to sign in again", async (_name, handler) => {
		const res = await visit(handler);
		expect([res.status, res.body.code]).toEqual([401, "unauthenticated"]);
	});

	it("the agents on the computers: the same", async () => {
		const res = await visit(computers.GET, {}, undefined, "?include=agents");
		expect([res.status, res.body.code]).toEqual([401, "unauthenticated"]);
	});
});
