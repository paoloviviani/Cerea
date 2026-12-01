/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- a spec over untyped JSON bodies and rows it has just inserted */
/**
 * Cloud environments (ADR 0130), through the real `handle` hook and a real Mongo: the signed-in
 * API is keyed by the session's user alone, the three sessionless calls a container makes
 * authenticate by their own secret, and the one-time code is single-use, short-lived and bound.
 *
 * The sandbox manager is a stub that behaves like the real one (one machine per owner, keyed by
 * the owner header); the user's background grant is stubbed at `accessTokenFor`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import { cleanupTestData, createTestUser } from "$lib/server/api/__tests__/testHelpers";
import { testRequest } from "$lib/server/__tests__/testRequest";

const state = vi.hoisted(() => ({
	machines: "true",
	adminSwitch: undefined as string | undefined,
	grant: true,
	accessToken: "idp-access-token-1",
	manager: {
		machines: new Map<string, { state: "running" | "stopped" }>(),
		calls: [] as { method: string; path: string; owner: string | null; body: unknown }[],
		runsc: true,
		failCreate: false,
	},
}));

// The deployment's switches and addresses, as `settings.ts` reads them (that module has its own spec).
vi.mock("$lib/server/code/cloud/settings", () => ({
	machinesDeployed: () => state.machines === "true",
	adminAllowsCloudEnvironments: () => state.adminSwitch !== "false",
	cloudEnvironmentsEnabled: () => state.machines === "true" && state.adminSwitch !== "false",
	cloudEnvironmentsOffReason: () =>
		state.machines !== "true" ? "not_deployed" : state.adminSwitch === "false" ? "admin_off" : null,
	cloudCereaUrl: () => "https://cerea.example.org",
	cloudGatewayUrl: () => "https://gateway.example.org/v1",
}));
vi.mock("$lib/server/sandbox/boot", () => ({
	sandboxSettings: () => ({
		config: { mode: "local", url: "http://manager.test", token: "manager-token-0123456789" },
		mode: "local",
		problems: [],
	}),
	logSandboxAtBoot: () => {},
}));
vi.mock("$lib/server/schedules/grants", async (orig) => {
	const actual = await orig<typeof import("$lib/server/schedules/grants")>();
	return {
		...actual,
		hasGrant: async () => state.grant,
		accessTokenFor: async () => {
			if (!state.grant) throw new actual.GrantMissingError();
			return { value: state.accessToken, expiresAt: new Date(Date.now() + 600_000) };
		},
	};
});

import { GET as statusGET, POST as createPOST, DELETE as envDELETE } from "./+server";
import { GET as availabilityGET } from "./availability/+server";
import { POST as stopPOST } from "./stop/+server";
import { POST as startPOST } from "./start/+server";
import { POST as enrolPOST } from "./enrol/+server";
import { POST as tokenPOST } from "./token/+server";
import { POST as revokePOST } from "./revoke/+server";
import {
	ENROLMENT_TTL_MS,
	cloudLinkPrincipal,
	redeemEnrolment,
	tokenForCredential,
} from "$lib/server/code/cloud/environments";
import { authenticateMachineRequest } from "$lib/server/code/machineAuth";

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
		const view = (o: string) => ({
			id: "a".repeat(24),
			kind: "machine",
			owner: o,
			state: state.manager.machines.get(o)?.state ?? "stopped",
			runtime: "runsc",
			limits: { memory_mb: 4096, cpus: 2, pids: 1024, disk_mb: 10240 },
			usage: { disk_mb: 12 },
			idle_stop_minutes: 60,
		});
		if (url.pathname === "/v1/health") {
			return json(200, {
				status: "ok",
				machines: true,
				machines_detail: {
					enabled: true,
					runtime: "runsc",
					runsc_registered: state.manager.runsc,
					ready: true,
				},
			});
		}
		if (!owner) return json(400, { error: { code: "owner_required" } });
		if (url.pathname === "/v1/leases" && method === "POST") {
			if (state.manager.failCreate)
				return json(503, { error: { code: "sandbox_start_failed", message: "no" } });
			if (state.manager.machines.has(owner))
				return json(409, { error: { code: "machine_exists", message: "x" } });
			state.manager.machines.set(owner, { state: "running" });
			return json(201, view(owner));
		}
		const m = state.manager.machines.get(owner);
		if (!m) return json(404, { error: { code: "no_such_machine", message: "none" } });
		if (url.pathname === "/v1/machine" && method === "GET") return json(200, view(owner));
		if (url.pathname === "/v1/machine" && method === "DELETE") {
			state.manager.machines.delete(owner);
			return new Response(null, { status: 204 });
		}
		if (url.pathname === "/v1/machine/stop") {
			m.state = "stopped";
			return json(200, view(owner));
		}
		if (url.pathname === "/v1/machine/start") {
			m.state = "running";
			return json(200, view(owner));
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
	options: { method?: string; body?: BodyInit; contentType?: string; routeId?: string } = {}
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

const mine = (p: { cookie: string }) => ({
	create: () => call(createPOST, "/api/v2/code/cloud", p.cookie, { method: "POST" }),
	status: () => call(statusGET, "/api/v2/code/cloud", p.cookie),
	stop: () => call(stopPOST, "/api/v2/code/cloud/stop", p.cookie, { method: "POST" }),
	start: () => call(startPOST, "/api/v2/code/cloud/start", p.cookie, { method: "POST" }),
	del: () => call(envDELETE, "/api/v2/code/cloud", p.cookie, { method: "DELETE" }),
	availability: () => call(availabilityGET, "/api/v2/code/cloud/availability", p.cookie),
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

/** The one-time code the manager was given when the environment was created. */
function codeSentToManager(): string {
	const create = state.manager.calls.find((c) => c.path === "/v1/leases" && c.method === "POST");
	return (create?.body as { enrolment: { code: string } }).enrolment.code;
}

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	state.machines = "true";
	state.adminSwitch = undefined;
	state.grant = true;
	state.accessToken = "idp-access-token-1";
	state.manager.machines.clear();
	state.manager.calls.length = 0;
	state.manager.runsc = true;
	state.manager.failCreate = false;
	stubManager();
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all([
		collections.cloudEnvironments.deleteMany({}),
		collections.cloudEnvTokens.deleteMany({}),
		collections.scheduleGrants.deleteMany({}),
		collections.codeDevices.deleteMany({}),
		collections.codeAudit.deleteMany({}),
	]);
	await cleanupTestData();
});

