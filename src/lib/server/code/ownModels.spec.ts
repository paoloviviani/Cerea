/**
 * "Allow models outside Pystino" (ADR 0180 item 6): off by default, told to computers in the
 * welcome, followed at once, and enforced by Cerea whatever a computer's hello says. Driven
 * against a fake machine over a real WebSocket, on a deployment with a gateway.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ on: true }));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<object>()),
	isGatewayPreset: () => gateway.on,
}));
// The machine's sign-in is not this spec's subject: a gateway would be asked about it.
vi.mock("#lib/server/code/machineAuth.ts", async (original) => ({
	...(await original<object>()),
	resolveMachineUser: async () => ({ ok: true }),
}));
vi.mock("#lib/server/admin.ts", () => ({
	requireAdmin: vi.fn(async () => ({ email: "admin@example.org", isAdmin: true })),
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { acceptMachineConnection, MachineLink, startMachineRevalidationLoop } =
	await import("#lib/server/code/machines.ts");
const { ownModelsAllowed, setDeploymentOwnModels } = await import("#lib/server/code/ownModels.ts");
const { modelDrivable } = await import("#lib/server/code/agentSessions.ts");
const { FakeMachine, emptyModel } = await import("../../../../tests/fake-machine");
const { PATCH: devicesPATCH } = await import("../../../routes/api/v2/code/devices/+server");
const { PUT } = await import("../../../routes/api/v2/admin/own-models/+server");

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
	startMachineRevalidationLoop();
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
	gateway.on = true;
	await database.collections.agentReviewConfig.deleteMany({});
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
	await database.collections.agentReviewConfig.deleteMany({});
	await cleanupTestData();
});

/** A computer that keeps its own providers, as a galopin from before the switch says it. */
async function pairedMachine() {
	const model = emptyModel();
	model.workspaces = [{ id: "w1", name: "repo", path: "/repo" } as never];
	model.models = [
		{ id: "opencode/free", label: "Free", providerId: "opencode" },
		{ id: "pystino/a", label: "A", providerId: "pystino" },
	];
	const machine = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{},
		{ policy: { workspaceRoots: [], allowFreeModels: true } },
		model
	);
	open.push(machine);
	const { deviceId } = await machine.hello();
	// The confirm is the user's click: who may use coding agents is not this spec's subject.
	gateway.on = false;
	await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${deviceId}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: user.locals,
	});
	gateway.on = true;
	await machine.waitForPaired();
	return { machine, deviceId };
}

const closed = (machine: InstanceType<typeof FakeMachine>) =>
	new Promise<number>((resolve) => machine.ws.once("close", (code) => resolve(code)));

const put = (enabled: boolean) =>
	PUT({
		locals: {},
		request: new Request("http://localhost/x", {
			method: "PUT",
			body: JSON.stringify({ enabled }),
		}),
	} as never);

const device = { policy: { workspaceRoots: [], allowFreeModels: true } };

describe("the switch", () => {
	it("is off by default, and on without a gateway, where there is nothing to force", async () => {
		expect(await ownModelsAllowed()).toBe(false);
		gateway.on = false;
		expect(await ownModelsAllowed()).toBe(true);
	});

	it("is told in the welcome, and closes the links that were told otherwise", async () => {
		const first = await pairedMachine();
		expect(first.machine.features).toMatchObject({ ownModels: false });
		const gone = closed(first.machine);
		await put(true);
		expect(await gone).toBe(1012);

		const second = await pairedMachine();
		expect(second.machine.features).toMatchObject({ ownModels: true });
		const goneAgain = closed(second.machine);
		await put(false);
		expect(await goneAgain).toBe(1012);
	});
});

describe("Cerea's own refusal, whatever the hello says", () => {
	it("does not accept another provider's model while off", async () => {
		const { deviceId } = await pairedMachine();
		const link = new MachineLink(deviceId);
		expect(await modelDrivable(link, device, "opencode/free")).toEqual({
			ok: false,
			reason: "policy",
		});
		expect(await modelDrivable(link, device, "pystino/a")).toEqual({ ok: true });
		await setDeploymentOwnModels(true);
	});

	it("sends no turn to a session on another provider's model", async () => {
		const { machine, deviceId } = await pairedMachine();
		let model = "opencode/free";
		machine.onOp("session.get", () => ({
			session: { id: "s1", workspaceId: "w1", backend: "opencode", modelId: model },
		}));
		const link = new MachineLink(deviceId);
		await expect(link.sessionPrompt({ sessionId: "s1", text: "hi" })).rejects.toThrow(
			"Your administrator allows only Pystino's models."
		);
		await expect(link.sessionCompact({ sessionId: "s1" })).rejects.toThrow("Pystino");
		expect(machine.opLog.map((o) => o.op)).not.toContain("session.prompt");
		model = "pystino/a";
		await link.sessionPrompt({ sessionId: "s1", text: "hi" });
		expect(machine.opLog.map((o) => o.op)).toContain("session.prompt");
	});
});
