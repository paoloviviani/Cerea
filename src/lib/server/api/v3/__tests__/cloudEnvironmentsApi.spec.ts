/* eslint-disable @typescript-eslint/no-explicit-any -- untyped JSON bodies */
/**
 * `/api/v3/cloud-environments` through the real hook and a real Mongo: who gets through, what each
 * refusal is called, and that the old routes and these do the same thing and leave the same trail.
 * The sandbox manager is a stub; `cloud.spec.ts` holds the lifecycle itself.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const state = vi.hoisted(() => ({
	agents: true,
	machines: true,
	gateway: true,
	grant: true,
	perUser: 3,
	runsc: true,
	creating: false,
	/** What the manager answers instead, by `METHOD action`: a status and its code. */
	fail: {} as Record<string, [number, string]>,
	rows: new Map<string, "running" | "stopped">(),
	calls: [] as string[],
	/** The one-time codes the manager was handed, in order. */
	codes: [] as string[],
	/** Set, a create or a start waits here before the manager answers. */
	hold: undefined as Promise<void> | undefined,
	exited: false,
	/** The manager has read its machines back. */
	adopted: true,
	/** It takes connections and never answers. */
	hung: false,
}));

vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => state.agents,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
vi.mock("#lib/server/code/cloud/settings.ts", () => ({
	machinesDeployed: () => state.machines,
	adminAllowsCloudEnvironments: () => true,
	cloudEnvironmentsEnabled: () => state.machines,
	cloudEnvironmentsOffReason: () => (state.machines ? null : "not_deployed"),
	cloudCereaUrl: () => "https://cerea.example.org",
	cloudGatewayUrl: () => (state.gateway ? "https://gateway.example.org/v1" : ""),
	cloudEnvironmentsPerUser: () => state.perUser,
}));
vi.mock("#lib/server/sandbox/cloudBoot.ts", () => ({
	cloudSettings: () => ({
		config: state.machines
			? { mode: "remote", url: "http://manager.test", token: "manager-token-0123456789" }
			: null,
		mode: "remote",
		problems: [],
	}),
	logCloudAtBoot: () => {},
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	hasGrant: async () => state.grant,
	accessTokenFor: async () => ({
		value: "access-token",
		expiresAt: new Date(Date.now() + 600_000),
	}),
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testCaller } = await import("./appCaller.ts");
const { ENROLMENT_TTL_MS } = await import("#lib/server/code/cloud/environments.ts");
const v3 = await import("../../../../../routes/api/v3/cloud-environments/+server.ts");
const v3Start = await import("../../../../../routes/api/v3/cloud-environments/start/+server.ts");
const v3Stop = await import("../../../../../routes/api/v3/cloud-environments/stop/+server.ts");
const old = await import("../../../../../routes/api/v2/code/cloud/+server.ts");
const oldOne = await import("../../../../../routes/api/v2/code/cloud/[id]/+server.ts");
const oldStart = await import("../../../../../routes/api/v2/code/cloud/[id]/start/+server.ts");
const oldStop = await import("../../../../../routes/api/v2/code/cloud/[id]/stop/+server.ts");

const URL_V3 = "/api/v3/cloud-environments";
const URL_V2 = "/api/v2/code/cloud";

function stubManager() {
	vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.origin !== "http://manager.test") return new Response("{}", { status: 500 });
		const owner = new Headers(init?.headers).get("x-sandbox-owner");
		const method = init?.method ?? "GET";
		const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
		if (state.hung) {
			return new Promise<Response>((_, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
			);
		}
		const sent = init?.body ? JSON.parse(String(init.body)) : undefined;
		if (sent?.enrolment) state.codes.push(sent.enrolment.code);
		const view = (id: string) => ({
			exited: state.exited,
			kind: "machine",
			owner,
			id,
			state: state.rows.get(`${owner}/${id}`) ?? "stopped",
			creating: state.creating,
			limits: { memory_mb: 4096, cpus: 2, disk_mb: 10240 },
			usage: { disk_mb: 12 },
			idle_stop_minutes: 60,
			image: { configured_id: "sha256:aaa", running_id: "sha256:bbb", configured_version: "2.0" },
		});
		if (url.pathname === "/v1/health") {
			return json(200, {
				status: "ok",
				machines_detail: { enabled: true, ready: state.adopted, runsc_registered: state.runsc },
			});
		}
		const [, , , id, action] = url.pathname.split("/");
		const what = url.pathname === "/v1/leases" ? "create" : `${method} ${action ?? ""}`.trim();
		if (what !== "GET") state.calls.push(what);
		const failure = state.fail[what];
		if (failure) return json(failure[0], { error: { code: failure[1], message: "x" } });
		if (what === "create" || what === "POST start") await state.hold;
		if (what === "create") {
			const env = JSON.parse(String(init?.body)).environment;
			state.rows.set(`${owner}/${env}`, "running");
			return json(201, view(env));
		}
		if (!id) {
			const own = [...state.rows.keys()].filter((k) => k.startsWith(`${owner}/`));
			return json(200, { machines: own.map((k) => view(k.split("/")[1])) });
		}
		const key = `${owner}/${id}`;
		if (!state.rows.has(key)) return json(404, { error: { code: "no_such_machine" } });
		if (method === "DELETE") {
			state.rows.delete(key);
			return new Response(null, { status: 204 });
		}
		if (action) state.rows.set(key, action === "stop" ? "stopped" : "running");
		return json(200, view(id));
	}) as typeof fetch);
}

