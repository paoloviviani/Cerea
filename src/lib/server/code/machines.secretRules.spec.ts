/**
 * Secret rules (C175): `outside: "rules"` in the Auto map reaches only a galopin whose hello says
 * `secretRules`. An older galopin reads every word but "run" as "ask" (fail closed), but Cerea does not
 * rely on that alone: it sends "ask" for that row to a machine that does not advertise the word, so the
 * user answers its outside cards. Driven against a fake machine over a real WebSocket.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const { ready } = await import("$lib/server/database");
const { createTestUser, cleanupTestData } = await import("$lib/server/api/__tests__/testHelpers");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { testRequest } = await import("$lib/server/__tests__/testRequest");
const { acceptMachineConnection, MachineLink, autoClassesForMachine } =
	await import("$lib/server/code/machines");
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

async function pairedMachine(secretRules: boolean) {
	const machine = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{},
		{
			machine: { capabilities: secretRules ? { files: true, secretRules: true } : { files: true } },
		}
	);
	open.push(machine);
	machine.onOp("session.setPermissionMode", () => ({}));
	const { deviceId } = await machine.hello();
	const res = await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${deviceId}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: user.locals,
	});
	expect(res.status).toBe(200);
	await machine.waitForPaired();
	return { machine, deviceId };
}

const MAP = {
	edit: "run",
	command: "ask",
	web: "run",
	outside: "rules",
	secrets: "ask",
	agents: "run",
	tools: "run",
	loop: "ask",
} as const;

function sentMap(machine: InstanceType<typeof FakeMachine>) {
	const last = machine.opLog.filter((o) => o.op === "session.setPermissionMode").at(-1);
	return (last?.args as { autoClasses?: Record<string, string> }).autoClasses;
}

describe("the Auto map sent to a machine", () => {
	it("keeps outside: rules for a galopin that advertises secretRules", async () => {
		const { machine, deviceId } = await pairedMachine(true);
		await new MachineLink(deviceId).sessionSetPermissionMode({
			sessionId: "s1",
			mode: "ask",
			autoClasses: MAP,
		});
		expect(sentMap(machine)?.outside).toBe("rules");
		expect(autoClassesForMachine(deviceId, MAP)).toEqual(MAP);
	});

	it("sends ask for outside to a galopin that does not (an older one), never run", async () => {
		const { machine, deviceId } = await pairedMachine(false);
		await new MachineLink(deviceId).sessionSetPermissionMode({
			sessionId: "s1",
			mode: "ask",
			autoClasses: MAP,
		});
		expect(sentMap(machine)).toEqual({ ...MAP, outside: "ask" });
		expect(new MachineLink(deviceId).autoClassesOnWire(MAP).outside).toBe("ask");
	});

	it("leaves the other values alone on any machine, and asks for a machine that is not connected", async () => {
		const { deviceId } = await pairedMachine(false);
		const run = { ...MAP, outside: "run" } as const;
		expect(autoClassesForMachine(deviceId, run)).toEqual(run);
		expect(autoClassesForMachine(deviceId, undefined)).toBeUndefined();
		expect(autoClassesForMachine("not-connected", MAP)?.outside).toBe("ask");
	});
});
