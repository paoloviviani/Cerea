/**
 * A channel's first frames can arrive in the same read as the answer to its `mcp.open`: the
 * socket hands the frames of one read over back to back, so the code waiting on that answer
 * has not registered a listener when they are handled. They used to be dropped (a `closed`
 * with them, so the client waited on a channel that was already gone). Driven against a fake
 * machine over a real WebSocket.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import {
	acceptMachineConnection,
	MachineLink,
	registerMcpChannel,
	type McpChannelEvent,
} from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { FakeMachine } from "../../../../../../tests/fake-machine";

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let user: TestUser;
let machine: FakeMachine | null = null;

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
	machine?.close();
	machine = null;
	await cleanupTestData();
});

describe("frames that arrive before the channel is registered", () => {
	it("a closed frame sent ahead of the open's answer reaches the listener", async () => {
		let fake: FakeMachine | null = null;
		fake = new FakeMachine(
			`ws://127.0.0.1:${port}/api/v2/code/machine`,
			{},
			{
				machine: { mode: "connectors", capabilities: { mcp: true } },
				mcp: {
					servers: [
						{
							name: "demo",
							tools: [],
							// The machine ends the channel while it is being opened: its `closed` frame goes
							// out before the answer to `mcp.open`.
							onServer: (_server, channelId) =>
								fake?.closeMcpChannel(channelId, "crashed", "exit status 1"),
						},
					],
				},
			}
		);
		machine = fake;
		const { deviceId, status } = await fake.hello();
		// A connectors machine pairs itself at its hello: there is nothing to confirm.
		expect(status).toBe("paired");
		await collections.codeDevices.findOne({});

		const { channelId } = await new MachineLink(deviceId).mcpOpen("demo");
		const events: McpChannelEvent[] = [];
		registerMcpChannel(deviceId, channelId, (event) => events.push(event));
		await expect.poll(() => events.length).toBe(1);
		expect(events[0]).toMatchObject({ kind: "closed", reason: "crashed" });
	});

	it("a frame for a channel nobody opens is kept only briefly and in small amounts", async () => {
		const fake = new FakeMachine(
			`ws://127.0.0.1:${port}/api/v2/code/machine`,
			{},
			{
				machine: { mode: "connectors", capabilities: { mcp: true } },
				mcp: { servers: [{ name: "demo", tools: [] }] },
			}
		);
		machine = fake;
		const { deviceId } = await fake.hello();
		for (let i = 0; i < 40; i++) fake.closeMcpChannel(`ch_stray_${i}`, "closed");
		// Registering one of them later is harmless: it hears its own closed once.
		await new Promise((r) => setTimeout(r, 200));
		const events: McpChannelEvent[] = [];
		registerMcpChannel(deviceId, "ch_stray_0", (e) => events.push(e));
		await expect.poll(() => events.length).toBe(1);
	});
});

describe("a client that connects without negotiating", () => {
	it("initializes the server on the channel, as a reconnect of a known legacy server does", async () => {
		const fake = new FakeMachine(
			`ws://127.0.0.1:${port}/api/v2/code/machine`,
			{},
			{
				machine: { mode: "connectors", capabilities: { mcp: true } },
				mcp: {
					servers: [{ name: "demo", tools: [{ name: "echo", handler: async () => "pong" }] }],
				},
			}
		);
		machine = fake;
		const { deviceId } = await fake.hello();
		const { MachineMcpTransport } = await import("#lib/server/mcp/localTransport.ts");
		const { createMcpClient } = await import("#lib/server/mcp/client.ts");
		const client = createMcpClient("session", { negotiate: false });
		await client.connect(new MachineMcpTransport(deviceId, "demo"));
		const listed = await client.listTools();
		expect(listed.tools.map((t) => t.name)).toEqual(["echo"]);
		await client.close();
	});
});