type Who = Awaited<ReturnType<typeof testCaller>>;
type Send = Who["app"];

async function person() {
	const who = await testCaller();
	await db().sessions.updateMany({ userId: who.user._id }, { $set: { authTime: new Date() } });
	return who;
}

async function read(response: Response | Promise<Response>) {
	const res = await response;
	const text = await res.text();
	const retryAfter = res.headers.get("retry-after");
	return {
		status: res.status,
		body: (text ? JSON.parse(text) : undefined) as any,
		...(retryAfter ? { retryAfter } : {}),
	};
}

/** The six calls, as `send` (an app, a browser, nobody). */
const api = (send: Send, locals?: Partial<App.Locals>) => {
	const call = (handler: RequestHandler, path: string, method: string, body?: unknown) =>
		read(send(handler, path, { method, locals, ...(body === undefined ? {} : { body }) }));
	return {
		list: () => call(v3.GET, URL_V3, "GET"),
		create: (name?: string) => call(v3.POST, URL_V3, "POST", name === undefined ? {} : { name }),
		rename: (environmentId: string, name: string) =>
			call(v3.PATCH, URL_V3, "PATCH", { environmentId, name }),
		del: (environmentId: string) =>
			call(v3.DELETE, `${URL_V3}?environmentId=${environmentId}`, "DELETE"),
		start: (environmentId: string) =>
			call(v3Start.POST, `${URL_V3}/start`, "POST", { environmentId }),
		stop: (environmentId: string) => call(v3Stop.POST, `${URL_V3}/stop`, "POST", { environmentId }),
	};
};

/** The same actions through the old routes. */
const oldApi = (who: Who) => {
	const call = (
		handler: RequestHandler,
		method: string,
		id?: string,
		action = "",
		body?: unknown
	) =>
		read(
			who.web(handler, `${URL_V2}${id ? `/${id}` : ""}${action}`, {
				method,
				...(id ? { params: { id } } : {}),
				...(body === undefined ? {} : { body }),
			})
		);
	return {
		create: (name?: string) =>
			call(old.POST, "POST", undefined, "", name === undefined ? {} : { name }),
		rename: (id: string, name: string) => call(oldOne.PATCH, "PATCH", id, "", { name }),
		del: (id: string) => call(oldOne.DELETE, "DELETE", id),
		start: (id: string) => call(oldStart.POST, "POST", id, "/start"),
		stop: (id: string) => call(oldStop.POST, "POST", id, "/stop"),
	};
};

