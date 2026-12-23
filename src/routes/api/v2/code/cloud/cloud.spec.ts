/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- a spec over untyped JSON bodies and rows it has just inserted */
/**
 * Cloud environments (ADR 0130), through the real `handle` hook and a real Mongo: the signed-in
 * API is keyed by the session's user alone, the three sessionless calls a container makes
 * authenticate by their own secret, and the one-time code is single-use, short-lived and bound.
 *
 * The sandbox manager is a stub that behaves like the real one (machines keyed by the owner header
 * and the environment id); the user's background grant is stubbed at `accessTokenFor`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";

const state = vi.hoisted(() => ({
	machines: "true",
	perUser: 3,
	adminSwitch: undefined as string | undefined,
	grant: true,
	accessToken: "idp-access-token-1",
	/** Set by the dual-key specs: the re-key only runs on a gateway preset. */
	gateway: false,
	manager: {
		/** keyed "owner/environment id", like the real manager's table */
		machines: new Map<string, { state: "running" | "stopped"; exited?: boolean }>(),
		/** Whether the stub refuses past the per-user limit as the real manager does (off: Cerea's own guard is what is tested). */
		enforcePerUser: false,
		/** The manager's own per-user limit, which can differ from Cerea's setting (the operator set them apart). */
		limit: 3,
		calls: [] as { method: string; path: string; owner: string | null; body: unknown }[],
		runsc: true,
		failCreate: false,
		/** The machine is made, and the answer is lost. */
		loseCreate: false,
		onLostCreate: undefined as ((code: string) => Promise<unknown>) | undefined,
		/** Set, a create waits here; the machine is listed as stopped meanwhile, as the real manager does. */
		holdCreate: undefined as Promise<void> | undefined,
		/** The manager still holds the machine as being created: it refuses stop and delete itself. */
		creating: false,
		/** The delete call fails: with an error, or with the 404 of a manager still reading its machines. */
		failDelete: undefined as "error" | "not_ready" | "adopting" | undefined,
		/** Whether the machine view says so (a manager from 0.72); off, only the refusal tells. */
		reportCreating: false,
	},
}));

// The deployment's switches and addresses, as `settings.ts` reads them (that module has its own spec).
vi.mock("#lib/server/code/cloud/settings.ts", () => ({
	machinesDeployed: () => state.machines === "true",
	adminAllowsCloudEnvironments: () => state.adminSwitch !== "false",
	cloudEnvironmentsEnabled: () => state.machines === "true" && state.adminSwitch !== "false",
	cloudEnvironmentsOffReason: () =>
		state.machines !== "true" ? "not_deployed" : state.adminSwitch === "false" ? "admin_off" : null,
	cloudCereaUrl: () => "https://cerea.example.org",
	cloudGatewayUrl: () => "https://gateway.example.org/v1",
	cloudEnvironmentsPerUser: () => state.perUser,
}));
// Cloud code reaches its manager through its own settings, never the code-execution sandbox's.
vi.mock("#lib/server/sandbox/cloudBoot.ts", () => ({
	cloudSettings: () => ({
		config: {
			mode: "remote",
			url: "http://manager.test",
			token: "manager-token-0123456789",
		},
		mode: "remote",
		problems: [],
	}),
	logCloudAtBoot: () => {},
}));
vi.mock("#lib/server/sandbox/boot.ts", () => ({
	sandboxSettings: () => ({ config: null, mode: "off", problems: [] }),
	logSandboxAtBoot: () => {},
}));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (orig) => {
	const actual = await orig<typeof import("#lib/server/identity/gatewayLogin.ts")>();
	return { ...actual, isGatewayPreset: () => state.gateway || actual.isGatewayPreset() };
});
vi.mock("#lib/server/schedules/grants.ts", async (orig) => {
	const actual = await orig<typeof import("#lib/server/schedules/grants.ts")>();
	return {
		...actual,
		hasGrant: async () => state.grant,
		accessTokenFor: async () => {
			if (!state.grant) throw new actual.GrantMissingError();
			return { value: state.accessToken, expiresAt: new Date(Date.now() + 600_000) };
		},
	};
});

import { GET as listGET, POST as createPOST } from "./+server";
import { GET as statusGET, PATCH as renamePATCH, DELETE as envDELETE } from "./[id]/+server";
import { GET as availabilityGET } from "./availability/+server";
import { POST as stopPOST } from "./[id]/stop/+server";
import { POST as startPOST } from "./[id]/start/+server";
import { POST as enrolPOST } from "./enrol/+server";
import { POST as tokenPOST } from "./token/+server";
import { POST as revokePOST } from "./revoke/+server";
import {
	ENROLMENT_TTL_MS,
	cloudLinkPrincipal,
	createFor,
	deleteCloudEnvironmentFor,
	deleteFor,
	redeemEnrolment,
	tokenForCredential,
} from "#lib/server/code/cloud/environments.ts";
import { CREATE_MACHINE_TIMEOUT_MS } from "#lib/server/sandbox/client.ts";
import { runCloudRemovals } from "#lib/server/code/cloud/removals.ts";
import { USER_KEYED_COLLECTIONS } from "#lib/server/identity/userKeyedCollections.ts";
import { mergeChatUsers } from "#lib/server/identity/mergeChatUsers.ts";
import {
	disableRekey,
	enableRekey,
	finishRekey,
} from "#lib/server/identity/restPersonKey.testHelpers.ts";
import { authenticateMachineRequest } from "#lib/server/code/machineAuth.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

type Handler = Parameters<typeof testRequest>[0];

