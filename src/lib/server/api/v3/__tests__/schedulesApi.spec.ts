/**
 * `/api/v3/schedules` through the real request hook: who may call it, what it answers, and that
 * it does what the web's old routes do. Chat turns are scripted; the agent's computer is the
 * shared fake on a real socket.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { WebSocketServer } from "ws";
import type { RequestHandler } from "@sveltejs/kit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduleItem, ScheduleRunItem } from "#lib/api/v3/schedules.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";

const flags = vi.hoisted(() => ({
	agents: true,
	enabled: true,
	gateway: false,
	cap: 20,
	generate: vi.fn(),
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeSchedulesEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.agents,
}));
vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => flags.enabled,
	maxSchedulesPerUser: () => flags.cap,
}));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => flags.gateway,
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

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
await import("#lib/server/code/scheduleAgentExecutor.ts");
await import("#lib/server/schedules/chatScheduleExecutor.ts");
const { hasGrant, saveGrant, scheduleGrantUsable } =
	await import("#lib/server/schedules/grants.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");
const root = await import("../../../../../routes/api/v3/schedules/+server.ts");
const detail = await import("../../../../../routes/api/v3/schedules/detail/+server.ts");
const run = await import("../../../../../routes/api/v3/schedules/run/+server.ts");
const runs = await import("../../../../../routes/api/v3/schedules/runs/+server.ts");
const preview = await import("../../../../../routes/api/v3/schedules/preview/+server.ts");
const access = await import("../../../../../routes/api/v3/schedules/access/+server.ts");
const old = await import("../../../../../routes/api/v2/code/schedules/+server.ts");
const oldOne = await import("../../../../../routes/api/v2/code/schedules/[id]/+server.ts");
const oldRun = await import("../../../../../routes/api/v2/code/schedules/[id]/run/+server.ts");
const oldGrant = await import("../../../../../routes/api/v2/user/schedule-grant/+server.ts");
const devices = await import("../../../../../routes/api/v2/code/devices/+server.ts");

type User = Awaited<ReturnType<typeof twoUsers>>["owner"];
type Machine = InstanceType<typeof FakeMachine>;

const DAY = 24 * 3600 * 1000;
let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let owner: User;
let stranger: User;
let chatId: string;
const machines: Machine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => acceptMachineConnection(ws, req, principal, "t"));
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

/** A web sign-in is recent only with an `authTime`. */
async function recent(user: User, ageMs = 1000) {
	await db().sessions.updateOne(
		{ sessionId: user.session.sessionId },
		{ $set: { authTime: new Date(Date.now() - ageMs) } }
	);
}

async function token(user: User, ageMs = 1000) {
	// Bounded: made without a background grant, so no gateway is asked.
	const tokens = await signIn(user.user._id, {
		authTime: new Date(Date.now() - ageMs),
		boundUntil: new Date(Date.now() + 3_600_000),
	});
	return { token: tokens.accessToken };
}

beforeEach(async () => {
	Object.assign(flags, { agents: true, enabled: true, gateway: false, cap: 20 });
	flags.generate.mockImplementation(async function* () {
		yield { type: MessageUpdateType.Stream, token: "News." };
		yield { type: MessageUpdateType.FinalAnswer, text: "News.", interrupted: false };
	});
	({ owner, stranger } = await twoUsers());
	await recent(owner);
	await recent(stranger);
	// A turn needs real message ids.
	const rootId = randomUUID();
	chatId = (
		await conversationOf(owner, {
			title: "Planning",
			rootMessageId: rootId,
			messages: [{ id: rootId, from: "system", content: "", ancestors: [], children: [] }],
		})
	).toString();
});

afterEach(async () => {
	machines.splice(0).forEach((machine) => machine.close());
	await Promise.all(
		[
			db().schedules,
			db().scheduleRuns,
			db().scheduleGrants,
			db().codeAudit,
			db().codeDevices,
			db().generations,
			db().generationEvents,
			db().turnStates,
		].map((collection) => collection.deleteMany({}))
	);
	await cleanupTestData();
});

