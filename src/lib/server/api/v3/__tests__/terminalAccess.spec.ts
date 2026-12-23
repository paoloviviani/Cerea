/**
 * How long an app's open terminal can stand on the right to coding agents, with the real check and
 * a fake gateway: asking for a ticket asks the gateway, an open socket is held to what this
 * process has heard, and it ends at its lifetime.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocket, WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	const set: Record<string, unknown> = {
		OPENAI_BASE_URL: "http://gateway.invalid/v1",
		USE_USER_TOKEN: true,
		CODE_AGENTS_ENABLED: true,
		CODE_TERMINAL_ENABLED: true,
	};
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => (key in set ? set[key as string] : Reflect.get(target, key)),
		}),
	};
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { forgetGatewaySession } = await import("#lib/server/gatewaySession.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const { handleTerminalUpgrade, _setRecheckIntervalMsForTests, _setAppSocketLifetimeMsForTests } =
	await import("#lib/server/code/terminalServer.ts");
const { TERMINAL_CONNECT_PATH, TERMINAL_CLOSE_ACCESS_ENDED, TERMINAL_CLOSE_RECONNECT } =
	await import("#lib/api/v3/terminalSocket.ts");
const { call } = await import("./apiHarness.ts");
const terminals = await import("../../../../../routes/api/v3/terminals/+server.ts");
const tickets = await import("../../../../../routes/api/v3/terminals/ticket/+server.ts");
const me = await import("../../../../../routes/api/v3/me/+server.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let user: Awaited<ReturnType<typeof createTestUser>>;
let principal: Parameters<typeof acceptMachineConnection>[2];
let codeAgents = true;
const machines: InstanceType<typeof FakeMachine>[] = [];
const sockets: WebSocket[] = [];

beforeAll(async () => {
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		if (!req.headers["x-test-machine"]) {
			void handleTerminalUpgrade(req, socket, head);
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) =>
			acceptMachineConnection(ws, req, principal, "test-token")
		);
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
	codeAgents = true;
	vi.stubGlobal("fetch", async (url: unknown) =>
		String(url).endsWith("/v1/me")
			? Response.json({
					id: "gw-user",
					is_admin: false,
					groups: [],
					capabilities: { code_agents: codeAgents, local_connectors: false },
				})
			: Response.json({ data: [] })
	);
	user = await createTestUser();
	// The computer's link resolves its user by the gateway's id.
	await collections.users.updateOne({ _id: user.user._id }, { $set: { gatewayUserId: "gw-user" } });
	await saveGrant(user.user._id, {
		access_token: "grant",
		refresh_token: "refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});
});

afterEach(async () => {
	_setRecheckIntervalMsForTests(60_000);
	_setAppSocketLifetimeMsForTests(null);
	for (const ws of sockets.splice(0)) {
		ws.on("error", () => {});
		ws.terminate();
	}
	for (const m of machines.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	vi.unstubAllGlobals();
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

/** An app's sign-in and one terminal on a computer of its user. */
async function withTerminal() {
	const machineId = randomUUID();
	principal = {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId,
		machineName: "Fake",
	};
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": machineId },
		{
			machine: { capabilities: { terminal: true } },
			policy: { workspaceRoots: [], allowFreeModels: false, terminal: "allowed" },
		}
	);
	machines.push(m);
	const { deviceId: computerId } = await m.hello();
	const row = await collections.codeDevices.findOne({ _id: new ObjectId(computerId) });
	if (row && row.status === "pending") await confirmPendingDevice(row);
	const tokens = await signIn(user.user._id);
	const app = { token: tokens.accessToken };
	const res = await call(terminals.POST, app, {
		body: { computerId, workspaceId: "ws1", cols: 80, rows: 24 },
	});
	expect(res.status).toBe(201);
	const ticket = () =>
		call(tickets.POST, app, { body: { computerId, terminalId: res.body.id as string } });
	return { app, signInId: tokens.signInId, ticket };
}

async function connect(ticket: string) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}${TERMINAL_CONNECT_PATH}?ticket=${ticket}`);
	sockets.push(ws);
	const ended = new Promise<{ code: number; reason: string }>((resolve) =>
		ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }))
	);
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
	});
	return { ws, ended };
}

/** As a minute later: the gateway is asked again for this sign-in. */
const forget = (signInId: string) => forgetGatewaySession(`app:${signInId}`);
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("an app's terminal and the right to agents", () => {
	it("asks the gateway before it gives a ticket", async () => {
		const { signInId, ticket } = await withTerminal();
		expect((await ticket()).status).toBe(200);
		codeAgents = false;
		forget(signInId);
		expect((await ticket()).status).toBe(404);
	});

	it("ends at its lifetime, and gets no ticket to come back", async () => {
		_setRecheckIntervalMsForTests(100);
		_setAppSocketLifetimeMsForTests(1_500);
		const { signInId, ticket } = await withTerminal();
		const { ws, ended } = await connect((await ticket()).body.ticket);
		// Taken away at the gateway, with nothing having told this process.
		codeAgents = false;
		forget(signInId);
		await settle(500);
		expect(ws.readyState).toBe(WebSocket.OPEN);
		expect(await ended).toEqual({ code: TERMINAL_CLOSE_RECONNECT, reason: "reconnect" });
		expect((await ticket()).status).toBe(404);
	}, 20_000);

	it("closes at the re-check once this process has heard of the loss", async () => {
		_setRecheckIntervalMsForTests(100);
		const { app, signInId, ticket } = await withTerminal();
		const { ended } = await connect((await ticket()).body.ticket);
		codeAgents = false;
		forget(signInId);
		expect((await call(me.GET, app)).status).toBe(200);
		expect((await ended).code).toBe(TERMINAL_CLOSE_ACCESS_ENDED);
	}, 20_000);
});