/** A manager that behaves like the real one for the calls Cerea makes. */
function stubManager() {
	vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input.toString());
		if (url.origin !== "http://manager.test") return new Response("{}", { status: 500 });
		const headers = new Headers(init?.headers);
		const owner = headers.get("x-sandbox-owner");
		const method = init?.method ?? "GET";
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		state.manager.calls.push({ method, path: url.pathname, owner, body });
		const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
		const view = (o: string, id: string) => ({
			id,
			kind: "machine",
			owner: o,
			state: state.manager.machines.get(`${o}/${id}`)?.state ?? "stopped",
			runtime: "runsc",
			limits: { memory_mb: 4096, cpus: 2, pids: 1024, disk_mb: 10240 },
			usage: { disk_mb: 12 },
			exited: state.manager.machines.get(`${o}/${id}`)?.exited,
			idle_stop_minutes: 60,
			...(state.manager.reportCreating ? { creating: state.manager.creating } : {}),
		});
		if (url.pathname === "/v1/health") {
			return json(200, {
				status: "ok",
				machines: true,
				machines_detail: {
					enabled: true,
					runtime: "runsc",
					runsc_registered: state.manager.runsc,
					ready: !["not_ready", "adopting"].includes(state.manager.failDelete ?? ""),
				},
			});
		}
		if (!owner) return json(400, { error: { code: "owner_required" } });
		if (url.pathname === "/v1/leases" && method === "POST") {
			if (state.manager.failCreate)
				return json(503, { error: { code: "sandbox_start_failed", message: "no" } });
			const id = body.environment as string;
			if (state.manager.machines.has(`${owner}/${id}`))
				return json(409, { error: { code: "machine_exists", message: "x" } });
			const own = [...state.manager.machines.keys()].filter((k) => k.startsWith(`${owner}/`));
			if (state.manager.enforcePerUser && own.length >= state.manager.limit)
				return json(429, { error: { code: "quota_user", message: "x" } });
			if (state.manager.holdCreate) {
				state.manager.machines.set(`${owner}/${id}`, { state: "stopped" });
				await state.manager.holdCreate;
			}
			state.manager.machines.set(`${owner}/${id}`, { state: "running" });
			// Made, but Cerea never hears so (a proxy's timeout, a dropped connection).
			if (state.manager.loseCreate) {
				await state.manager.onLostCreate?.(body.enrolment.code);
				return json(504, {});
			}
			return json(201, view(owner, id));
		}
		if (url.pathname === "/v1/machines" && method === "GET") {
			const own = [...state.manager.machines.keys()]
				.filter((k) => k.startsWith(`${owner}/`))
				.map((k) => view(owner, k.slice(owner.length + 1)));
			return json(200, { machines: own });
		}
		const pm = /^\/v1\/machines\/([0-9a-f]{24})(?:\/(stop|start))?$/.exec(url.pathname);
		if (!pm) return json(404, { error: { code: "not_found" } });
		const [, id, action] = pm;
		if (method === "DELETE" && state.manager.failDelete === "error")
			return json(500, { error: { code: "docker_error", message: "no" } });
		if (method === "DELETE" && state.manager.failDelete === "not_ready")
			return json(404, { error: { code: "no_such_machine", message: "none" } });
		if (method === "DELETE" && state.manager.failDelete === "adopting") {
			// It finishes reading its machines right after this answer.
			state.manager.failDelete = undefined;
			return json(404, { error: { code: "no_such_machine", message: "none" } });
		}
		const m = state.manager.machines.get(`${owner}/${id}`);
		if (!m) return json(404, { error: { code: "no_such_machine", message: "none" } });
		if (!action && method === "GET") return json(200, view(owner, id));
		if (state.manager.creating && (action === "stop" || method === "DELETE"))
			return json(409, { error: { code: "environment_busy", message: "creating" } });
		if (!action && method === "DELETE") {
			state.manager.machines.delete(`${owner}/${id}`);
			return new Response(null, { status: 204 });
		}
		if (action === "stop") {
			m.state = "stopped";
			return json(200, view(owner, id));
		}
		if (action === "start") {
			m.state = "running";
			return json(200, view(owner, id));
		}
		return json(404, { error: { code: "not_found" } });
	}) as typeof fetch);
}

async function person() {
	const p = await createTestUser();
	await collections.sessions.updateOne(
		{ sessionId: p.session.sessionId },
		{ $set: { authTime: new Date() } }
	);
	// the user's grant, as the background grant module would hold it (the sub the token carries)
	await collections.scheduleGrants.insertOne({
		_id: new ObjectId(),
		userId: p.user._id,
		refreshSealed: "x",
		sub: p.user.hfUserId,
		updatedAt: new Date(),
		createdAt: new Date(),
	} as never);
	return p;
}

async function call(
	handler: Handler,
	path: string,
	cookie: string | null,
	options: {
		method?: string;
		body?: BodyInit;
		contentType?: string;
		routeId?: string;
		params?: Record<string, string>;
	} = {}
) {
	const res = await testRequest(handler, {
		method: options.method ?? "GET",
		path,
		headers: {
			...(options.body ? { "content-type": options.contentType ?? "application/json" } : {}),
			...(cookie ? { cookie } : {}),
		},
		...(options.body ? { body: options.body } : {}),
		...(options.routeId ? { routeId: options.routeId as never } : {}),
		...(options.params ? { params: options.params } : {}),
	});
	const text = await res.text();
	let data: any = {};
	try {
		data = JSON.parse(text);
	} catch {
		data = { raw: text };
	}
	return { status: res.status, data, text };
}

const ENV = "/api/v2/code/cloud";
const mine = (p: { cookie: string }) => ({
	create: (name?: string) =>
		call(createPOST, ENV, p.cookie, {
			method: "POST",
			...(name === undefined ? {} : { body: JSON.stringify({ name }) }),
		}),
	list: () => call(listGET, ENV, p.cookie),
	status: (id: string) => call(statusGET, `${ENV}/${id}`, p.cookie, { params: { id } }),
	stop: (id: string) =>
		call(stopPOST, `${ENV}/${id}/stop`, p.cookie, { method: "POST", params: { id } }),
	start: (id: string) =>
		call(startPOST, `${ENV}/${id}/start`, p.cookie, { method: "POST", params: { id } }),
	rename: (id: string, name: unknown) =>
		call(renamePATCH, `${ENV}/${id}`, p.cookie, {
			method: "PATCH",
			body: JSON.stringify({ name }),
			params: { id },
		}),
	del: (id: string) =>
		call(envDELETE, `${ENV}/${id}`, p.cookie, { method: "DELETE", params: { id } }),
	availability: () => call(availabilityGET, `${ENV}/availability`, p.cookie),
});

/** What the container does: trade the code the manager was handed for the credential. */
const enrol = (code: string) =>
	call(enrolPOST, "/api/v2/code/cloud/enrol", null, {
		method: "POST",
		body: JSON.stringify({ code }),
		routeId: "/api/v2/code/cloud/enrol",
	});
const tokenFor = (credential: string) =>
	call(tokenPOST, "/api/v2/code/cloud/token", null, {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: credential,
			client_id: "opencode-enrollment",
		}).toString(),
		contentType: "application/x-www-form-urlencoded",
		routeId: "/api/v2/code/cloud/token",
	});

/** The one-time code the manager was given when the environment was created (the last create, or the one for this id). */
function codeSentToManager(id?: string): string {
	const creates = state.manager.calls.filter((c) => c.path === "/v1/leases" && c.method === "POST");
	const create = id
		? creates.find((c) => (c.body as { environment: string }).environment === id)
		: creates[creates.length - 1];
	return (create?.body as { enrolment: { code: string } }).enrolment.code;
}

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	state.machines = "true";
	state.perUser = 3;
	state.manager.enforcePerUser = false;
	state.manager.limit = 3;
	state.adminSwitch = undefined;
	state.grant = true;
	state.accessToken = "idp-access-token-1";
	state.manager.machines.clear();
	state.manager.calls.length = 0;
	state.manager.runsc = true;
	state.manager.failCreate = false;
	state.manager.loseCreate = false;
	state.manager.onLostCreate = undefined;
	state.manager.holdCreate = undefined;
	state.manager.creating = false;
	state.manager.reportCreating = false;
	state.manager.failDelete = undefined;
	stubManager();
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all([
		collections.cloudEnvironments.deleteMany({}),
		collections.cloudEnvTokens.deleteMany({}),
		collections.cloudRemovals.deleteMany({}),
		collections.scheduleGrants.deleteMany({}),
		collections.codeDevices.deleteMany({}),
		collections.codeAudit.deleteMany({}),
	]);
	await cleanupTestData();
});

/** The environment's creation or start began more than the code's ten minutes ago (it is no longer "creating"). */
async function pastCreation(id: string) {
	await collections.cloudEnvironments.updateOne(
		{ _id: new ObjectId(id) },
		{ $set: { startedAt: new Date(Date.now() - ENROLMENT_TTL_MS - 1000) } }
	);
}

/** Makes the container side of an environment: enrols it and returns what it holds. */
async function enrolEnvironment(id: string) {
	return (await enrol(codeSentToManager(id))).data;
}