describe("the signed-in API: owner scoping", () => {
	it("creates one environment per user, and answers its status and availability", async () => {
		const a = mine(await person());
		const created = await a.create();
		expect(created.status).toBe(201);
		expect(created.data.environment.state).toBe("starting");
		expect((await a.create()).status).toBe(409);
		const status = await a.status();
		expect(status.data.environment.id).toBe(created.data.environment.id);
		const avail = await a.availability();
		expect(avail.data).toMatchObject({
			enabled: true,
			manager: { reachable: true, runscRegistered: true },
			gatewayAccess: { available: true },
		});
		// the manager was asked once, for this user's id, with a code and the address the container reaches
		const create = state.manager.calls.find((c) => c.path === "/v1/leases")!;
		expect((create.body as any).enrolment.url).toBe("https://cerea.example.org");
		expect(codeSentToManager()).toMatch(/^cenrol_/);
	});

	it("a user acts only on their own environment: another user sees none and cannot stop, start or delete it", async () => {
		const alice = await person();
		const bob = await person();
		await mine(alice).create();
		const b = mine(bob);
		expect((await b.status()).data.environment).toBeNull();
		for (const r of [await b.stop(), await b.start(), await b.del()]) expect(r.status).toBe(404);
		// nothing of Alice's moved: still running on the manager, still hers at Cerea
		expect(state.manager.machines.get(alice.user._id.toHexString())?.state).toBe("running");
		expect(await collections.cloudEnvironments.countDocuments({ userId: alice.user._id })).toBe(1);
		expect((await mine(alice).status()).data.environment).not.toBeNull();
		// and a call with no session at all
		expect((await call(statusGET, "/api/v2/code/cloud", null)).status).toBe(401);
		expect((await call(createPOST, "/api/v2/code/cloud", null, { method: "POST" })).status).toBe(
			401
		);
	});

	it("stop and start keep the environment; delete removes it, unpairs its machine and revokes its credential", async () => {
		const p = await person();
		const a = mine(p);
		await a.create();
		const code = codeSentToManager();
		const grant = (await enrol(code)).data;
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

		expect((await a.stop()).data.environment.state).toBe("stopped");
		expect((await a.start()).status).toBe(200);
		// enrolled already: a start sends no new code
		const starts = state.manager.calls.filter((c) => c.path === "/v1/machine/start");
		expect((starts[0].body as any).enrolment).toBeUndefined();

		expect((await a.del()).status).toBe(200);
		expect(state.manager.machines.size).toBe(0);
		expect(await collections.cloudEnvironments.countDocuments({})).toBe(0);
		expect((await collections.codeDevices.findOne({ machineId: grant.machineId }))?.status).toBe(
			"revoked"
		);
		expect(await collections.cloudEnvTokens.countDocuments({})).toBe(0);
		// the credential and the token both stopped working
		expect((await tokenFor(grant.refreshToken)).status).toBe(400);
		expect(await cloudLinkPrincipal(token)).toBeNull();
		expect((await a.status()).data.environment).toBeNull();
		// a new one can be made
		expect((await a.create()).status).toBe(201);
	});

	it("a start of an environment that never enrolled mints a fresh code and the old one stops working", async () => {
		const a = mine(await person());
		await a.create();
		const first = codeSentToManager();
		await a.stop();
		await a.start();
		const second = (
			state.manager.calls.filter((c) => c.path === "/v1/machine/start")[0].body as any
		).enrolment.code as string;
		expect(second).not.toBe(first);
		expect((await enrol(first)).status).toBe(403);
		expect((await enrol(second)).status).toBe(200);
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
	});
});

describe("the deployment and administrator switches", () => {
	it("is off unless the operator deployed it: availability says so, create and start answer 404", async () => {
		state.machines = "false";
		const p = await person();
		const a = mine(p);
		expect((await a.availability()).data).toMatchObject({ enabled: false, reason: "not_deployed" });
		expect((await a.create()).status).toBe(404);
		expect((await a.start()).status).toBe(404);
		expect(state.manager.calls).toHaveLength(0);
		// and an enrolment code is refused when the feature is off
		expect((await enrol("cenrol_" + "a".repeat(43))).status).toBe(403);
	});

	it("the administrator can turn it off: no new environments, no starts, no tokens; the owner can still delete", async () => {
		const p = await person();
		const a = mine(p);
		await a.create();
		const grant = (await enrol(codeSentToManager())).data;
		state.adminSwitch = "false";
		expect((await a.availability()).data).toMatchObject({ enabled: false, reason: "admin_off" });
		expect((await a.start()).status).toBe(404);
		expect((await tokenFor(grant.refreshToken)).status).toBe(400);
		expect((await a.del()).status).toBe(200);
		state.adminSwitch = "false";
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
		expect(rows.find((r) => r.machineId === a.machineId)!.userId.equals(alice.user._id)).toBe(true);
		expect(rows.find((r) => r.machineId === b.machineId)!.userId.equals(bob.user._id)).toBe(true);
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