const all = (a: ReturnType<typeof api>, id: string) => [
	a.list,
	() => a.create(),
	() => a.rename(id, "x"),
	() => a.del(id),
	() => a.start(id),
	() => a.stop(id),
];

/** A device row as the container's pairing leaves it. */
const pair = (userId: ObjectId, envId: string) => {
	const _id = new ObjectId();
	return db()
		.codeDevices.insertOne({
			_id,
			userId,
			cloudEnvironmentId: new ObjectId(envId),
			machineId: `cloud-${envId}`,
			name: "Cloud environment",
			status: "paired",
			backends: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never)
		.then(() => _id.toHexString());
};

/** Past the window in which stop and delete wait for a create. */
const settled = (id: string) =>
	db().cloudEnvironments.updateOne(
		{ _id: new ObjectId(id) },
		{ $set: { startedAt: new Date(Date.now() - 3_600_000) } }
	);

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	Object.assign(state, {
		agents: true,
		machines: true,
		gateway: true,
		grant: true,
		perUser: 3,
		runsc: true,
		creating: false,
		fail: {},
		hold: undefined,
		exited: false,
		adopted: true,
		hung: false,
	});
	state.rows.clear();
	state.calls.length = 0;
	state.codes.length = 0;
	stubManager();
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all([
		db().cloudEnvironments.deleteMany({}),
		db().cloudEnvTokens.deleteMany({}),
		db().cloudRemovals.deleteMany({}),
		db().codeDevices.deleteMany({}),
		db().codeAudit.deleteMany({}),
	]);
	await cleanupTestData();
});