describe("the signed-in API: owner scoping", () => {
	it("creates an environment, and answers its status, the list and the availability", async () => {
		const a = mine(await person());
		const created = await a.create();
		expect(created.status).toBe(201);
		expect(created.data.environment.state).toBe("starting");
		expect(created.data.environment.name).toBe("Cloud environment");
		const id = created.data.environment.id;
		expect((await a.status(id)).data.environment.id).toBe(id);
		const list = await a.list();
		expect(list.data).toMatchObject({ limit: 3, used: 1 });
		expect(list.data.environments.map((e: any) => e.id)).toEqual([id]);
		const avail = await a.availability();
		expect(avail.data).toMatchObject({
			enabled: true,
			limit: 3,
			used: 1,
			manager: { reachable: true, runscRegistered: true },
			gatewayAccess: { available: true },
		});
		expect(avail.data.environments[0].id).toBe(id);
		// the manager was asked once, for this user and this environment id, with a code and the address the container reaches
		const create = state.manager.calls.find((c) => c.path === "/v1/leases")!;
		expect((create.body as any).environment).toBe(id);
		expect((create.body as any).enrolment.url).toBe("https://cerea.example.org");
		expect(codeSentToManager()).toMatch(/^cenrol_/);
	});

	it("a user can have several environments up to the limit, named by default 'Cloud environment', 'Cloud environment 2', ...", async () => {
		const a = mine(await person());
		const names: string[] = [];
		for (let i = 0; i < 3; i++) names.push((await a.create()).data.environment.name);
		expect(names).toEqual(["Cloud environment", "Cloud environment 2", "Cloud environment 3"]);
		const refused = await a.create();
		expect(refused.status).toBe(409);
		expect(refused.data.error.code).toBe("limit");
		expect(refused.data.error.message).toContain("3 of 3");
		expect(state.manager.machines.size).toBe(3);
		expect((await a.availability()).data).toMatchObject({ limit: 3, used: 3 });
		// a name of the user's own
		const second = (await a.list()).data.environments[1].id;
		await pastCreation(second);
		await a.del(second);
		const named = await a.create("  Research box  ");
		expect(named.data.environment.name).toBe("Research box");
		// a freed place is reused by the default name
		await pastCreation(named.data.environment.id);
		await a.del(named.data.environment.id);
		expect((await a.create()).data.environment.name).toBe("Cloud environment 2");
	});

	it("the per-user limit is the operator's setting, and a smaller one never removes what exists", async () => {
		state.perUser = 1;
		const a = mine(await person());
		expect((await a.create()).status).toBe(201);
		expect((await a.create()).data.error.code).toBe("limit");
		state.perUser = 2;
		expect((await a.create()).status).toBe(201);
		state.perUser = 1;
		expect((await a.list()).data).toMatchObject({ limit: 1, used: 2 });
		expect((await a.create()).data.error.code).toBe("limit");
	});

	it("two creates racing for the last place cannot both take it", async () => {
		state.perUser = 1;
		const a = mine(await person());
		const results = await Promise.all([a.create(), a.create(), a.create()]);
		expect(results.filter((r) => r.status === 201)).toHaveLength(1);
		expect(results.filter((r) => r.data.error?.code === "limit")).toHaveLength(2);
		expect(state.manager.machines.size).toBe(1);
	});

	it("maps the manager's own per-user refusal to the same answer and leaves no row", async () => {
		state.manager.enforcePerUser = true;
		state.manager.limit = 3;
		state.perUser = 3;
		const p = await person();
		const a = mine(p);
		for (let i = 0; i < 3; i++) await a.create();
		// Cerea's setting and the manager's disagree (the operator raised only one): the manager's refusal still holds
		state.perUser = 4;
		const r = await a.create();
		expect(r.data.error.code).toBe("limit");
		expect(await collections.cloudEnvironments.countDocuments({ userId: p.user._id })).toBe(3);
	});

	it("a user acts only on their own environments: another user's id is a 404 on every route and moves nothing", async () => {
		const alice = await person();
		const bob = await person();
		const aliceEnv = (await mine(alice).create()).data.environment.id;
		const b = mine(bob);
		expect((await b.list()).data.environments).toEqual([]);
		for (const r of [
			await b.status(aliceEnv),
			await b.stop(aliceEnv),
			await b.start(aliceEnv),
			await b.rename(aliceEnv, "mine now"),
			await b.del(aliceEnv),
		]) {
			expect(r.status).toBe(404);
			expect(r.data.error.code).toBe("none");
		}
		// ids that are not ids, and ones that are not anyone's, answer the same
		for (const bad of ["not-an-id", "0".repeat(24), "../../availability"]) {
			expect((await b.status(bad)).status).toBe(404);
			expect((await b.del(bad)).status).toBe(404);
		}
		// nothing of Alice's moved: still running on the manager, still hers and still named so at Cerea
		expect(state.manager.machines.get(`${alice.user._id.toHexString()}/${aliceEnv}`)?.state).toBe(
			"running"
		);
		expect(state.manager.calls.filter((c) => c.owner === bob.user._id.toHexString())).toEqual(
			state.manager.calls.filter(
				(c) => c.owner === bob.user._id.toHexString() && c.path === "/v1/machines"
			)
		);
		const row = await collections.cloudEnvironments.findOne({ userId: alice.user._id });
		expect(row?.name).toBe("Cloud environment");
		expect((await mine(alice).list()).data.environments).toHaveLength(1);
		// a call with no session at all
		expect((await call(listGET, ENV, null)).status).toBe(401);
		expect((await call(createPOST, ENV, null, { method: "POST" })).status).toBe(401);
		expect(
			(await call(statusGET, `${ENV}/${aliceEnv}`, null, { params: { id: aliceEnv } })).status
		).toBe(401);
	});

	it("stop and start keep the environment; delete removes it, unpairs its machine and revokes its credential", async () => {
		const p = await person();
		const a = mine(p);
		const id = (await a.create()).data.environment.id;
		const grant = await enrolEnvironment(id);
		await pastCreation(id);
		// the machine dials in with a token Cerea gave it: its row is created already paired
		const token = (await tokenFor(grant.refreshToken)).data.access_token;
		const auth = await authenticateMachineRequest({
			authorization: `Bearer ${token}`,
			"x-pystino-machine-id": grant.machineId,
			"x-pystino-machine-name": "whatever-hostname",
		});
		expect(auth.ok).toBe(true);
		const envId = (await collections.cloudEnvironments.findOne({ userId: p.user._id }))!._id;
		await collections.codeDevices.insertOne({
			_id: new ObjectId(),
			userId: p.user._id,
			cloudEnvironmentId: envId,
			machineId: grant.machineId,
			name: "Cloud environment",
			status: "paired",
			sub: p.user.hfUserId!,
			iss: "x",
			backends: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		expect((await a.stop(id)).data.environment.state).toBe("stopped");
		expect((await a.start(id)).status).toBe(200);
		// enrolled already: a start sends no new code
		const starts = state.manager.calls.filter((c) => c.path === `/v1/machines/${id}/start`);
		expect((starts[0].body as any).enrolment).toBeUndefined();

		await pastCreation(id); // the start began a creating window of its own
		expect((await a.del(id)).status).toBe(200);
		expect(state.manager.machines.size).toBe(0);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
		expect((await collections.codeDevices.findOne({ machineId: grant.machineId }))?.status).toBe(
			"revoked"
		);
		expect(await collections.cloudEnvTokens.countDocuments({})).toBe(0);
		// the credential and the token both stopped working
		expect((await tokenFor(grant.refreshToken)).status).toBe(400);
		expect(await cloudLinkPrincipal(token)).toBeNull();
		expect((await a.status(id)).status).toBe(404);
		// a new one can be made
		expect((await a.create()).status).toBe(201);
	});

	it("a start of an environment that never enrolled mints a fresh code and the old one stops working", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		const first = codeSentToManager();
		await pastCreation(id);
		await a.stop(id);
		await a.start(id);
		const second = (
			state.manager.calls.find((c) => c.path === `/v1/machines/${id}/start`)!.body as any
		).enrolment.code as string;
		expect(second).not.toBe(first);
		expect((await enrol(first)).status).toBe(403);
		expect((await enrol(second)).status).toBe(200);
	});

	it("renames an environment: its row, its machine and the tokens that carry the name; a bad name is refused", async () => {
		const p = await person();
		const a = mine(p);
		const id = (await a.create()).data.environment.id;
		const grant = await enrolEnvironment(id);
		await tokenFor(grant.refreshToken);
		const envId = new ObjectId(id);
		await collections.codeDevices.insertOne({
			_id: new ObjectId(),
			userId: p.user._id,
			cloudEnvironmentId: envId,
			machineId: grant.machineId,
			name: "Cloud environment",
			status: "paired",
			sub: p.user.hfUserId!,
			iss: "x",
			backends: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const r = await a.rename(id, "  Build box ");
		expect(r.status).toBe(200);
		expect(r.data.environment.name).toBe("Build box");
		expect((await collections.codeDevices.findOne({ machineId: grant.machineId }))?.name).toBe(
			"Build box"
		);
		expect((await collections.cloudEnvTokens.findOne({ environmentId: envId }))?.machineName).toBe(
			"Build box"
		);
		for (const bad of ["", "   ", "x".repeat(61), 5, null]) {
			expect((await a.rename(id, bad)).status).toBe(400);
		}
		expect((await a.status(id)).data.environment.name).toBe("Build box");
	});

	it("refuses to create when the manager has no runsc, or no grant to reach the gateway with", async () => {
		const p = await person();
		state.manager.runsc = false;
		const r = await mine(p).create();
		expect(r.status).toBe(503);
		expect(r.data.error.code).toBe("runsc_unavailable");
		expect(state.manager.calls.some((c) => c.path === "/v1/leases")).toBe(false);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
		state.manager.runsc = true;
		state.grant = false;
		expect((await mine(p).create()).data.error.code).toBe("sign_in_again");
		expect((await mine(p).availability()).data.gatewayAccess).toEqual({
			available: false,
			reason: "sign_in_again",
		});
	});

	it("leaves nothing behind when the manager fails the create", async () => {
		const a = mine(await person());
		state.manager.failCreate = true;
		expect((await a.create()).status).toBeGreaterThanOrEqual(500);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
		expect(await collections.cloudRemovals.countDocuments({})).toBe(0);
	});

	it("removes a machine whose create was answered by a failure: it would count towards the limit, unseen", async () => {
		const a = mine(await person());
		state.manager.loseCreate = true;
		expect((await a.create()).status).toBeGreaterThanOrEqual(500);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
		expect(state.manager.machines.size).toBe(0);
		// one the manager will not let go of yet is remembered, and removed later
		state.manager.creating = true;
		await a.create();
		expect(state.manager.machines.size).toBe(1);
		state.manager.loseCreate = false;
		state.manager.enforcePerUser = true;
		state.manager.limit = 1;
		expect((await a.create()).data.error.message).toContain("still being removed");
		state.manager.creating = false;
		await runCloudRemovals(() => new Date(Date.now() + 60 * 60_000));
		expect(state.manager.machines.size).toBe(0);
		expect(await collections.cloudRemovals.countDocuments({})).toBe(0);
	});

	it("keeps an environment that enrolled though the answer to its create was lost: it may be in use", async () => {
		const a = mine(await person());
		state.manager.loseCreate = true;
		state.manager.onLostCreate = async (code) => expect((await enrol(code)).status).toBe(200);
		const created = await a.create();
		expect(created.status).toBe(201);
		expect(state.manager.machines.size).toBe(1);
		expect((await a.list()).data.environments.map((e: any) => e.id)).toEqual([
			created.data.environment.id,
		]);
		expect(await collections.cloudRemovals.countDocuments({})).toBe(0);
	});

	it("does not keep one that enrolled if the manager then gave up on it and removed it", async () => {
		const a = mine(await person());
		state.manager.loseCreate = true;
		state.manager.onLostCreate = async (code) => {
			await enrol(code);
			state.manager.machines.clear();
		};
		expect((await a.create()).status).toBeGreaterThanOrEqual(500);
		expect((await a.list()).data.environments).toEqual([]);
	});

	it("one being given up can never enrol again, not even with a new code from Start", async () => {
		const p = await person();
		const a = mine(p);
		state.manager.loseCreate = true;
		// Cerea stops after giving it up and before its row goes
		const gone = vi
			.spyOn(collections.cloudEnvironments, "deleteOne")
			.mockRejectedValueOnce(new Error("stopped"));
		await a.create().catch(() => {});
		gone.mockRestore();
		const row = await collections.cloudEnvironments.findOne({});
		if (!row) throw new Error("the row is gone");
		state.manager.machines.set(`${p.user._id.toHexString()}/${row._id.toHexString()}`, {
			state: "stopped",
		});
		state.manager.calls.length = 0;
		const start = await a.start(row._id.toHexString());
		expect([start.status, start.data.error.code]).toEqual([409, "delete_pending"]);
		// no code was minted for it, and the manager was not asked
		expect(state.manager.calls.filter((c) => c.path.endsWith("/start"))).toEqual([]);
		expect((await collections.cloudEnvironments.findOne({}))?.enrolment).toBeUndefined();
	});

	it("a delete asked of a manager that is still reading its machines is finished later", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		await pastCreation(id);
		state.manager.failDelete = "not_ready";
		await a.del(id);
		expect((await a.list()).data.environments).toEqual([]);
		expect(state.manager.machines.size).toBe(1);
		state.manager.failDelete = undefined;
		await runCloudRemovals(() => new Date(Date.now() + 60 * 60_000));
		expect(state.manager.machines.size).toBe(0);
	});

	it("says why the manager's limit refused a create Cerea had room for, and removes nothing", async () => {
		const p = await person();
		const a = mine(p);
		await a.create();
		state.manager.enforcePerUser = true;
		state.manager.limit = 1;
		const lower = await a.create();
		expect(lower.data.error).toMatchObject({ code: "limit" });
		expect(lower.data.error.message).toContain("allows you fewer than Cerea does");
		state.manager.limit = 2;
		const leftover = `${p.user._id.toHexString()}/${new ObjectId().toHexString()}`;
		state.manager.machines.set(leftover, { state: "stopped" });
		const held = await a.create();
		expect(held.data.error).toMatchObject({ code: "limit" });
		expect(held.data.error.message).toContain("no longer listed");
		expect(state.manager.machines.has(leftover)).toBe(true);
	});
});

describe("stop and delete while the environment is being created (C235)", () => {
	it("are refused with 409 environment_busy, move nothing, and the view says it is creating", async () => {
		const p = await person();
		const a = mine(p);
		const id = (await a.create()).data.environment.id;
		expect((await a.status(id)).data.environment).toMatchObject({
			state: "starting",
			creating: true,
		});
		const grant = await enrolEnvironment(id);
		const before = state.manager.calls.length;
		for (const r of [await a.stop(id), await a.del(id)]) {
			expect(r.status).toBe(409);
			expect(r.data.error.code).toBe("environment_busy");
		}
		// no call reached the manager, the row and its credential are untouched
		expect(
			state.manager.calls.slice(before).filter((c) => /stop|DELETE/.test(c.path + c.method))
		).toEqual([]);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(1);
		expect((await tokenFor(grant.refreshToken)).status).toBe(200);
		expect((await collections.cloudEnvironments.findOne({}))!.status).toBe("running");
	});

	it("work once it is ready (or after the ten minutes of a creation that never came up)", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		expect((await a.stop(id)).status).toBe(409);
		await pastCreation(id);
		expect((await a.status(id)).data.environment.creating).toBe(false);
		expect((await a.stop(id)).status).toBe(200);
		expect((await a.start(id)).status).toBe(200);
		// the start began a new creating window; stop, then delete right after the window
		expect((await a.del(id)).status).toBe(409);
		await pastCreation(id);
		expect((await a.del(id)).status).toBe(200);
		expect(state.manager.machines.size).toBe(0);
	});

	it("a failed creation can still be deleted", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		await collections.cloudEnvironments.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { status: "failed", lastError: "boom" } }
		);
		expect((await a.status(id)).data.environment).toMatchObject({
			state: "failed",
			creating: false,
		});
		expect((await a.del(id)).status).toBe(200);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
	});

	it("a manager that says the machine is being created is believed before anything is taken away", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		const grant = await enrolEnvironment(id);
		await pastCreation(id); // Cerea's own clock says the window is over; the manager says otherwise
		state.manager.reportCreating = true;
		state.manager.creating = true;
		const before = state.manager.calls.length;
		for (const r of [await a.stop(id), await a.del(id)]) {
			expect([r.status, r.data.error.code]).toEqual([409, "environment_busy"]);
		}
		expect(state.manager.calls.slice(before).map((c) => c.method + c.path)).not.toContain(
			`DELETE/v1/machines/${id}`
		);
		expect((await tokenFor(grant.refreshToken)).status).toBe(200); // not unpaired
		state.manager.creating = false;
		expect((await a.del(id)).status).toBe(200);
	});

	it("the manager's own refusal (a race) is passed on as environment_busy, and a refused delete is not a failed one", async () => {
		const a = mine(await person());
		const id = (await a.create()).data.environment.id;
		await pastCreation(id); // Cerea sees nothing to wait for; the manager still holds it as creating
		state.manager.creating = true;
		const stop = await a.stop(id);
		expect([stop.status, stop.data.error.code]).toEqual([409, "environment_busy"]);
		expect((await collections.cloudEnvironments.findOne({}))!.status).toBe("running");
		const del = await a.del(id);
		expect([del.status, del.data.error.code]).toEqual([409, "environment_busy"]);
		expect((await collections.cloudEnvironments.findOne({}))!.status).toBe("running");
		state.manager.creating = false;
		expect((await a.del(id)).status).toBe(200);
	});
});

