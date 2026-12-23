/**
 * Scheduled chats through the real `handle` hook, as a person the /code panel is not on for:
 * the API is theirs all the same. The gateway's key endpoints and the model are scripted, the
 * turn a run posts is a real one; what is under test is what the routes ask of them, who may see
 * what, and that the key never leaves the server.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { hasGrant, saveGrant, scheduleGrantUsable } from "#lib/server/schedules/grants.ts";

const flags = vi.hoisted(() => ({
	enabled: true,
	revoke: vi.fn(),
	generate: vi.fn(),
	cap: 20,
}));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));
// The IdP is only asked to revoke here: a grant's cached access token is good for the hour.
// `discovery` is faked below, but it is still asked for an issuer URL and a client id.
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				key === "OPENID_PROVIDER_URL"
					? "https://idp.invalid"
					: key === "OPENID_CLIENT_ID"
						? "test-client"
						: Reflect.get(target, key),
		}),
	};
});
vi.mock("openid-client", async (original) => {
	const real = await original<typeof import("openid-client")>();
	return {
		...real,
		discovery: async () =>
			new real.Configuration(
				{ issuer: "https://idp.invalid", revocation_endpoint: "https://idp.invalid/revoke" },
				"client"
			),
		tokenRevocation: async (_config: unknown, token: string) => {
			flags.revoke(token);
		},
	};
});
vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => flags.enabled,
	maxSchedulesPerUser: () => flags.cap,
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({ textGeneration: flags.generate }));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test-model" }],
	defaultModel: undefined,
	validateModel: () => null,
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({ isUnlistedForUsers: () => false }));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: () => ({}),
	isSelectableModel: async () => true,
	resolveConversationModel: async () => ({
		model: { id: "test-model", preprompt: "", getEndpoint: async () => ({}) },
	}),
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	askedModelsFor: async () => [],
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
}));

import "#lib/server/schedules/chatScheduleExecutor.ts";
import { GET as listGET, POST as listPOST } from "../schedules/+server";
import { DELETE as oneDELETE, GET as oneGET, PATCH as onePATCH } from "../schedules/[id]/+server";
import { POST as runPOST } from "../schedules/[id]/run/+server";
import { GET as runsGET } from "../schedules/[id]/runs/+server";
import { GET as conversationsGET } from "../../conversations/+server";
import { GET as conversationGET } from "../../conversations/[id]/+server";

await ready;

const ANSWER = "Here is the news.";
const ROOT = "11111111-1111-4111-8111-111111111111";

async function* answers() {
	yield { type: MessageUpdateType.Stream, token: ANSWER };
	yield { type: MessageUpdateType.FinalAnswer, text: ANSWER, interrupted: false };
}

type Person = Awaited<ReturnType<typeof createTestUser>>;
let person: Person;
let conversationId: ObjectId;

async function call(
	handler: Parameters<typeof testRequest>[0],
	path: string,
	options: { as?: Person; method?: string; json?: unknown; params?: Record<string, string> } = {}
) {
	const who = options.as ?? person;
	const res = await testRequest(handler, {
		method: options.method ?? "GET",
		path,
		headers: { "content-type": "application/json", cookie: who.cookie },
		...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
		...(options.params ? { params: options.params } : {}),
		locals: { token: "session-token" },
	});
	const text = await res.text();
	let data: Record<string, unknown> = {};
	try {
		data = superjson.parse(text) as Record<string, unknown>;
	} catch {
		data = { raw: text };
	}
	return { status: res.status, data, text };
}

const body = (over: Record<string, unknown> = {}) => ({
	name: "Weekly news",
	kind: "chat",
	prompt: "summarise the news on X",
	recurrence: { type: "weekly", day: 1, at: "08:00" },
	timezone: "Europe/Rome",
	target: { mode: "continue", conversationId: conversationId.toString() },
	...over,
});

async function create(over: Record<string, unknown> = {}, as?: Person) {
	const res = await call(listPOST, "/api/v2/code/schedules", {
		method: "POST",
		json: body(over),
		as,
	});
	expect(res.status).toBe(201);
	return (res.data.schedule as { id: string }).id;
}

/** A person whose sign-in is fresh: everything under /api/v2/code needs one within 7 days. */
async function signedIn() {
	const p = await createTestUser();
	await collections.sessions.updateOne(
		{ sessionId: p.session.sessionId },
		{ $set: { authTime: new Date() } }
	);
	// What their login wrote: the background grant a chat schedule runs on.
	await saveGrant(p.user._id, {
		refresh_token: "rt",
		access_token: "at",
		expires_at: Math.floor((Date.now() + 3600_000) / 1000),
	} as never);
	return p;
}