describe("/api/v3/cloud-environments", () => {
	it("serves an app: create, list with the computer, rename, stop, start, delete", async () => {
		const who = await person();
		const app = api(who.app);
		const created = await app.create("Work");
		expect(created.status).toBe(201);
		const id = created.body.id;
		expect(created.body).toMatchObject({ name: "Work", state: "starting", computerId: null });

		const computerId = await pair(who.user._id, id);
		await settled(id);
		const listed = await app.list();
		expect(listed.status).toBe(200);
		expect(listed.body).toMatchObject({
			enabled: true,
			reason: null,
			limit: 3,
			used: 1,
			gatewayAccess: { available: true, reason: null },
		});
		expect(listed.body.environments[0]).toMatchObject({
			id,
			computerId,
			machine: {
				state: "running",
				diskMb: 12,
				restartImage: { galopinVersion: "2.0", differsFromRunning: true },
			},
		});
		// Nothing of the server's own: machine ids, image ids, the manager, secrets.
		expect(JSON.stringify(listed.body)).not.toMatch(/cloud-|sha256|manager|hash|cenrol/);
		expect(listed.body.environments[0]).not.toHaveProperty("deviceId");

		expect((await app.rename(id, "Home")).body.name).toBe("Home");
		expect((await app.stop(id)).body).toMatchObject({ state: "stopped", stopped: "user" });
		expect((await app.start(id)).body.state).not.toBe("stopped");
		await settled(id);
		expect((await app.del(id)).status).toBe(204);
		expect((await app.list()).body.environments).toEqual([]);
	});

	it("refuses a signed-out caller and an old sign-in", async () => {
		const who = await person();
		const id = (await api(who.web).create()).body.id;
		for (const call of all(api(who.signedOut), id)) {
			expect(await call()).toMatchObject({ status: 401, body: { code: "unauthenticated" } });
		}
		for (const call of all(api(who.app, { authTime: new Date(0) }), id)) {
			expect(await call()).toMatchObject({ status: 401, body: { code: "reauth_required" } });
		}
	});

	it("answers 404 to a user without the right to agents", async () => {
		const who = await person();
		const id = (await api(who.app).create()).body.id;
		state.agents = false;
		for (const call of all(api(who.app), id)) {
			expect(await call()).toMatchObject({ status: 404, body: { code: "not_found" } });
		}
	});

	it("answers 404 for another user's environment, to an administrator too", async () => {
		const owner = await person();
		const other = await person();
		const id = (await api(owner.app).create()).body.id;
		await settled(id);
		state.calls.length = 0;
		for (const caller of [api(other.app), api(other.web, { isAdmin: true })]) {
			expect((await caller.list()).body.environments).toEqual([]);
			for (const call of [
				() => caller.rename(id, "x"),
				() => caller.del(id),
				() => caller.start(id),
				() => caller.stop(id),
			]) {
				expect(await call()).toMatchObject({ status: 404, body: { code: "not_found" } });
			}
		}
		expect(await api(other.app).stop("not-an-id")).toMatchObject({ status: 404 });
		expect(state.calls).toEqual([]);
		expect((await api(owner.app).list()).body.used).toBe(1);
	});

	it("says plainly that the feature is off, and refuses to create or start", async () => {
		const who = await person();
		const app = api(who.app);
		const created = await app.create();
		const id = created.body.id;
		state.machines = false;
		expect(await app.list()).toMatchObject({
			status: 200,
			body: {
				enabled: false,
				reason: "not_deployed",
				gatewayAccess: { available: false, reason: null },
				environments: [{ id, state: "stopped", note: "not_deployed" }],
			},
		});
		for (const call of [() => app.create(), () => app.start(id)]) {
			expect(await call()).toMatchObject({
				status: 409,
				body: {
					code: "cloud_environments_unavailable",
					detail: "Cloud environments are not available here.",
				},
			});
		}
		expect((await app.rename(id, "Kept")).status).toBe(200);
	});

	it("names each refusal", async () => {
		const who = await person();
		const app = api(who.app);
		const refused = (status: number, code: string, reason?: string) => ({
			status,
			body: { code, ...(reason ? { details: { reason } } : {}) },
		});

		expect(await app.create("  ")).toMatchObject({
			status: 400,
			body: { code: "invalid_request", fields: ["body.name"] },
		});
		state.grant = false;
		expect((await app.list()).body.gatewayAccess.reason).toBe("sign_in_again");
		expect(await app.create()).toMatchObject(refused(409, "conflict", "sign_in_again"));
		state.grant = true;
		state.gateway = false;
		const unset = await app.create();
		expect(unset).toMatchObject(refused(409, "cloud_environments_unavailable"));
		expect(unset).not.toHaveProperty("retryAfter");
		state.gateway = true;
		state.runsc = false;
		expect(await app.create()).toMatchObject(refused(503, "unavailable", "host_unsafe"));
		state.runsc = true;
		state.fail = { create: [429, "quota_exceeded"] };
		expect(await app.create()).toMatchObject(refused(503, "unavailable", "capacity"));
		state.fail = { create: [403, "machines_disabled"] };
		expect(await app.create()).toMatchObject(refused(409, "cloud_environments_unavailable"));
		state.fail = {};

		const created = await app.create();
		const id = created.body.id;
		state.creating = true;
		expect(await app.stop(id)).toMatchObject(refused(409, "conflict", "environment_busy"));
		expect(await app.del(id)).toMatchObject(refused(409, "conflict", "environment_busy"));
		state.creating = false;
		await settled(id);
		state.fail = { "POST start": [409, "disk_full"] };
		expect(await app.start(id)).toMatchObject(refused(409, "conflict", "disk_full"));
		state.fail = { "POST stop": [500, "docker_error"] };
		expect(await app.stop(id)).toMatchObject({
			status: 502,
			body: {
				code: "upstream_error",
				detail: "The server that hosts cloud environments could not do that. Try again.",
			},
		});
		state.fail = { DELETE: [500, "docker_error"] };
		expect(await app.del(id)).toMatchObject(refused(502, "upstream_error"));
		expect((await app.list()).body.environments[0]).toMatchObject({ state: "failed" });
		vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
		expect(await app.stop(id)).toMatchObject(refused(503, "unavailable", "host_unavailable"));
		stubManager();
		state.fail = {};

		state.perUser = 1;
		expect(await app.create()).toMatchObject({
			status: 409,
			body: {
				code: "limit_reached",
				detail: "You have 1 of 1 cloud environments: delete one to make another.",
			},
		});
	});

	it("does what the old routes do, and writes the same audit rows", async () => {
		const run = async (who: Who, calls: ReturnType<typeof oldApi>, idOf: (body: any) => string) => {
			const outcomes: unknown[] = [];
			const note = async (status: number) => {
				const row = await db().cloudEnvironments.findOne({ userId: who.user._id });
				outcomes.push({
					ok: status < 300,
					row: row && [row.name, row.status],
					at: [...state.calls],
				});
				state.calls.length = 0;
			};
			const created = await calls.create("Work");
			const id = idOf(created.body);
			await note(created.status);
			await settled(id);
			for (const step of [
				() => calls.rename(id, "Home"),
				() => calls.stop(id),
				() => calls.start(id),
			]) {
				await note((await step()).status);
				await settled(id);
			}
			state.fail = { create: [500, "docker_error"] };
			await note((await calls.create("Broken")).status);
			state.fail = {};
			state.calls.length = 0;
			await note((await calls.del(id)).status);
			const audit = await db().codeAudit.find({ userId: who.user._id }).sort({ _id: 1 }).toArray();
			return {
				outcomes,
				audit: audit.map(({ _id, userId: _user, at: _at, ...row }) => row),
			};
		};

		const first = await person();
		const second = await person();
		const before = await run(first, oldApi(first), (body) => body.environment.id);
		const after = await run(second, api(second.web), (body) => body.id);
		expect(before.audit.map((row) => [row.action, row.outcome])).toEqual([
			["cloud.create", "ok"],
			["cloud.rename", "ok"],
			["cloud.stop", "ok"],
			["cloud.start", "ok"],
			["cloud.create", "failed"],
			["cloud.delete", "ok"],
		]);
		expect(after).toEqual(before);
	});

	/** Settled, stopped by the user, then ready to be asked to start. */
	const stopped = async (app: ReturnType<typeof api>) => {
		const id = (await app.create()).body.id as string;
		await settled(id);
		expect((await app.stop(id)).status).toBe(200);
		state.calls.length = 0;
		return id;
	};
	const rowOf = (id: string) => db().cloudEnvironments.findOne({ _id: new ObjectId(id) });
	/** Holds the manager's next answer to a create or a start. */
	const holdManager = () => {
		let release = () => {};
		state.hold = new Promise<void>((resolve) => (release = resolve));
		return () => {
			state.hold = undefined;
			release();
		};
	};
	const reached = (call: string) => vi.waitFor(() => expect(state.calls).toContain(call));

	it("deletes when hosted environments are no longer deployed", async () => {
		const who = await person();
		const ids = [(await api(who.app).create()).body.id, (await api(who.app).create()).body.id];
		state.machines = false;
		expect((await api(who.app).del(ids[0])).status).toBe(204);
		expect((await oldApi(who).del(ids[1])).status).toBe(200);
		expect(await db().cloudEnvironments.countDocuments({})).toBe(0);
		// kept for the day a manager is configured again
		expect(await db().cloudRemovals.countDocuments({})).toBe(2);
		expect(await db().codeAudit.countDocuments({ action: "cloud.delete", outcome: "ok" })).toBe(2);
	});

	it("does not replace the code a container holds: no start during a create or a start", async () => {
		const who = await person();
		const app = api(who.app);
		let release = holdManager();
		const creating = app.create();
		await reached("create");
		const made = (await db().cloudEnvironments.findOne({}))?._id.toHexString() ?? "";
		const early = await app.start(made);
		expect(early).toMatchObject({
			status: 409,
			body: { code: "conflict", details: { reason: "environment_busy" } },
		});
		expect(early.body.detail).not.toContain("created");
		release();
		expect((await creating).status).toBe(201);
		expect((await app.start(made)).status).toBe(409);
		expect(state.codes).toHaveLength(1);

		await settled(made);
		await app.stop(made);
		// The container before it ended by itself, which the manager says until the new one runs.
		state.exited = true;
		state.calls.length = 0;
		release = holdManager();
		const first = app.start(made);
		await reached("POST start");
		expect((await app.start(made)).status).toBe(409);
		release();
		expect((await first).status).toBe(200);
		expect(state.codes).toHaveLength(2);
	});

	it("lets only one of two starts at once through", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		state.codes.length = 0;
		const both = await Promise.all([app.start(id), app.start(id)]);
		expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(state.codes).toHaveLength(1);
		expect((await rowOf(id))?.status).toBe("running");
	});

	it("puts the row back when the manager refuses a start", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		const before = await rowOf(id);
		state.fail = { "POST start": [409, "disk_full"] };
		expect((await app.start(id)).status).toBe(409);
		const after = await rowOf(id);
		expect(after).toMatchObject({
			status: "stopped",
			startedAt: before?.startedAt,
			enrolment: before?.enrolment,
		});
	});

	it("says nothing of the server's insides in a failure", async () => {
		const who = await person();
		const app = api(who.app);
		const inside = /sandbox|manager|container|docker|runsc|volume|galopin/i;
		const id = await stopped(app);

		state.fail = { "POST start": [409, "busy"] };
		const busy = await app.start(id);
		expect(busy).toMatchObject({
			status: 409,
			body: { code: "conflict", details: { reason: "environment_busy" } },
		});
		expect(busy.body.detail).not.toContain("created");
		expect((await oldApi(who).start(id)).body.error.message).toBe(busy.body.detail);

		state.fail = { "POST start": [503, "starting"] };
		const starting = await app.start(id);
		expect(starting).toMatchObject({
			status: 503,
			body: { code: "unavailable", details: { reason: "host_unavailable" } },
		});

		const bodies = [busy.body, starting.body];
		for (const fail of [
			{ "POST start": [500, "docker_error"] },
			{ "POST start": [429, "quota_exceeded"] },
			{ "POST start": [503, "network_not_isolated"] },
		] as Record<string, [number, string]>[]) {
			state.fail = fail;
			bodies.push((await app.start(id)).body);
		}
		state.fail = {};
		state.runsc = false;
		bodies.push((await app.create()).body);
		state.runsc = true;
		state.fail = { DELETE: [500, "docker_error"] };
		bodies.push((await app.del(id)).body);
		const listed = (await app.list()).body;
		expect(listed.environments[0].error).toEqual(expect.any(String));
		bodies.push(listed.environments[0].error);
		vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));
		bodies.push((await app.create()).body);
		for (const body of bodies) {
			const text = typeof body === "string" ? body : `${body.detail} ${body.details?.reason}`;
			expect(text).not.toMatch(inside);
		}
	});

	it("keeps the web interface's own sentences for its users", async () => {
		const who = await person();
		const id = await stopped(api(who.app));
		const start = () =>
			read(
				who.web(v3Start.POST, `${URL_V3}/start`, {
					method: "POST",
					body: { environmentId: id },
				})
			);
		state.fail = { "POST start": [500, "docker_error"] };
		const inOldWords = (await oldApi(who).start(id)).body.error.message;
		expect((await start()).body.detail).toBe(inOldWords);
		expect((await api(who.app).start(id)).body.detail).not.toBe(inOldWords);

		state.fail = { DELETE: [500, "docker_error"] };
		await api(who.app).del(id);
		const listed = await read(who.web(v3.GET, URL_V3, { method: "GET" }));
		const row = await db().cloudEnvironments.findOne({ _id: new ObjectId(id) });
		expect(row?.lastError).toEqual(expect.any(String));
		expect(listed.body.environments[0].error).toBe(row?.lastError);
	});

	it("reads the live state after a rename", async () => {
		const who = await person();
		const app = api(who.app);
		const id = (await app.create()).body.id;
		await settled(id);
		for (const key of state.rows.keys()) state.rows.set(key, "stopped");
		expect((await app.rename(id, "Home")).body).toMatchObject({
			name: "Home",
			state: "stopped",
			stopped: "idle",
		});
	});

	it("says whether the host answered, without waiting long for one that hangs", async () => {
		const who = await person();
		const app = api(who.app);
		await app.create();
		expect((await app.list()).body.hostAvailable).toBe(true);
		state.adopted = false;
		expect((await app.list()).body.hostAvailable).toBe(false);
		state.adopted = true;
		state.hung = true;
		const asked = Date.now();
		const listed = await app.list();
		expect(Date.now() - asked).toBeLessThan(10_000);
		expect(listed.body).toMatchObject({ hostAvailable: false, used: 1 });
		state.hung = false;
		state.machines = false;
		expect((await app.list()).body.hostAvailable).toBe(false);
	}, 45_000);

	it("says plainly that there is nothing to stop on when no manager is deployed", async () => {
		const who = await person();
		const app = api(who.app);
		const id = (await app.create()).body.id;
		await settled(id);
		state.machines = false;
		expect(await app.stop(id)).toMatchObject({
			status: 409,
			body: { code: "cloud_environments_unavailable" },
		});
		expect(await oldApi(who).stop(id)).toMatchObject({
			status: 404,
			body: { error: { code: "not_available" } },
		});
	});

	it("calls a busy manager unavailable", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		state.fail = { "POST start": [503, "busy"], "POST stop": [503, "busy"] };
		for (const call of [() => app.start(id), () => app.stop(id)]) {
			expect(await call()).toMatchObject({
				status: 503,
				body: { code: "unavailable", details: { reason: "host_unavailable" } },
			});
		}
	});

	// Cerea stopped in the middle of a start: the row still says it is on its way up, and the
	// manager still says the container before it ended.
	it("shows an exited environment with a start in flight as starting, and keeps it on delete", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		state.exited = true;
		await db().cloudEnvironments.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { status: "creating", startedAt: new Date(Date.now() - ENROLMENT_TTL_MS - 1000) } }
		);
		expect((await app.list()).body.environments).toMatchObject([
			{ state: "starting", creating: true, stopped: null },
		]);
		state.calls.length = 0;
		expect((await app.del(id)).status).toBe(409);
		expect(state.calls).toEqual([]);
		const row = await db().cloudEnvironments.findOne({});
		expect(row?.credential?.revokedAt).toBeUndefined();
	});

	it("will not start an environment that has lost its access", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		state.fail = { DELETE: [500, "docker_error"] };
		expect((await app.del(id)).status).toBe(502);
		state.fail = {};
		state.calls.length = 0;
		const refused = await app.start(id);
		expect(refused).toMatchObject({
			status: 409,
			body: { code: "conflict", details: { reason: "delete_pending" } },
		});
		expect(refused.body.detail).toContain("Delete it again");
		expect((await oldApi(who).start(id)).body.error.code).toBe("delete_pending");
		expect(state.calls).toEqual([]);
		expect((await app.del(id)).status).toBe(204);
	});

	it("says when the machine is gone, once the manager has read its machines", async () => {
		const who = await person();
		const app = api(who.app);
		const id = await stopped(app);
		state.rows.clear();
		state.adopted = false;
		for (const call of [() => app.start(id), () => app.stop(id)]) {
			expect(await call()).toMatchObject({ status: 503, body: { code: "unavailable" } });
		}
		state.adopted = true;
		for (const call of [() => app.start(id), () => app.stop(id)]) {
			const gone = await call();
			expect(gone).toMatchObject({ status: 410, body: { code: "gone" } });
			expect(gone.body.detail).toContain("Delete it");
		}
		expect(await oldApi(who).stop(id)).toMatchObject({
			status: 410,
			body: { error: { code: "machine_gone" } },
		});
		expect((await app.del(id)).status).toBe(204);
	});
});
