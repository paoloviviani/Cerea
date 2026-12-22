/**
 * The desktop app's own-machine call (appPairing.ts, ADR 0138). A connectors machine now pairs
 * itself at its first hello, so the app's record no longer decides anything: it is used up by that
 * hello, and the call still pairs a row that was waiting from before. The real route, the real
 * machine link and real Mongo; the machine is a fake over a real WebSocket. Rules: the session,
 * the deployment's switch, the sign-in's age, and that a coding-agent computer still waits for the
 * person's own Confirm.
 */
import { vi } from "vitest";

const overrides = vi.hoisted(
	() =>
		({
			PUBLIC_ORIGIN: "https://chat.example.org",
			LOCAL_CONNECTORS_ENABLED: "true",
			CODE_AGENTS_ENABLED: "true",
		}) as Record<string, string>
);

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		get config() {
			return new Proxy(actual.config, {
				get(target, prop, receiver) {
					if (typeof prop === "string" && prop in overrides) return overrides[prop];
					return Reflect.get(target, prop, receiver);
				},
			});
		},
	};
});

import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	cleanupTestData,
	createTestUser,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { APP_PAIRING_TTL_MS, consumeAppPairing } from "#lib/server/code/appPairing.ts";
import { FakeMachine } from "../../../../../../tests/fake-machine";
import { POST } from "../own-machine/+server";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let user: TestUser;
let machines: FakeMachine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

const principalFor = (owner: TestUser, machineId = randomUUID()): MachinePrincipal => ({
	userId: owner.user._id,
	sub: owner.user.hfUserId,
	iss: "http://fake-issuer.invalid",
	exp: Math.floor(Date.now() / 1000) + 3600,
	machineId,
	machineName: "laptop",
});

async function freshSignIn(owner: TestUser, at = new Date()) {
	await collections.sessions.updateOne(
		{ sessionId: owner.locals.sessionId },
		{ $set: { authTime: at } }
	);
}

beforeEach(async () => {
	overrides.LOCAL_CONNECTORS_ENABLED = "true";
	user = await createTestUser();
	await freshSignIn(user);
	principal = principalFor(user);
});

afterEach(async () => {
	for (const m of machines) m.close();
	machines = [];
	await collections.codeAppPairings.deleteMany({});
	await cleanupTestData();
});

function connectors(): FakeMachine {
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{},
		{
			backends: [],
			machine: { mode: "connectors", capabilities: { mcp: true } },
			mcp: { servers: [] },
		}
	);
	machines.push(m);
	return m;
}

function agents(): FakeMachine {
	const m = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {}, {});
	machines.push(m);
	return m;
}

const pairings = (owner: TestUser = user) =>
	collections.codeAppPairings.countDocuments({ userId: owner.user._id });

const ask = (body: unknown, owner: TestUser | null = user, contentType = "application/json") =>
	testRequest(POST, {
		method: "POST",
		path: "/api/v2/local-connectors/own-machine",
		headers: { "content-type": contentType },
		body: typeof body === "string" ? body : JSON.stringify(body),
		locals: owner ? owner.locals : ({} as TestUser["locals"]),
	});