async function seedChat(owner: Person, title = "Planning") {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title,
		model: "test-model",
		rootMessageId: ROOT,
		messages: [{ id: ROOT, from: "system", content: "", ancestors: [], children: [] }],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

beforeEach(async () => {
	await cleanupTestData();
	await collections.schedules.deleteMany({});
	await collections.scheduleRuns.deleteMany({});
	await Promise.all(
		[
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
			collections.messageEvents,
		].map((collection) => collection.deleteMany({}))
	);
	vi.clearAllMocks();
	flags.generate.mockImplementation(answers);
	flags.enabled = true;
	flags.cap = 20;
	person = await signedIn();
	conversationId = await seedChat(person);
});

describe("making a chat schedule", () => {
	it("works for a person without the /code panel, and never shows the grant", async () => {
		const res = await call(listPOST, "/api/v2/code/schedules", { method: "POST", json: body() });

		expect(res.status).toBe(201);
		expect(res.data.schedule).toMatchObject({
			kind: "chat",
			name: "Weekly news",
			targetLabel: "Chat › Planning",
			enabled: true,
			target: { permissionMode: "ask" },
		});
		expect(res.text).not.toContain("rt");
		expect(res.text).not.toContain("refreshSealed");
	});

	it("is refused, in words, when the person has no background access", async () => {
		await collections.scheduleGrants.deleteMany({});
		const res = await call(listPOST, "/api/v2/code/schedules", { method: "POST", json: body() });

		expect(res.status).toBe(409);
		expect(res.text).toContain("background access");
		expect(res.text).toContain("ask your administrator");
		expect(await collections.schedules.countDocuments({})).toBe(0);
	});

	it("takes Allow from a person on the manual policy as a refusal, and makes no schedule", async () => {
		const res = await call(listPOST, "/api/v2/code/schedules", {
			method: "POST",
			json: body({
				target: {
					mode: "continue",
					conversationId: conversationId.toString(),
					permissionMode: "allow",
				},
			}),
		});
		expect(res.status).toBe(400);
		expect(res.text).toContain("manual");
		expect(await collections.schedules.countDocuments({})).toBe(0);
	});

	it("takes a chat that is not theirs for one that does not exist", async () => {
		const other = await signedIn();
		const theirs = await seedChat(other, "Secret");
		const res = await call(listPOST, "/api/v2/code/schedules", {
			method: "POST",
			json: body({ target: { mode: "continue", conversationId: theirs.toString() } }),
		});
		expect(res.status).toBe(400);
		expect(res.text).toContain("not one of yours");
		expect(res.text).not.toContain("Secret");
	});

	it("counts toward the limit every kind of schedule shares", async () => {
		flags.cap = 1;
		await create();
		const res = await call(listPOST, "/api/v2/code/schedules", {
			method: "POST",
			json: body({ name: "Second" }),
		});
		expect(res.status).toBe(409);
	});

	it("can be made switched off without background access, and refuses to be switched on without it", async () => {
		await collections.scheduleGrants.deleteMany({});
		const id = await create({ enabled: false });
		const on = await call(onePATCH, `/api/v2/code/schedules/${id}`, {
			method: "PATCH",
			params: { id },
			json: { enabled: true },
		});
		expect(on.status).toBe(409);
	});
});

describe("managing one", () => {
	it("lists only the caller's own, and answers another person's id with 404", async () => {
		const id = await create();
		const other = await signedIn();
		const theirsConv = await seedChat(other);
		await create(
			{ name: "Theirs", target: { mode: "continue", conversationId: theirsConv.toString() } },
			other
		);

		const mine = await call(listGET, "/api/v2/code/schedules");
		expect((mine.data.schedules as { name: string }[]).map((x) => x.name)).toEqual(["Weekly news"]);
		const stolen = await call(oneGET, `/api/v2/code/schedules/${id}`, {
			as: other,
			params: { id },
		});
		expect(stolen.status).toBe(404);
		const deleted = await call(oneDELETE, `/api/v2/code/schedules/${id}`, {
			as: other,
			method: "DELETE",
			params: { id },
		});
		expect(deleted.status).toBe(404);
		expect(flags.revoke).not.toHaveBeenCalled();
	});

	it("keeps the grant while it is off, and stops using it (never revoking it: it keeps their sessions signed in) with the last chat schedule", async () => {
		const id = await create();
		const off = await call(onePATCH, `/api/v2/code/schedules/${id}`, {
			method: "PATCH",
			params: { id },
			json: { enabled: false },
		});
		expect(off.status).toBe(200);
		expect(flags.revoke).not.toHaveBeenCalled();
		expect(await hasGrant(person.user._id)).toBe(true);

		const gone = await call(oneDELETE, `/api/v2/code/schedules/${id}`, {
			method: "DELETE",
			params: { id },
		});
		expect(gone.status).toBe(200);
		expect(flags.revoke).not.toHaveBeenCalled();
		expect(await hasGrant(person.user._id)).toBe(true);
		expect(await scheduleGrantUsable(person.user._id)).toBe(false);
		expect(await collections.schedules.countDocuments({})).toBe(0);
	});

	it("runs now: the answer lands in the chat, the history links to it, and the chat reads unread", async () => {
		const id = await create();
		const run = await call(runPOST, `/api/v2/code/schedules/${id}/run`, {
			method: "POST",
			params: { id },
			json: {},
		});
		expect(run.status).toBe(200);
		expect(run.data.run).toMatchObject({
			status: "sent",
			trigger: "manual",
			result: { type: "chat", ids: { conversationId: conversationId.toString() } },
		});

		const runs = await call(runsGET, `/api/v2/code/schedules/${id}/runs`, { params: { id } });
		expect((runs.data.runs as unknown[]).length).toBe(1);

		const list = await call(conversationsGET, "/api/v2/conversations");
		const row = (list.data.conversations as { id: unknown; unread?: boolean }[]).find(
			(c) => String(c.id) === conversationId.toString()
		);
		expect(row?.unread).toBe(true);

		const stored = (await collections.conversations.findOne({ _id: conversationId }))?.messages;
		expect(stored?.at(-1)).toMatchObject({
			from: "assistant",
			content: ANSWER,
			scheduledTurn: true,
		});
		expect(stored?.at(-2)?.from).toBe("user");
		expect(stored?.at(-2)?.content.startsWith("[Scheduled run of")).toBe(true);
	});

	it("runs now: a model that fails leaves a failed run with its message", async () => {
		flags.generate.mockImplementation(async function* () {
			yield* [];
			throw new Error("model exploded");
		});
		const id = await create();
		const run = await call(runPOST, `/api/v2/code/schedules/${id}/run`, {
			method: "POST",
			params: { id },
			json: {},
		});

		expect(run.status).toBe(200);
		expect(run.data.run).toMatchObject({ status: "failed", detail: "model exploded" });
	});

	it("reads the chat when its owner opens it", async () => {
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{ $set: { scheduledUnread: true } }
		);
		const opened = await call(conversationGET, `/api/v2/conversations/${conversationId}`, {
			params: { id: conversationId.toString() },
		});
		expect(opened.status).toBe(200);
		expect(
			(await collections.conversations.findOne({ _id: conversationId }))?.scheduledUnread
		).toBeUndefined();
	});
});

describe("the deployment switch", () => {
	it("answers 404 for everything when scheduled actions are switched off", async () => {
		const id = await create();
		flags.enabled = false;
		expect((await call(listGET, "/api/v2/code/schedules")).status).toBe(404);
		expect((await call(oneGET, `/api/v2/code/schedules/${id}`, { params: { id } })).status).toBe(
			404
		);
	});
});