/** A confirmed computer of the owner's, with one workspace. */
async function computer() {
	principal = {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "build box",
	};
	const machine = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
	machines.push(machine);
	const { deviceId } = await machine.hello();
	await testRequest(devices.PATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${deviceId}`,
		headers: { "content-type": "application/json", cookie: owner.cookie },
		body: JSON.stringify({ action: "confirm" }),
	});
	await machine.waitForPaired();
	machine.model.workspaces.push({
		id: "ws1",
		name: "repo",
		path: "/work/repo",
		createdAt: new Date().toISOString(),
		isGitRepo: true,
	});
	return deviceId;
}

const daily = { type: "daily", daily: { at: "02:00" } };

const chatBody = (over: Record<string, unknown> = {}) => ({
	name: "News",
	target: { kind: "chat", chat: { mode: "continue", conversationId: chatId } },
	prompt: "summarise the news",
	recurrence: daily,
	timezone: "Europe/Rome",
	...over,
});

const agentBody = (computerId: string, over: Record<string, unknown> = {}) => ({
	name: "Nightly",
	target: {
		kind: "agent",
		agent: {
			computerId,
			workspaceId: "ws1",
			sessionMode: "new",
			modeId: "build",
			permissionMode: "ask",
		},
	},
	prompt: "run the suite",
	recurrence: daily,
	timezone: "Europe/Rome",
	...over,
});

const web = () => ({ cookie: owner.cookie });

async function create(body: object = chatBody(), as: Parameters<typeof call>[1] = web()) {
	const res = await call(root.POST, as, { body });
	expect(res.status, JSON.stringify(res.body)).toBe(201);
	return res.body as ScheduleItem & { id: string };
}

/** Every call, for a schedule `id`; `open` marks those an old sign-in may make. */
const calls = (id: string) => [
	{ name: "list", handler: root.GET, options: {} },
	{ name: "detail", handler: detail.GET, options: { query: `scheduleId=${id}` }, byId: true },
	{ name: "create", handler: root.POST, options: { body: chatBody() } },
	{
		name: "update",
		handler: root.PATCH,
		options: { body: { scheduleId: id, name: "x" } },
		byId: true,
	},
	{ name: "delete", handler: root.DELETE, options: { query: `scheduleId=${id}` }, byId: true },
	{ name: "run", handler: run.POST, options: { body: { scheduleId: id } }, byId: true },
	{ name: "runs", handler: runs.GET, options: { query: `scheduleId=${id}` }, byId: true },
	{
		name: "preview",
		handler: preview.POST,
		options: { body: { recurrence: daily, timezone: "UTC" } },
	},
	{ name: "access", handler: access.GET, options: {}, open: true },
	{ name: "stop access", handler: access.DELETE, options: {}, open: true },
];

describe("who may call it", () => {
	it("refuses a caller who is not signed in", async () => {
		for (const { name, handler, options } of calls("a".repeat(24))) {
			const res = await call(handler, "signedOut", options);
			expect([res.status, res.body.code], name).toEqual([401, "unauthenticated"]);
		}
	});

	it("asks an old sign-in to sign in again, app or web, except to read background access", async () => {
		const { id } = await create();
		const stale = await token(owner, 8 * DAY);
		await recent(owner, 8 * DAY);
		for (const as of [stale, web()]) {
			for (const { name, handler, options, open } of calls(id)) {
				if (open) continue;
				const res = await call(handler, as, options);
				expect([res.status, res.body.code], name).toEqual([401, "reauth_required"]);
			}
			expect((await call(access.GET, as)).status).toBe(200);
		}
		expect((await call(access.DELETE, web())).status).toBe(200);
		expect(await db().schedules.countDocuments({ name: "News" })).toBe(1);
		expect(await db().scheduleRuns.countDocuments({})).toBe(0);
	});

	it("answers another user's id, an administrator's included, as none", async () => {
		const { id } = await create();
		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		for (const as of [{ cookie: stranger.cookie }, await token(stranger)]) {
			for (const { name, handler, options, byId } of calls(id)) {
				if (!byId) continue;
				const res = await call(handler, as, options);
				expect([res.status, res.body.code], name).toEqual([404, "not_found"]);
			}
			expect((await call(root.GET, as)).body.items).toEqual([]);
		}
		expect((await db().schedules.findOne({}))?.name).toBe("News");
		expect(await db().scheduleRuns.countDocuments({})).toBe(0);
	});

	it("is not there while scheduled actions are off, but background access is", async () => {
		flags.enabled = false;
		for (const { name, handler, options, open } of calls("a".repeat(24))) {
			const res = await call(handler, web(), options);
			expect(res.status, name).toBe(open ? 200 : 404);
		}
	});

	it("shows and makes only chat schedules for a user without agents", async () => {
		const computerId = await computer();
		const agent = await create(agentBody(computerId));
		await create();
		flags.agents = false;

		const list = await call(root.GET, web());
		expect(list.body.items.map((s: ScheduleItem) => s.name)).toEqual(["News"]);
		for (const { name, handler, options, byId } of calls(agent.id)) {
			if (!byId) continue;
			expect((await call(handler, web(), options)).status, name).toBe(404);
		}
		const refused = await call(root.POST, web(), { body: agentBody(computerId) });
		expect([refused.status, refused.body.code]).toEqual([404, "not_found"]);
		expect(await db().schedules.countDocuments({ kind: "agent" })).toBe(1);
	});
});

describe("an app", () => {
	it("makes, reads, changes, runs and deletes a chat schedule", async () => {
		const app = await token(owner);
		const made = await create(chatBody(), app);
		expect(made).toMatchObject({
			name: "News",
			target: {
				kind: "chat",
				chat: { mode: "continue", conversationId: chatId, permissionMode: "ask" },
			},
			targetLabel: "Chat › Planning",
			recurrence: daily,
			enabled: true,
			firedCount: 0,
		});
		expect(made.nextRunAt).toMatch(/^\d{4}-\d\d-\d\dT/);
		const one = await call(detail.GET, app, { query: `scheduleId=${made.id}` });
		expect(one.body).toEqual(made);
		expect((await call(root.GET, app)).body).toEqual({ items: [made], maxSchedules: 20 });

		const ran = await call(run.POST, app, { body: { scheduleId: made.id } });
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(ran.body).toMatchObject({
			scheduleId: made.id,
			status: "sent",
			trigger: "manual",
			result: { kind: "chat", label: "Planning", chat: { conversationId: chatId } },
		});

		const gone = await call(root.DELETE, app, { query: `scheduleId=${made.id}` });
		expect(gone.status).toBe(204);
		expect(await db().schedules.countDocuments({})).toBe(0);
	});

	it("reads an agent schedule in the public names", async () => {
		const computerId = await computer();
		const made = await create(agentBody(computerId), await token(owner));
		expect(made.target).toEqual({
			kind: "agent",
			agent: {
				computerId,
				workspaceId: "ws1",
				sessionMode: "new",
				modeId: "build",
				permissionMode: "ask",
				names: { computer: "build box", workspace: "repo" },
			},
		});
		const ran = await call(run.POST, web(), { body: { scheduleId: made.id } });
		expect(ran.body.result).toMatchObject({
			kind: "agent",
			agent: { computerId, workspaceId: "ws1" },
		});
		expect(ran.body.result.agent.agentId).toBeTruthy();
	});

	it("may read background access but not stop it", async () => {
		await create();
		const app = await token(owner);
		expect((await call(access.GET, app)).body).toEqual({
			required: false,
			granted: false,
			active: false,
			chatSchedules: 1,
		});
		const refused = await call(access.DELETE, app);
		expect([refused.status, refused.body.code]).toEqual([403, "forbidden"]);
		// Its own sign-in still works, and the schedule is still on.
		expect((await call(root.GET, app)).body.items[0].enabled).toBe(true);
	});
});

describe("changing one", () => {
	const patch = (scheduleId: string, change: object) =>
		call(root.PATCH, web(), { body: { scheduleId, ...change } });

	it("changes only what is sent, and clears the limit only with null", async () => {
		const made = await create(chatBody({ maxOccurrences: 5 }));
		const renamed = await patch(made.id, { name: "Daily news" });
		expect(renamed.body).toMatchObject({
			name: "Daily news",
			maxOccurrences: 5,
			prompt: made.prompt,
			timezone: "Europe/Rome",
			recurrence: daily,
			target: made.target,
			nextRunAt: made.nextRunAt,
		});
		const cleared = await patch(made.id, { maxOccurrences: null });
		expect(cleared.body).not.toHaveProperty("maxOccurrences");
		expect(cleared.body.name).toBe("Daily news");

		for (const maxOccurrences of [0, 100_001]) {
			const res = await patch(made.id, { maxOccurrences });
			expect([res.status, res.body.fields]).toEqual([400, ["body.maxOccurrences"]]);
		}

		const nulled = await patch(made.id, { name: null });
		expect([nulled.status, nulled.body.fields]).toEqual([400, ["body.name"]]);

		const hourly = await patch(made.id, { recurrence: { type: "hours", hours: { every: 3 } } });
		expect(hourly.body.recurrence).toEqual({ type: "hours", hours: { every: 3 } });
		expect(hourly.body.target).toEqual(made.target);
	});

	it("keeps what a chat runs on, and will not change it", async () => {
		const computerId = await computer();
		const made = await create();
		const res = await patch(made.id, { target: agentBody(computerId).target });
		expect([res.status, res.body.fields]).toEqual([400, ["body.target.kind"]]);
		expect((await db().schedules.findOne({}))?.kind).toBe("chat");
	});

	it("answers the schedule's own sentences as the detail of a refusal", async () => {
		const refusals: Array<[object, string]> = [
			[{ name: " " }, "Give the schedule a name."],
			[{ prompt: "x".repeat(8001) }, "The prompt can be at most 8000 characters."],
			[{ timezone: "Nowhere/Else" }, "That is not a known timezone."],
			[{ recurrence: { type: "daily" } }, "Choose how often this runs."],
			[{ recurrence: { type: "yearly" } }, "Choose how often this runs."],
			[
				{ target: { kind: "chat" } },
				"Choose a chat to continue, or a model for a new chat each time.",
			],
		];
		const made = await create();
		for (const [change, sentence] of refusals) {
			const res = await patch(made.id, change);
			expect([res.status, res.body.code, res.body.detail]).toEqual([
				400,
				"invalid_request",
				sentence,
			]);
		}
	});

	it("says when the limit is reached, and when background access is missing", async () => {
		flags.cap = 1;
		await create();
		const full = await call(root.POST, web(), { body: chatBody() });
		expect([full.status, full.body.code]).toEqual([409, "limit_reached"]);

		flags.cap = 20;
		flags.gateway = true;
		const without = await call(root.POST, web(), { body: chatBody() });
		expect([without.status, without.body.code]).toEqual([409, "conflict"]);
		expect(without.body.detail).toContain("background access");
	});
});

describe("preview and history", () => {
	it("gives the next three runs, or why the timetable is refused", async () => {
		const ok = await call(preview.POST, web(), { body: { recurrence: daily, timezone: "UTC" } });
		expect(ok.body.description).toBe("Every day at 02:00");
		expect(ok.body.next).toHaveLength(3);
		const often = await call(preview.POST, web(), {
			body: { recurrence: { type: "cron", cron: { expr: "* * * * *" } }, timezone: "UTC" },
		});
		expect([often.status, often.body.code]).toEqual([400, "invalid_request"]);
		expect(often.body.detail).toContain("15 minutes");
	});

	it("pages the runs, newest first, without repeating or losing one", async () => {
		const made = await create();
		const scheduleId = new ObjectId(made.id);
		const at = new Date("2026-03-01T00:00:00Z");
		const row = (minute: number) => ({
			_id: new ObjectId(),
			scheduleId,
			userId: owner.user._id,
			kind: "chat" as const,
			scheduledFor: at,
			firedAt: new Date(at.getTime() + minute * 60_000),
			status: "sent" as const,
			trigger: "schedule" as const,
			scheduleName: "News",
		});
		// Two share an instant, across a page boundary.
		const rows = [row(3), row(2), row(2), row(1), row(0)];
		await db().scheduleRuns.insertMany(rows);
		const seen: string[] = [];
		let cursor = "";
		for (;;) {
			const page = await call(runs.GET, web(), {
				query: `scheduleId=${made.id}&limit=2${cursor && `&cursor=${cursor}`}`,
			});
			expect(page.status).toBe(200);
			seen.push(...page.body.items.map((r: ScheduleRunItem) => r.id));
			if (!page.body.nextCursor) break;
			cursor = page.body.nextCursor;
		}
		const expected = [...rows]
			.sort((a, b) => +b.firedAt - +a.firedAt || (a._id < b._id ? 1 : -1))
			.map((r) => r._id.toString());
		expect(seen).toEqual(expected);

		const other = await create();
		const wrong = await call(runs.GET, web(), {
			query: `scheduleId=${other.id}&cursor=${cursor}`,
		});
		expect([wrong.status, wrong.body.code]).toEqual([400, "invalid_cursor"]);
	});
});

describe("the old routes and these", () => {
	async function viaOld(
		handler: RequestHandler,
		method: string,
		path: string,
		options: { json?: unknown; params?: Record<string, string> } = {}
	) {
		const res = await testRequest(handler, {
			method,
			path,
			headers: { "content-type": "application/json", cookie: owner.cookie },
			...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
			...(options.params ? { params: options.params } : {}),
		});
		expect(res.status, `${method} ${path}`).toBeLessThan(300);
		return superjson.parse<{ schedule: { id: string } }>(await res.text());
	}

	/** A stored row without what differs from one call to the next. */
	async function stored(id: string) {
		const row = await db().schedules.findOne({ _id: new ObjectId(id) });
		if (!row) return null;
		const differs = ["_id", "createdAt", "updatedAt", "anchorAt", "lastRunAt"];
		return Object.fromEntries(Object.entries(row).filter(([key]) => !differs.includes(key)));
	}

	const outcomes = async (id: string) =>
		(
			await db()
				.scheduleRuns.find({ scheduleId: new ObjectId(id) })
				.toArray()
		).map(({ status, trigger, result }) => ({ status, trigger, type: result?.type }));

	const audit = async () => (await db().codeAudit.find({}).toArray()).map((row) => row.action);

	it("make, change, run and delete an agent schedule alike, with the same audit rows", async () => {
		const computerId = await computer();
		const flat = {
			name: "Nightly",
			prompt: "run the suite",
			recurrence: { type: "daily", at: "02:00" },
			timezone: "Europe/Rome",
			target: {
				deviceId: computerId,
				workspaceId: "ws1",
				sessionMode: "new",
				modeId: "build",
				permissionMode: "ask",
			},
		};
		const before = await audit();

		const theirs = (await viaOld(old.POST, "POST", "/api/v2/code/schedules", { json: flat }))
			.schedule.id;
		const mine = (await create(agentBody(computerId))).id;
		expect(await stored(mine)).toEqual(await stored(theirs));

		const at = (id: string) => ({ params: { id } });
		await viaOld(oldOne.PATCH, "PATCH", `/api/v2/code/schedules/${theirs}`, {
			...at(theirs),
			json: { prompt: "run it all", maxOccurrences: 2 },
		});
		await call(root.PATCH, web(), {
			body: { scheduleId: mine, prompt: "run it all", maxOccurrences: 2 },
		});
		expect(await stored(mine)).toEqual(await stored(theirs));

		await viaOld(oldRun.POST, "POST", `/api/v2/code/schedules/${theirs}/run`, at(theirs));
		await call(run.POST, web(), { body: { scheduleId: mine } });
		expect(await outcomes(mine)).toEqual(await outcomes(theirs));

		await viaOld(oldOne.DELETE, "DELETE", `/api/v2/code/schedules/${theirs}`, at(theirs));
		await call(root.DELETE, web(), { query: `scheduleId=${mine}` });
		expect(await db().schedules.countDocuments({})).toBe(0);
		// Neither leaves an audit row of its own.
		expect(await audit()).toEqual(before);
	});

	it("stop background access alike", async () => {
		flags.gateway = true;
		const outcome = async (stop: () => Promise<unknown>) => {
			await db().schedules.deleteMany({});
			await db().scheduleGrants.deleteMany({});
			await saveGrant(owner.user._id, {
				refresh_token: "rt",
				access_token: "at",
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			} as never);
			const { id } = await create();
			const generation = (await db().scheduleGrants.findOne({}))?.generation;
			await stop();
			const now = (await db().scheduleGrants.findOne({}))?.generation;
			return {
				schedule: await stored(id),
				granted: await hasGrant(owner.user._id),
				active: await scheduleGrantUsable(owner.user._id),
				newGeneration: generation !== now,
				audit: await audit(),
			};
		};
		const theirs = await outcome(() =>
			viaOld(oldGrant.DELETE, "DELETE", "/api/v2/user/schedule-grant")
		);
		const mine = await outcome(async () => {
			expect((await call(access.DELETE, web())).body).toEqual({ disabled: 1 });
		});
		expect(mine).toEqual(theirs);
		expect(theirs).toMatchObject({ schedule: { enabled: false }, active: false });
	});
});