describe("the desktop app's own pairing", () => {
	it("lets the named connectors machine in paired, with no Confirm", async () => {
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ paired: false });

		const { status } = await connectors().hello();
		expect(status).toBe("paired");
		const row = await collections.codeDevices.findOne({ machineId: principal.machineId });
		expect(row?.status).toBe("paired");
		expect(row?.pairedAt).toBeInstanceOf(Date);
	});

	it("uses the expectation up at the machine's first hello", async () => {
		await ask({ machineId: principal.machineId });
		expect(await pairings()).toBe(1);
		await connectors().hello();
		expect(await pairings()).toBe(0);
	});

	it("no longer decides anything: a connectors computer the app did not name arrives paired too", async () => {
		await ask({ machineId: randomUUID() });
		const { status } = await connectors().hello();
		expect(status).toBe("paired");
	});

	it("pairs a connectors computer with no expectation at all, and another user's record changes nothing", async () => {
		const other = await createTestUser();
		await freshSignIn(other);
		await ask({ machineId: principal.machineId }, other);
		const { status } = await connectors().hello();
		expect(status).toBe("paired");
		// Only the record of the user who connected is used up.
		expect(await pairings(other)).toBe(1);
		expect(await pairings(user)).toBe(0);
	});

	it("an expired expectation is not consumable, and the machine is paired anyway", async () => {
		await ask({ machineId: principal.machineId });
		await collections.codeAppPairings.updateOne(
			{ machineId: principal.machineId },
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		);
		expect(await consumeAppPairing(user.user._id, principal.machineId)).toBe(false);
		await ask({ machineId: principal.machineId });
		await collections.codeAppPairings.updateOne(
			{ machineId: principal.machineId },
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		);
		const { status } = await connectors().hello();
		expect(status).toBe("paired");
		expect(APP_PAIRING_TTL_MS).toBe(10 * 60_000);
	});

	it("never pairs a coding-agent computer: that stays an explicit Confirm", async () => {
		await ask({ machineId: principal.machineId });
		const { status } = await agents().hello();
		expect(status).toBe("pending");
	});

	it("pairs the legacy pending row of a machine that connected first", async () => {
		const m = connectors();
		const { status } = await m.hello();
		expect(status).toBe("paired");
		// The row an older Cerea left waiting.
		await collections.codeDevices.updateOne(
			{ machineId: principal.machineId },
			{ $set: { status: "pending" }, $unset: { pairedAt: "" } }
		);
		const res = await ask({ machineId: principal.machineId });
		expect(await res.json()).toEqual({ paired: true });
		await m.waitForPaired();
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.status
		).toBe("paired");
	});

	it("does not bring back a computer that was removed", async () => {
		await connectors().hello();
		await collections.codeDevices.updateOne(
			{ machineId: principal.machineId },
			{ $set: { status: "revoked" } }
		);
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(409);
	});

	it("needs a signed-in user", async () => {
		const res = await ask({ machineId: principal.machineId }, null);
		expect([401, 403]).toContain(res.status);
		expect(await pairings()).toBe(0);
	});

	it("takes the user from the session, never from the body", async () => {
		const other = await createTestUser();
		await ask({ machineId: principal.machineId, userId: other.user._id.toString() });
		const row = await collections.codeAppPairings.findOne({ machineId: principal.machineId });
		expect(String(row?.userId)).toBe(String(await writeOwnerKey(user.user._id)));
	});

	it("a sign-in older than 7 days still gets the app its answer, but labels nothing app", async () => {
		await freshSignIn(user, new Date(Date.now() - 8 * 24 * 3600_000));
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ paired: false });
		expect(await pairings()).toBe(0);
		// The machine is paired by its own hello, whatever the sign-in's age, as `hello`.
		expect((await connectors().hello()).status).toBe("paired");
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.pairedVia
		).toBe("hello");
	});

	it("does not upgrade a self-paired computer to app on a stale sign-in", async () => {
		await connectors().hello();
		await freshSignIn(user, new Date(Date.now() - 8 * 24 * 3600_000));
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(200);
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.pairedVia
		).toBe("hello");
	});

	it("asks for a fresh sign-in only to pair a legacy pending row", async () => {
		const m = connectors();
		await m.hello();
		await collections.codeDevices.updateOne(
			{ machineId: principal.machineId },
			{ $set: { status: "pending" }, $unset: { pairedAt: "" } }
		);
		await freshSignIn(user, new Date(Date.now() - 8 * 24 * 3600_000));
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ code: "reauth_required" });
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.status
		).toBe("pending");
	});

	it("records how a row was paired: app with an expectation, hello without, approve for a legacy row", async () => {
		await ask({ machineId: principal.machineId });
		await connectors().hello();
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.pairedVia
		).toBe("app");

		const second = principalFor(user);
		principal = second;
		await connectors().hello();
		expect(
			(await collections.codeDevices.findOne({ machineId: second.machineId }))?.pairedVia
		).toBe("hello");

		await collections.codeDevices.updateOne(
			{ machineId: second.machineId },
			{ $set: { status: "pending" }, $unset: { pairedAt: "", pairedVia: "" } }
		);
		await ask({ machineId: second.machineId });
		expect(
			(await collections.codeDevices.findOne({ machineId: second.machineId }))?.pairedVia
		).toBe("approve");
	});

	it("vouches for its own computer that paired itself before the ask arrived", async () => {
		await connectors().hello();
		const row = () => collections.codeDevices.findOne({ machineId: principal.machineId });
		expect((await row())?.pairedVia).toBe("hello");

		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ paired: true });
		expect((await row())?.pairedVia).toBe("app");
		expect((await row())?.status).toBe("paired");
	});

	it("does not vouch for a coding-agent computer", async () => {
		await agents().hello();
		await ask({ machineId: principal.machineId });
		const row = await collections.codeDevices.findOne({ machineId: principal.machineId });
		expect(row?.status).toBe("pending");
		expect(row?.pairedVia).toBeUndefined();
	});

	it("does not vouch for another user's computer", async () => {
		const other = await createTestUser();
		await connectors().hello();
		await freshSignIn(other);
		const res = await ask({ machineId: principal.machineId }, other);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ paired: false });
		expect(
			(await collections.codeDevices.findOne({ machineId: principal.machineId }))?.pairedVia
		).toBe("hello");
		expect(await pairings(other)).toBe(1);
	});

	it("is refused when the deployment has local connectors off, and records nothing", async () => {
		overrides.LOCAL_CONNECTORS_ENABLED = "false";
		const res = await ask({ machineId: principal.machineId });
		expect(res.status).toBe(404);
		expect(await pairings()).toBe(0);
	});

	it("rejects a body that is not JSON or names no machine", async () => {
		expect((await ask({ machineId: "" })).status).toBe(400);
		expect((await ask({ machineId: "a b; drop" })).status).toBe(400);
		expect((await ask({})).status).toBe(400);
		// a form post (the shape a cross-site page can send) is refused before it reaches the route
		expect([400, 403]).toContain((await ask("machineId=x", user, "text/plain")).status);
	});
});