describe("several environments of one user", () => {
	it("each has its own credential, token rows and machine: deleting one leaves the other working", async () => {
		const p = await person();
		const a = mine(p);
		const idA = (await a.create()).data.environment.id;
		const idB = (await a.create()).data.environment.id;
		const gA = await enrolEnvironment(idA);
		const gB = await enrolEnvironment(idB);
		expect(gA.machineId).not.toBe(gB.machineId);
		expect(gA.refreshToken).not.toBe(gB.refreshToken);
		// the user's access token is one string for both (a cached background grant): both get it
		const tA = (await tokenFor(gA.refreshToken)).data.access_token;
		const tB = (await tokenFor(gB.refreshToken)).data.access_token;
		expect(tA).toBe(tB);
		expect(await collections.cloudEnvTokens.countDocuments({})).toBe(2);
		const headers = (machineId: string) => ({
			authorization: `Bearer ${tA}`,
			"x-pystino-machine-id": machineId,
		});
		// the same bearer opens each one's own machine id, and neither can be mistaken for the other
		const linkA = await authenticateMachineRequest(headers(gA.machineId));
		const linkB = await authenticateMachineRequest(headers(gB.machineId));
		expect(linkA.ok && linkA.principal.machineId).toBe(gA.machineId);
		expect(linkB.ok && linkB.principal.machineId).toBe(gB.machineId);
		expect(linkA.ok && linkA.principal.cloudEnvironmentId?.toHexString()).toBe(idA);
		expect(linkB.ok && linkB.principal.cloudEnvironmentId?.toHexString()).toBe(idB);
		for (const [id, g] of [
			[idA, gA],
			[idB, gB],
		] as const) {
			await collections.codeDevices.insertOne({
				_id: new ObjectId(),
				userId: p.user._id,
				cloudEnvironmentId: new ObjectId(id),
				machineId: g.machineId,
				name: "Cloud environment",
				status: "paired",
				sub: p.user.hfUserId!,
				iss: "x",
				backends: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
		}

		await pastCreation(idA);
		expect((await a.del(idA)).status).toBe(200);
		// A: gone at Cerea and at the manager, its credential, token row and machine revoked
		expect((await a.status(idA)).status).toBe(404);
		expect(state.manager.machines.has(`${p.user._id.toHexString()}/${idA}`)).toBe(false);
		expect((await tokenFor(gA.refreshToken)).status).toBe(400);
		expect((await authenticateMachineRequest(headers(gA.machineId))).ok).toBe(false);
		expect((await collections.codeDevices.findOne({ machineId: gA.machineId }))?.status).toBe(
			"revoked"
		);
		// B: untouched and still working, with the very same access token string
		expect((await a.status(idB)).data.environment.state).not.toBe("failed");
		expect(state.manager.machines.get(`${p.user._id.toHexString()}/${idB}`)?.state).toBe("running");
		const stillB = await authenticateMachineRequest(headers(gB.machineId));
		expect(stillB.ok).toBe(true);
		expect((await tokenFor(gB.refreshToken)).status).toBe(200);
		expect((await collections.codeDevices.findOne({ machineId: gB.machineId }))?.status).toBe(
			"paired"
		);
		expect(
			await collections.cloudEnvTokens.countDocuments({ environmentId: new ObjectId(idB) })
		).toBe(1);
		// stop and start of B do not touch anything of A's, and revalidation of B's token keeps its machine
		await pastCreation(idB);
		expect((await a.stop(idB)).data.environment.state).toBe("stopped");
		expect((await a.start(idB)).status).toBe(200);
	});

	it("a user's two environments are told apart by machine id even when one token is held by both", async () => {
		const a = mine(await person());
		const idA = (await a.create()).data.environment.id;
		const idB = (await a.create()).data.environment.id;
		const gA = await enrolEnvironment(idA);
		const gB = await enrolEnvironment(idB);
		const token = (await tokenFor(gA.refreshToken)).data.access_token;
		await tokenFor(gB.refreshToken);
		expect((await cloudLinkPrincipal(token, gA.machineId))?.environmentId.toHexString()).toBe(idA);
		expect((await cloudLinkPrincipal(token, gB.machineId))?.environmentId.toHexString()).toBe(idB);
		expect(await cloudLinkPrincipal(token, "cloud-someone-else")).toBeNull();
	});

	it("erasing or merging an account removes all of its environments", async () => {
		const p = await person();
		const a = mine(p);
		await a.create();
		await a.create();
		expect(await deleteCloudEnvironmentFor(p.user._id)).toBe(2);
		expect(state.manager.machines.size).toBe(0);
		expect(await collections.cloudEnvironments.countDocuments({ userId: p.user._id })).toBe(0);
	});
});

describe("machines of an erased or merged account", () => {
	const later = () => new Date(Date.now() + 2 * 60 * 60_000);
	const deletes = () => state.manager.calls.filter((c) => c.method === "DELETE").length;
	const removals = () => collections.cloudRemovals.find().toArray();

	/** A user with two environments, to be erased or merged into another. */
	async function withTwo() {
		const p = await person();
		await mine(p).create();
		await mine(p).create();
		return p;
	}
	const ways: [string, (userId: ObjectId) => Promise<unknown>][] = [
		[
			"erasure",
			async (userId) => {
				for (const entry of USER_KEYED_COLLECTIONS)
					await entry.erase(userId, { conversationIds: [] });
			},
		],
		["merge", async (userId) => mergeChatUsers(userId, (await person()).user._id)],
	];

	describe.each(ways)("by %s", (_name, run) => {
		it("asks the manager even with the administrator's switch off, and records nothing", async () => {
			const p = await withTwo();
			state.adminSwitch = "false";
			await run(p.user._id);
			expect(state.manager.machines.size).toBe(0);
			expect(await removals()).toEqual([]);
		});

		it("succeeds when the manager fails, and a later pass removes the machines and the records", async () => {
			const p = await withTwo();
			state.manager.failDelete = "error";
			await run(p.user._id);
			expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
			const rows = await removals();
			expect(rows.map((r) => r.owner)).toEqual([
				p.user._id.toHexString(),
				p.user._id.toHexString(),
			]);
			expect(Object.keys(rows[0]).sort()).toEqual(
				["_id", "attempts", "createdAt", "lastTriedAt", "nextTryAt", "owner"].sort()
			);

			state.manager.failDelete = undefined;
			// Not due yet: the manager is left alone.
			const before = deletes();
			await runCloudRemovals();
			expect(deletes()).toBe(before);
			await runCloudRemovals(later);
			expect(state.manager.machines.size).toBe(0);
			expect(await removals()).toEqual([]);
		});

		it("records the machines while nothing is deployed, and removes them once it is", async () => {
			const p = await withTwo();
			state.machines = "false";
			await run(p.user._id);
			await runCloudRemovals(later);
			expect(deletes()).toBe(0);
			expect(await removals()).toHaveLength(2);
			state.machines = "true";
			await runCloudRemovals(later);
			expect(state.manager.machines.size).toBe(0);
			expect(await removals()).toEqual([]);
		});

		it("records nothing for a machine the manager does not have", async () => {
			const p = await withTwo();
			state.manager.machines.clear();
			await run(p.user._id);
			expect(await removals()).toEqual([]);
		});
	});

	it("keeps trying, waiting longer each time, while the manager still refuses", async () => {
		const p = await withTwo();
		state.manager.creating = true;
		await deleteCloudEnvironmentFor(p.user._id);
		await runCloudRemovals(later);
		const [row] = await removals();
		expect(row.attempts).toBe(2);
		const wait = row.nextTryAt.getTime() - (row.lastTriedAt as Date).getTime();
		expect(wait).toBeGreaterThanOrEqual(2 * 60_000);
		expect(wait).toBeLessThan(2 * 60_000 + 10_000);
	});

	it("does not take a 404 from a manager that is still reading its machines as removed", async () => {
		const p = await withTwo();
		state.manager.failDelete = "not_ready";
		await deleteCloudEnvironmentFor(p.user._id);
		expect(await removals()).toHaveLength(2);
	});

	it("nor from one that finishes reading them right after answering", async () => {
		const p = await person();
		await mine(p).create();
		state.manager.failDelete = "adopting";
		await deleteCloudEnvironmentFor(p.user._id);
		expect(state.manager.machines.size).toBe(1);
		expect(await removals()).toHaveLength(1);
		await runCloudRemovals(later);
		expect(state.manager.machines.size).toBe(0);
		expect(await removals()).toEqual([]);
	});

	it("revokes the environment's computer on a merge, though its row has moved by then", async () => {
		const p = await person();
		const id = (await mine(p).create()).data.environment.id;
		await collections.codeDevices.insertOne({
			_id: new ObjectId(),
			userId: p.user._id,
			cloudEnvironmentId: new ObjectId(id),
			machineId: "cloud-merged",
			name: "n",
			status: "paired",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await mergeChatUsers(p.user._id, (await person()).user._id);
		expect(await collections.codeDevices.findOne({ machineId: "cloud-merged" })).toMatchObject({
			status: "revoked",
		});
	});
});

describe("what a stopped environment says about who stopped it", () => {
	it("an environment the manager is still making is on its way up, not stopped", async () => {
		const p = await person();
		const a = mine(p);
		let release = () => {};
		state.manager.holdCreate = new Promise<void>((r) => (release = r));
		const creating = a.create();
		try {
			await vi.waitFor(() => expect(state.manager.machines.size).toBe(1));
			const [env] = (await a.list()).data.environments;
			expect(env).toMatchObject({
				machine: { state: "stopped" },
				state: "starting",
				creating: true,
				stopped: null,
			});
			// past the code's ten minutes the manager is still at it, and refuses a stop or a delete
			await pastCreation(env.id);
			expect((await a.status(env.id)).data.environment).toMatchObject({
				state: "starting",
				creating: true,
			});
			// an ended container does not change that: Start would still answer "already starting"
			const key = `${p.user._id.toHexString()}/${env.id}`;
			state.manager.machines.set(key, { state: "stopped", exited: true });
			expect((await a.status(env.id)).data.environment).toMatchObject({
				state: "starting",
				creating: true,
				stopped: null,
			});
			state.manager.machines.set(key, { state: "stopped" });
			// a create cut short (Cerea restarted meanwhile) does not stay "starting" for good
			await collections.cloudEnvironments.updateOne(
				{ _id: new ObjectId(env.id) },
				{ $set: { startedAt: new Date(Date.now() - CREATE_MACHINE_TIMEOUT_MS - 1000) } }
			);
			expect((await a.status(env.id)).data.environment).toMatchObject({
				state: "stopped",
				creating: false,
			});
		} finally {
			release();
			await creating;
		}
		expect((await a.list()).data.environments).toMatchObject([{ state: "starting" }]);
	});

	it("tells the user's Stop from the idle timer's, and a device row carries its environment id", async () => {
		const p = await person();
		const a = mine(p);
		const idA = (await a.create()).data.environment.id;
		const idB = (await a.create()).data.environment.id;
		await pastCreation(idA);
		expect((await a.stop(idA)).data.environment).toMatchObject({
			state: "stopped",
			stopped: "user",
		});
		// B's container ended by itself: stopped, but not by the idle timer
		state.manager.machines.set(`${p.user._id.toHexString()}/${idB}`, {
			state: "stopped",
			exited: true,
		});
		expect((await a.status(idB)).data.environment).toMatchObject({
			state: "stopped",
			stopped: null,
		});
		// the manager's idle reaper stopped B behind Cerea's back
		state.manager.machines.set(`${p.user._id.toHexString()}/${idB}`, { state: "stopped" });
		const list = (await a.list()).data.environments;
		expect(list.find((e: any) => e.id === idB)).toMatchObject({
			state: "stopped",
			stopped: "idle",
		});
		expect(list.find((e: any) => e.id === idA)).toMatchObject({ stopped: "user" });
		await a.start(idB);
		expect((await a.status(idB)).data.environment.stopped).toBeNull();
		await collections.codeDevices.insertOne({
			_id: new ObjectId(),
			userId: p.user._id,
			cloudEnvironmentId: new ObjectId(idA),
			machineId: "cloud-x",
			name: "n",
			status: "paired",
			sub: "s",
			iss: "x",
			backends: [],
			policy: {},
			credentialState: "ok",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const { deviceView } = await import("#lib/server/codeDevices.ts");
		const row = (await collections.codeDevices.findOne({ machineId: "cloud-x" }))!;
		expect(deviceView(row, false).cloudEnvironmentId).toBe(idA);
	});
});

describe("the deployment and administrator switches", () => {
	it("is off unless the operator deployed it: availability says so, create and start answer 404", async () => {
		state.machines = "false";
		const p = await person();
		const a = mine(p);
		expect((await a.availability()).data).toMatchObject({ enabled: false, reason: "not_deployed" });
		expect((await a.create()).status).toBe(404);
		expect((await a.start("0".repeat(24))).status).toBe(404);
		expect(state.manager.calls).toHaveLength(0);
		// and an enrolment code is refused when the feature is off
		expect((await enrol("cenrol_" + "a".repeat(43))).status).toBe(403);
	});

	it("the administrator can turn it off: no new environments, no starts, no tokens; existing ones show stopped with a note; the owner can still stop and delete", async () => {
		const p = await person();
		const a = mine(p);
		const id = (await a.create()).data.environment.id;
		const grant = (await enrol(codeSentToManager())).data;
		state.adminSwitch = "false";
		const avail = (await a.availability()).data;
		expect(avail).toMatchObject({ enabled: false, reason: "admin_off", used: 1 });
		expect(avail.environments[0]).toMatchObject({
			id,
			state: "stopped",
			note: "admin_off",
		});
		expect((await a.list()).data.environments[0]).toMatchObject({
			state: "stopped",
			note: "admin_off",
		});
		expect((await a.start(id)).status).toBe(404);
		expect((await tokenFor(grant.refreshToken)).status).toBe(400);
		expect((await a.stop(id)).status).toBe(200);
		expect((await a.del(id)).status).toBe(200);
		expect((await a.create()).status).toBe(404);
		state.adminSwitch = "true";
		expect((await a.create()).status).toBe(201);
	});
});

describe("the one-time enrolment code", () => {
	it("is single-use: the second redemption of the same code is refused", async () => {
		const p = await person();
		await mine(p).create();
		const code = codeSentToManager();
		const first = await enrol(code);
		expect(first.status).toBe(200);
		expect(first.data.refreshToken).toMatch(/^cenv_[0-9a-f]{24}\./);
		expect(first.data).toMatchObject({
			clientId: "opencode-enrollment",
			gateway: "https://gateway.example.org/v1",
		});
		expect(first.data.tokenEndpoint).toBe("https://cerea.example.org/api/v2/code/cloud/token");
		const second = await enrol(code);
		expect(second.status).toBe(403);
		expect(second.text).not.toContain("cenv_");
	});

	it("races: two simultaneous redemptions, exactly one wins", async () => {
		await mine(await person()).create();
		const code = codeSentToManager();
		const results = await Promise.all([enrol(code), enrol(code), enrol(code)]);
		expect(results.filter((r) => r.status === 200)).toHaveLength(1);
	});

	it("expires: a code past its ten minutes is refused", async () => {
		const p = await person();
		await mine(p).create();
		const code = codeSentToManager();
		const minted = await collections.cloudEnvironments.findOne({ userId: p.user._id });
		expect(minted!.enrolment!.expiresAt.getTime() - minted!.enrolment!.mintedAt.getTime()).toBe(
			ENROLMENT_TTL_MS
		);
		expect(ENROLMENT_TTL_MS).toBeLessThanOrEqual(10 * 60_000);
		await collections.cloudEnvironments.updateOne(
			{ userId: p.user._id },
			{ $set: { "enrolment.expiresAt": new Date(Date.now() - 1000) } }
		);
		expect((await enrol(code)).status).toBe(403);
	});

	it("is bound to its user and its environment: only the code Cerea minted for that environment redeems, and only to that machine", async () => {
		const alice = await person();
		const bob = await person();
		await mine(alice).create();
		const aliceCode = codeSentToManager();
		state.manager.calls.length = 0;
		await mine(bob).create();
		const bobCode = codeSentToManager();
		expect(bobCode).not.toBe(aliceCode);
		const a = (await enrol(aliceCode)).data;
		const b = (await enrol(bobCode)).data;
		expect(a.machineId).not.toBe(b.machineId);
		const rows = await collections.cloudEnvironments.find({}).toArray();
		expect(String(rows.find((r) => r.machineId === a.machineId)!.userId)).toBe(
			String(await writeOwnerKey(alice.user._id))
		);
		expect(String(rows.find((r) => r.machineId === b.machineId)!.userId)).toBe(
			String(await writeOwnerKey(bob.user._id))
		);
		// guessed or forged codes
		for (const bad of [
			"",
			"cenrol_",
			"cenrol_" + "0".repeat(43),
			"cenv_" + "a".repeat(43),
			"x".repeat(300),
		]) {
			expect((await enrol(bad)).status).toBe(403);
		}
	});

	it("an account that no longer exists cannot be enrolled", async () => {
		const p = await person();
		await mine(p).create();
		const code = codeSentToManager();
		await collections.users.deleteOne({ _id: p.user._id });
		expect((await enrol(code)).status).toBe(403);
	});

	it("never stores the code or the credential in the clear, and the enrolment is audited", async () => {
		const p = await person();
		await mine(p).create();
		const code = codeSentToManager();
		const grant = (await enrol(code)).data;
		const row = JSON.stringify(await collections.cloudEnvironments.findOne({ userId: p.user._id }));
		expect(row).not.toContain(code);
		expect(row).not.toContain(grant.refreshToken);
		expect(row).not.toContain(grant.refreshToken.split(".")[1]);
		const audit = await collections.codeAudit.find({ userId: p.user._id }).toArray();
		expect(audit.map((r) => r.action)).toEqual(
			expect.arrayContaining(["cloud.create", "cloud.enrol"])
		);
		expect(JSON.stringify(audit)).not.toContain(code);
	});

	it("takes no session and passes the login wall as a cookie-less call; with the wall's own rules, a form-encoded token request works", async () => {
		await mine(await person()).create();
		const grant = (await enrol(codeSentToManager())).data;
		const r = await tokenFor(grant.refreshToken);
		expect(r.status).toBe(200);
		expect(r.data).toMatchObject({ token_type: "Bearer", access_token: "idp-access-token-1" });
	});
});

describe("the token endpoint and the machine link", () => {
	async function enrolled() {
		state.manager.calls.length = 0;
		const p = await person();
		await mine(p).create();
		const grant = (await enrol(codeSentToManager())).data;
		return { p, grant };
	}

	it("hands out the user's own short-lived access token for the credential, and nothing for any other string", async () => {
		const { grant } = await enrolled();
		const ok = await tokenFor(grant.refreshToken);
		expect(ok.status).toBe(200);
		expect(ok.data.expires_in).toBeGreaterThan(0);
		expect(ok.data.expires_in).toBeLessThanOrEqual(600);
		const secret = grant.refreshToken.split(".")[1];
		for (const bad of [
			"",
			"cenv_",
			`cenv_${"0".repeat(24)}.${secret}`,
			`${grant.refreshToken}x`,
			grant.refreshToken.replace(/\.[^.]*$/, ".wrong"),
			"cenrol_" + "a".repeat(43),
		]) {
			const r = await tokenFor(bad);
			expect(r.status).toBe(400);
			expect(r.data.error).toBe("invalid_grant");
		}
		const wrongGrantType = await call(tokenPOST, "/api/v2/code/cloud/token", null, {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "password",
				username: "a",
				password: "b",
			}).toString(),
			contentType: "application/x-www-form-urlencoded",
			routeId: "/api/v2/code/cloud/token",
		});
		expect(wrongGrantType.data.error).toBe("unsupported_grant_type");
	});

	it("says 'try again' (not 'dead') when the owner's background grant is gone", async () => {
		const { grant } = await enrolled();
		state.grant = false;
		const r = await tokenFor(grant.refreshToken);
		expect(r.status).toBe(503);
		expect(r.data.error).toBe("temporarily_unavailable");
	});

	it("the link accepts the handed-out token for that machine id only, as that user's own paired machine", async () => {
		const { p, grant } = await enrolled();
		const token = (await tokenFor(grant.refreshToken)).data.access_token;
		const headers = (id: string) => ({
			authorization: `Bearer ${token}`,
			"x-pystino-machine-id": id,
			"x-pystino-machine-name": "evil-name",
		});
		const ok = await authenticateMachineRequest(headers(grant.machineId));
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.principal.userId.equals(p.user._id)).toBe(true);
			expect(ok.principal.machineName).toBe("Cloud environment"); // Cerea names it, not the container
			expect(ok.principal.cloudEnvironmentId).toBeDefined();
		}
		// the same bearer under another machine id (another computer, or a second pairing) is refused
		const other = await authenticateMachineRequest(headers("some-other-machine"));
		expect(other.ok).toBe(false);
		// a token Cerea never handed out takes the ordinary path and fails the signature check
		const stranger = await authenticateMachineRequest({
			authorization: "Bearer not-a-known-token",
			"x-pystino-machine-id": grant.machineId,
		});
		expect(stranger.ok).toBe(false);
	});

	it("another user's environment cannot borrow a token: each token binds one user and one machine", async () => {
		const a = await enrolled();
		const b = await enrolled();
		const aToken = (await tokenFor(a.grant.refreshToken)).data.access_token;
		// state.accessToken is the same string for both users in this stub: make them differ, as real ones do
		state.accessToken = "idp-access-token-2";
		const bToken = (await tokenFor(b.grant.refreshToken)).data.access_token;
		const res = await authenticateMachineRequest({
			authorization: `Bearer ${aToken}`,
			"x-pystino-machine-id": b.grant.machineId,
		});
		expect(res.ok).toBe(false);
		const res2 = await authenticateMachineRequest({
			authorization: `Bearer ${bToken}`,
			"x-pystino-machine-id": a.grant.machineId,
		});
		expect(res2.ok).toBe(false);
		const good = await authenticateMachineRequest({
			authorization: `Bearer ${bToken}`,
			"x-pystino-machine-id": b.grant.machineId,
		});
		expect(good.ok ? "ok" : good.message).toBe("ok");
		if (good.ok) expect(good.principal.userId.equals(b.p.user._id)).toBe(true);
	});

	it("refuses a token whose subject resolves to another account than the environment's owner", async () => {
		const a = await enrolled();
		const b = await enrolled();
		const token = (await tokenFor(a.grant.refreshToken)).data.access_token;
		// the stored subject now names B: whatever the registry says, the account the link resolves must be A's
		await collections.cloudEnvTokens.updateOne(
			{
				environmentId: (await collections.cloudEnvironments.findOne({ userId: a.p.user._id }))!._id,
			},
			{ $set: { sub: b.p.user.hfUserId! } }
		);
		const res = await authenticateMachineRequest({
			authorization: `Bearer ${token}`,
			"x-pystino-machine-id": a.grant.machineId,
		});
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.status).toBe(403);
	});

	it("revoke (RFC 7009) by the environment itself ends its credential", async () => {
		const { grant } = await enrolled();
		const token = (await tokenFor(grant.refreshToken)).data.access_token;
		const r = await call(revokePOST, "/api/v2/code/cloud/revoke", null, {
			method: "POST",
			body: new URLSearchParams({ token: grant.refreshToken }).toString(),
			contentType: "application/x-www-form-urlencoded",
			routeId: "/api/v2/code/cloud/revoke",
		});
		expect(r.status).toBe(200);
		expect((await tokenFor(grant.refreshToken)).status).toBe(400);
		expect(await cloudLinkPrincipal(token)).toBeNull();
		// a revoke with garbage is harmless
		expect(
			(
				await call(revokePOST, "/api/v2/code/cloud/revoke", null, {
					method: "POST",
					body: "token=nope",
					contentType: "application/x-www-form-urlencoded",
					routeId: "/api/v2/code/cloud/revoke",
				})
			).status
		).toBe(200);
	});

	it("redeemEnrolment and tokenForCredential are the only doors: a credential is not a code and a code is not a credential", async () => {
		const { grant } = await enrolled();
		await expect(redeemEnrolment(grant.refreshToken)).rejects.toMatchObject({ status: 403 });
		const res = await tokenForCredential("cenrol_" + "b".repeat(43));
		expect(res.ok).toBe(false);
		expect(ObjectId.isValid(grant.machineId)).toBe(false); // the machine id is not an object id: no lookup by it anywhere
	});
});

// These set the re-key's state themselves: a run with it forced on leaves them out.
describe.each(process.env.PERSON_KEY_FORCE ? [] : ["running", "done"])(
	"both keys of one user, the re-key on (%s)",
	(stage) => {
		let user: Awaited<ReturnType<typeof person>>;
		let id: ObjectId;
		const gw = "gw-cloud";

		beforeEach(async () => {
			state.gateway = true;
			user = await person();
			id = user.user._id;
			await collections.users.updateOne({ _id: id }, { $set: { gatewayUserId: gw } });
			await enableRekey();
			if (stage === "done") {
				// A finished run has moved the grant `person()` made under the account id.
				await finishRekey();
				await collections.scheduleGrants.updateMany({ userId: id }, { $set: { userId: gw } });
			}
		});
		afterEach(async () => {
			state.gateway = false;
			await disableRekey();
		});

		const environment = async () => {
			await createFor(id);
			const row = await collections.cloudEnvironments.find().sort({ createdAt: -1 }).next();
			if (!row) throw new Error("no environment");
			return row;
		};
		const rekey = (userId: ObjectId | string) =>
			collections.cloudEnvironments.updateMany({}, { $set: { userId } as never });

		it("numbers a new environment past one stored under the account id", async () => {
			const first = await environment();
			await rekey(id);
			const second = await environment();
			expect([first.slot, second.slot]).toEqual([1, 2]);
			expect(second.userId).toBe(gw);
		});

		it("gives a token for a credential whichever key the row and the grant carry", async () => {
			const env = await environment();
			const credential = (await enrolEnvironment(env._id.toHexString())).refreshToken;
			// Running: the grant is still under the account id (`person()`), the environment under the
			// person key.
			expect((await tokenForCredential(credential)).ok).toBe(true);
			expect((await collections.cloudEnvTokens.findOne({}))?.userId).toBe(gw);
		});

		it("recognises a link token whichever key the two rows carry", async () => {
			const env = await environment();
			const credential = (await enrolEnvironment(env._id.toHexString())).refreshToken;
			await tokenForCredential(credential);
			const principal = () => cloudLinkPrincipal(state.accessToken, env.machineId);
			expect((await principal())?.userId).toEqual(id);
			await collections.cloudEnvTokens.updateMany({}, { $set: { userId: id } as never });
			expect((await principal())?.userId).toEqual(id);
			await rekey(id);
			await collections.cloudEnvTokens.updateMany({}, { $set: { userId: gw } as never });
			// Once the run is done, a lookup by person key no longer asks for the account id.
			expect((await principal())?.userId).toEqual(stage === "done" ? undefined : id);
		});

		it.each(["account id", "person key"])("unpairs a machine stored under the %s", async (key) => {
			const env = await environment();
			await collections.codeDevices.insertOne({
				_id: new ObjectId(),
				userId: key === "account id" ? id : gw,
				cloudEnvironmentId: env._id,
				machineId: env.machineId,
				status: "paired",
			} as never);
			await pastCreation(env._id.toHexString());
			await deleteFor(id, env._id.toHexString());
			expect((await collections.codeDevices.findOne({}))?.status).toBe("revoked");
		});
	}
);
