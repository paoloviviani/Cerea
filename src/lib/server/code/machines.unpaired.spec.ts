/**
 * Server-initiated work on a machine that is not paired yet (audit L3): its events start no
 * reviewer run and no push, and the link answers no op for the server. Once the browser
 * confirms it, both work. Driven against a fake machine over a real WebSocket.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

const observed = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/push/watch.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/push/watch.ts")>()),
	observeMachineEvent: observed,
}));

const { ready } = await import("#lib/server/database.ts");
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { acceptMachineConnection, MachineLink } = await import("#lib/server/code/machines.ts");
const { FakeMachine } = await import("../../../../tests/fake-machine");
const { PATCH: devicesPATCH } = await import("../../../routes/api/v2/code/devices/+server");

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let user: TestUser;
let principal: Parameters<typeof acceptMachineConnection>[2];
const open: Array<InstanceType<typeof FakeMachine>> = [];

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

beforeEach(async () => {
	observed.mockClear();
	user = await createTestUser();
	principal = {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "fake machine",
	};
});

afterEach(async () => {
	for (const m of open.splice(0)) m.close();
	await cleanupTestData();
});

const ask = {
	kind: "permission.asked" as const,
	request: {
		id: "perm-1",
		sessionId: "s1",
		tool: "bash",
		title: "run",
		patterns: ["ls"],
		metadata: {},
		always: [],
	},
};

describe("a machine that is not paired", () => {
	it("starts no reviewer or push from its events, and the server can call nothing on it", async () => {
		const machine = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
		open.push(machine);
		const { deviceId, status } = await machine.hello();
		expect(status).toBe("pending");

		machine.pushEvent("s1", ask);
		await new Promise((r) => setTimeout(r, 150));
		expect(observed).not.toHaveBeenCalled();

		await expect(new MachineLink(deviceId).workspaceList()).rejects.toThrow(/not confirmed/);

		// Confirmed in the browser: events are observed and ops go through.
		const res = await testRequest(devicesPATCH, {
			method: "PATCH",
			path: `/api/v2/code/devices?id=${deviceId}`,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "confirm" }),
			locals: user.locals,
		});
		expect(res.status).toBe(200);
		await machine.waitForPaired();
		machine.pushEvent("s1", { ...ask, request: { ...ask.request, id: "perm-2" } });
		await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
	});
});

describe("a connectors machine that gains coding agents (same machine id)", () => {
	const url = () => `ws://127.0.0.1:${port}/api/v2/code/machine`;
	const confirm = (deviceId: string, locals: typeof user.locals) =>
		testRequest(devicesPATCH, {
			method: "PATCH",
			path: `/api/v2/code/devices?id=${deviceId}`,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "confirm" }),
			locals,
		});

	it("stays one row, goes back to pending for agents, and Confirm in the Agents panel pairs it", async () => {
		const first = new FakeMachine(
			url(),
			{},
			{ machine: { mode: "connectors", capabilities: { mcp: true } } }
		);
		open.push(first);
		const hello1 = await first.hello();
		// A connectors machine is paired by its own first hello (machines.connectorsOnly.spec.ts).
		expect(hello1.status).toBe("paired");
		const { collections } = await import("#lib/server/database.ts");
		first.close();
		await new Promise((r) => setTimeout(r, 100));

		// The same machine id comes back with coding agents on.
		const agents = new FakeMachine(url(), {}, {});
		open.push(agents);
		const hello2 = await agents.hello();
		expect(hello2.deviceId).toBe(hello1.deviceId);
		expect(hello2.status).toBe("pending");
		const rows = await collections.codeDevices.find({ userId: user.user._id }).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0].status).toBe("pending");
		expect(rows[0].pairedAt).toBeUndefined();
		expect(rows[0].machine?.mode).not.toBe("connectors");

		// Unconfirmed: the server calls nothing on it; its events are not observed.
		await expect(new MachineLink(hello2.deviceId).workspaceList()).rejects.toThrow(/not confirmed/);
		agents.pushEvent("s1", ask);
		await new Promise((r) => setTimeout(r, 150));
		expect(observed).not.toHaveBeenCalled();

		// The connectors approval door is closed to it now: it is an agent machine.
		const wrongDoor = await testRequest(
			(await import("../../../routes/api/v2/local-connectors/machines/[id]/+server")).PATCH,
			{
				method: "PATCH",
				path: `/api/v2/local-connectors/machines/${hello2.deviceId}`,
				params: { id: hello2.deviceId },
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "confirm" }),
				locals: user.locals,
			}
		);
		expect(wrongDoor.status).toBe(404);

		expect((await confirm(hello2.deviceId, user.locals)).status).toBe(200);
		await agents.waitForPaired();
		const after = await collections.codeDevices.findOne({ userId: user.user._id });
		expect(after?.status).toBe("paired");
	});

	it("does not demote a connectors machine that stays connectors, and another user cannot take the device", async () => {
		const a = new FakeMachine(
			url(),
			{},
			{ machine: { mode: "connectors", capabilities: { mcp: true } } }
		);
		open.push(a);
		const h1 = await a.hello();
		expect(h1.status).toBe("paired");
		const { collections } = await import("#lib/server/database.ts");
		const { ObjectId } = await import("mongodb");
		a.close();
		await new Promise((r) => setTimeout(r, 100));
		const again = new FakeMachine(
			url(),
			{},
			{ machine: { mode: "connectors", capabilities: { mcp: true } } }
		);
		open.push(again);
		expect((await again.hello()).status).toBe("paired");
		again.close();
		await new Promise((r) => setTimeout(r, 100));

		// Another user presenting the same machine id gets their own pending row, never this one.
		const other = await createTestUser();
		const mine = principal;
		principal = { ...principal, userId: other.user._id, sub: other.user.hfUserId };
		const stranger = new FakeMachine(url(), {}, {});
		open.push(stranger);
		const h3 = await stranger.hello();
		principal = mine;
		expect(h3.deviceId).not.toBe(h1.deviceId);
		expect(h3.status).toBe("pending");
		const original = await collections.codeDevices.findOne({ _id: new ObjectId(h1.deviceId) });
		expect(String(original?.userId)).toBe(String(await writeOwnerKey(user.user._id)));
		expect(original?.status).toBe("paired");
	});
});
