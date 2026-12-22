/**
 * A connectors-only machine (`hello.machine.mode === "connectors"`) arrives `paired` at its first
 * hello with no Confirm, and the server holds it to connectors: the mode is the client's own
 * claim, so no path that starts or drives a coding agent may treat `status === "paired"` as enough.
 * Driven against a fake machine over a real WebSocket and real Mongo.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/push/watch.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/push/watch.ts")>()),
	observeMachineEvent: observed,
}));

const flags = vi.hoisted(() => ({ codeAgents: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.codeAgents,
	codeAgentsAllowedFor: async () => true,
	codeAgentsAccessFor: async () => "granted" as const,
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
// `collections` is filled in once `ready` resolves, so it is read through the module each time.
const db = () => database.collections;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { acceptMachineConnection, MachineLink, notifyDevicePaired, connectorsMachineMayCall } =
	await import("#lib/server/code/machines.ts");
const { OP_NAMES } = await import("#lib/types/machineProtocol.ts");
const {
	runAgentSessionTool,
	agentSessionsOffer,
	AGENT_SESSIONS_TOOL_NAME,
	AGENT_START_TOOL_NAME,
	NO_TARGET_ERROR,
} = await import("#lib/server/textGeneration/builtinTools/agentSessionTools.ts");
const { resendAutoMap } = await import("#lib/server/review/resend.ts");
const { ownedDevice } = await import("#lib/server/code/relay/facts.ts");
const { setSessionConnectorKeys, SessionConnectorsError } =
	await import("#lib/server/code/sessionConnectors.ts");
const { _checkAuthorizedForTests } = await import("#lib/server/code/terminalServer.ts");
const { loadSwitches, isEnabled, isDefaultOn, setSwitch } =
	await import("#lib/server/mcp/deploymentModes.ts");
const { localConnectorId, FILES_CONNECTOR_NAME } = await import("#lib/server/mcp/localUrl.ts");
const { handleMachineCall } = await import("#lib/server/code/machineCalls.ts");
const { handleConnectorCall } = await import("#lib/server/code/machineConnectors.ts");
const { handleCoordCall } = await import("#lib/server/code/machineCoord.ts");
const { checkOwnedTarget } = await import("#lib/server/code/agentSessions.ts");
const { getPairedDevice, getAgentDevice } = await import("#lib/server/codeDevices.ts");
const { mintAppPairing } = await import("#lib/server/code/appPairing.ts");
const { FakeMachine } = await import("../../../../tests/fake-machine");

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

const url = () => `ws://127.0.0.1:${port}/api/v2/code/machine`;
const CONNECTORS = { mode: "connectors", capabilities: { mcp: true } };
const connectors = () => {
	const m = new FakeMachine(url(), {}, { backends: [], machine: CONNECTORS, mcp: { servers: [] } });
	open.push(m);
	return m;
};
const agent = () => {
	const m = new FakeMachine(url(), {}, {});
	open.push(m);
	return m;
};
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
const rowOf = (deviceId: string) => db().codeDevices.findOne({ _id: new ObjectId(deviceId) });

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

describe("pairing at the first hello", () => {
	it("a new connectors machine arrives paired, with pairedAt, with no Confirm", async () => {
		const { deviceId, status } = await connectors().hello();
		expect(status).toBe("paired");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("paired");
		expect(row?.pairedAt).toBeInstanceOf(Date);
		expect(row?.machine?.mode).toBe("connectors");
	});

	it("uses up a stale desktop-app expectation, and does not need one", async () => {
		await mintAppPairing(user.user._id, principal.machineId);
		expect(await db().codeAppPairings.countDocuments({ userId: user.user._id })).toBe(1);
		const { status } = await connectors().hello();
		expect(status).toBe("paired");
		expect(await db().codeAppPairings.countDocuments({ userId: user.user._id })).toBe(0);
	});

	it("a new coding-agent machine stays pending, even with an app expectation on record", async () => {
		await mintAppPairing(user.user._id, principal.machineId);
		const { deviceId, status } = await agent().hello();
		expect(status).toBe("pending");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.pairedAt).toBeUndefined();
	});

	it("a pending connectors row (from before) is paired at its next hello", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		// The state an older Cerea left: connectors machine, waiting.
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { status: "pending" }, $unset: { pairedAt: "" } }
		);
		const again = connectors();
		const hello = await again.hello();
		expect(hello.deviceId).toBe(deviceId);
		expect(hello.status).toBe("paired");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("paired");
		expect(row?.pairedAt).toBeInstanceOf(Date);
		// The in-memory connection carries it too: the server may drive it for mcp.*.
		await expect(new MachineLink(deviceId).mcpList()).resolves.toBeDefined();
	});

	it("a pending row is never promoted by a hello that says agent mode", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { status: "pending" }, $unset: { pairedAt: "" } }
		);
		const asAgent = agent();
		const hello = await asAgent.hello();
		expect(hello.deviceId).toBe(deviceId);
		expect(hello.status).toBe("pending");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.pairedAt).toBeUndefined();
	});

	it("a pending agent row is not promoted by an agent hello either", async () => {
		const first = agent();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		const again = agent();
		expect((await again.hello()).status).toBe("pending");
		expect((await rowOf(deviceId))?.status).toBe("pending");
	});
});

describe("an auto-paired connectors machine that later says agent", () => {
	it("goes back to pending, and every agent op is refused until the Confirm", async () => {
		const first = connectors();
		const { deviceId, status } = await first.hello();
		expect(status).toBe("paired");
		first.close();
		await settle();

		const agents = agent();
		const hello = await agents.hello();
		expect(hello.deviceId).toBe(deviceId);
		expect(hello.status).toBe("pending");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.pairedAt).toBeUndefined();

		await expect(new MachineLink(deviceId).workspaceList()).rejects.toThrow(/not confirmed/);
		agents.pushEvent("s1", ask);
		await settle(150);
		expect(observed).not.toHaveBeenCalled();
		const refused = await checkOwnedTarget(user.user._id, { deviceId });
		expect(refused.ok).toBe(false);
		await expect(getPairedDevice(user.locals, deviceId)).rejects.toMatchObject({ status: 409 });
	});
});

describe("a connectors machine is held to connectors", () => {
	it("the server sends it mcp.* and nothing of a coding agent, though it is paired", async () => {
		const m = connectors();
		const { deviceId, status } = await m.hello();
		expect(status).toBe("paired");
		const link = new MachineLink(deviceId);
		await expect(link.mcpList()).resolves.toBeDefined();
		for (const call of [
			() => link.workspaceList(),
			() => link.sessionList({}),
			() => link.filesList({ workspaceId: "w", path: "" }),
			() => link.gitStatus({ workspaceId: "w" }),
			() => link.terminalList({ workspaceId: "w" }),
		] as Array<() => Promise<unknown>>) {
			await expect(call()).rejects.toMatchObject({ code: "forbidden" });
		}
		// Nothing reached the machine.
		expect(m.opLog.filter((o) => !o.op.startsWith("mcp."))).toEqual([]);
	});

	it("a claim of connectors mode is held even when the stored row has no machine block", async () => {
		const m = connectors();
		const { deviceId } = await m.hello();
		await db().codeDevices.updateOne({ _id: new ObjectId(deviceId) }, { $unset: { machine: "" } });
		// The live connection's own mode still gates the link.
		await expect(new MachineLink(deviceId).workspaceList()).rejects.toMatchObject({
			code: "forbidden",
		});
	});

	it("its events start no reviewer run, token or push", async () => {
		const m = connectors();
		await m.hello();
		m.pushEvent("s1", ask);
		await settle(150);
		expect(observed).not.toHaveBeenCalled();
	});

	it("it can make no machine call: schedules, connectors and relayed coordination answer forbidden", async () => {
		const m = connectors();
		const { deviceId } = await m.hello();
		for (const [handler, op] of [
			[handleMachineCall, "schedule.list"],
			[handleMachineCall, "schedule.context"],
			[handleConnectorCall, "connector.list"],
			[handleCoordCall, "coord.list"],
			[handleCoordCall, "coord.spawn"],
		] as const) {
			const res = await handler(deviceId, {
				type: "call",
				id: randomUUID(),
				op,
				sessionId: "s1",
				args: {},
			} as never);
			expect(res.ok, op).toBe(false);
			expect(res.ok === false && res.error.code, op).toBe("forbidden");
		}
	});

	it("is no target of a session, a tool call, a resend, a relay, a session connector list or a terminal", async () => {
		const m = connectors();
		const { deviceId } = await m.hello();
		const target = await checkOwnedTarget(user.user._id, { deviceId });
		expect(target.ok).toBe(false);

		// A paired, online coding-agent machine beside it: the only one the callers may see.
		principal = { ...principal, machineId: randomUUID() };
		const other = agent();
		const { deviceId: agentId } = await other.hello();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agentId) },
			{ $set: { status: "paired" } }
		);
		other.close();
		await settle();

		// The chat's agent_sessions tool lists the agent machine only (offline, so no op is sent).
		await db().sessions.updateOne(
			{ sessionId: user.locals.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const ctx = { userId: user.user._id, sessionId: user.locals.sessionId };
		const listed = await runAgentSessionTool(AGENT_SESSIONS_TOOL_NAME, {}, ctx);
		if ("error" in listed) throw new Error(listed.error);
		expect(listed.text).toContain(agentId);
		expect(listed.text).not.toContain(deviceId);

		// With only the connectors machine online, agent_start with no target has none to guess.
		const only = await runAgentSessionTool(AGENT_START_TOOL_NAME, { prompt: "hi" }, ctx);
		expect(only).toEqual({ error: NO_TARGET_ERROR });

		// The offer: a user with a connectors machine alone is not offered the tools.
		await db().codeDevices.deleteOne({ _id: new ObjectId(agentId) });
		const offer = await agentSessionsOffer(user.locals);
		expect("reason" in offer).toBe(true);

		// Auto-approval resend never lists it.
		const sessionList = vi.spyOn(MachineLink.prototype, "sessionList");
		expect(await resendAutoMap(user.user._id)).toBe(0);
		expect(sessionList).not.toHaveBeenCalled();
		sessionList.mockRestore();

		// A relayed request refuses it as "no such computer".
		await expect(ownedDevice(user.user._id, deviceId)).rejects.toMatchObject({
			code: "forbidden",
		});

		// A session's connector list is not set for it.
		await expect(setSessionConnectorKeys(user.user._id, deviceId, "s1", [])).rejects.toBeInstanceOf(
			SessionConnectorsError
		);

		// A terminal upgrade for it is not authorized.
		const verdict = await _checkAuthorizedForTests({
			userId: user.user._id.toString(),
			sessionId: user.session.sessionId,
			deviceId,
		});
		expect(verdict).toEqual({ ok: false, message: "device offers connectors only" });
	});

	it("a paired coding-agent machine passes the same callers", async () => {
		const other = agent();
		const { deviceId } = await other.hello();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { status: "paired" } }
		);
		expect((await checkOwnedTarget(user.user._id, { deviceId })).ok).toBe(true);
		await expect(ownedDevice(user.user._id, deviceId)).resolves.toBeDefined();
		const offer = await agentSessionsOffer(user.locals);
		expect("offered" in offer).toBe(true);
	});

	it("getPairedDevice and getAgentDevice, which the agent routes use, answer 404 for it", async () => {
		const m = connectors();
		const { deviceId } = await m.hello();
		await expect(getPairedDevice(user.locals, deviceId)).rejects.toMatchObject({ status: 404 });
		await expect(getAgentDevice(user.locals, deviceId)).rejects.toMatchObject({ status: 404 });
	});
});

describe("which ops a connectors machine is sent", () => {
	const ALLOWED = new Set([
		"mcp.list",
		"mcp.open",
		"mcp.close",
		"mcp.login",
		"mcp.loginComplete",
		"browser.stage",
		"browser.stageShared",
		"browser.unstage",
		"machine.upgrade",
	]);

	it("the allow-list is exactly mcp.*, browser staging and machine.upgrade, over every op name", () => {
		const passes = OP_NAMES.filter((op) => connectorsMachineMayCall(op));
		expect(new Set(passes)).toEqual(ALLOWED);
		// Every mcp.* op the protocol has is in, so a new one is a conscious decision here.
		expect(OP_NAMES.filter((op) => op.startsWith("mcp.")).every((op) => ALLOWED.has(op))).toBe(
			true
		);
	});

	it("a live connectors machine is refused every other op before anything is sent", async () => {
		const m = connectors();
		const { deviceId } = await m.hello();
		const link = new MachineLink(deviceId) as unknown as {
			call: (op: string, args: unknown) => Promise<unknown>;
		};
		for (const op of OP_NAMES.filter((o) => !ALLOWED.has(o))) {
			await expect(link.call(op, {}), op).rejects.toMatchObject({ code: "forbidden" });
		}
		expect(m.opLog).toEqual([]);
	});
});

describe("the welcome", () => {
	it("offers a connectors machine no machine calls, and an agent machine its list", async () => {
		const c = connectors();
		await c.hello();
		expect(c.features?.machineCalls).toBeUndefined();
		principal = { ...principal, machineId: randomUUID() };
		const a = agent();
		await a.hello();
		expect(a.features?.machineCalls?.length).toBeGreaterThan(0);
	});
});

describe("notifyDevicePaired", () => {
	it("flips a live link only when its mode is the one that was confirmed", async () => {
		const a = agent();
		const { deviceId, status } = await a.hello();
		expect(status).toBe("pending");
		// A connectors confirm does not pair a live agent link.
		notifyDevicePaired(deviceId, "connectors");
		await expect(new MachineLink(deviceId).workspaceList()).rejects.toThrow(/not confirmed/);
		// The agent confirm does.
		notifyDevicePaired(deviceId, "agent");
		await expect(new MachineLink(deviceId).workspaceList()).resolves.toBeDefined();
	});
});

describe("two hellos of one machine at once", () => {
	const settledStatus = async (m: InstanceType<typeof FakeMachine>) =>
		Promise.race([
			m.hello().then((h) => h.status),
			new Promise<null>((r) => setTimeout(() => r(null), 3000)),
		]).catch(() => null);

	it("a connectors hello and an agent hello never leave a paired row with an agent mode", async () => {
		for (let i = 0; i < 20; i++) {
			principal = { ...principal, machineId: randomUUID() };
			const c = connectors();
			const a = agent();
			const [, agentStatus] = await Promise.all([settledStatus(c), settledStatus(a)]);
			await settle(30);
			// An agent hello is never told it is paired: nobody confirmed it.
			expect(agentStatus === null || agentStatus === "pending", `iteration ${i}`).toBe(true);
			const row = await db().codeDevices.findOne({ machineId: principal.machineId });
			expect(row, `iteration ${i}`).toBeTruthy();
			expect(
				row?.status === "paired" && row.machine?.mode !== "connectors",
				`iteration ${i}: paired with an agent mode (${JSON.stringify(row?.machine)})`
			).toBe(false);
			c.close();
			a.close();
			await settle(20);
		}
	}, 60_000);

	it("a hello that read the row before another hello changed it re-reads and decides again", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		expect((await rowOf(deviceId))?.status).toBe("paired");
		// The agent hello's first read is stale: it sees the row as it was before the connectors
		// hello paired it (pending, no machine block). Written as it read, it would leave the row
		// paired with an agent mode and no Confirm.
		const real = db().codeDevices.findOne.bind(db().codeDevices);
		const spy = vi.spyOn(db().codeDevices, "findOne");
		let stale = true;
		spy.mockImplementation(((filter: never, ...rest: never[]) => {
			if (stale && (filter as { machineId?: string }).machineId === principal.machineId) {
				stale = false;
				return real(filter, ...rest).then((row) => {
					if (!row) return row;
					const copy = { ...row, status: "pending" as const };
					delete copy.machine;
					return copy;
				});
			}
			return real(filter, ...rest);
		}) as never);
		try {
			const hello = await agent().hello();
			expect(hello.status).toBe("pending");
		} finally {
			spy.mockRestore();
		}
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.machine?.mode).not.toBe("connectors");
	});

	it("a hello with no machine block clears the stored mode", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { status: "pending" } }
		);
		const a = agent();
		await a.hello();
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.machine).toBeUndefined();
	});
});

describe("how a row was paired, and what starts on", () => {
	const filesKey = (deviceId: string) => localConnectorId(deviceId, FILES_CONNECTOR_NAME);

	it("records hello for a command-line connectors machine, app with the expectation, cloud for a cloud one", async () => {
		const { deviceId } = await connectors().hello();
		expect((await rowOf(deviceId))?.pairedVia).toBe("hello");

		principal = { ...principal, machineId: randomUUID() };
		await mintAppPairing(user.user._id, principal.machineId);
		const viaApp = await connectors().hello();
		expect((await rowOf(viaApp.deviceId))?.pairedVia).toBe("app");

		principal = { ...principal, machineId: randomUUID(), cloudEnvironmentId: new ObjectId() };
		const cloud = await connectors().hello();
		expect((await rowOf(cloud.deviceId))?.pairedVia).toBe("cloud");
	});

	it("an agent machine has none until confirmed, and a demoted row loses it", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		first.close();
		await settle();
		await agent().hello();
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("pending");
		expect(row?.pairedVia).toBeUndefined();
	});

	it("shared folders and the browser start off for a hello row, on for the others, and the switch works", async () => {
		const { deviceId } = await connectors().hello();
		const key = filesKey(deviceId);
		let switches = await loadSwitches(user.user._id);
		expect(switches.helloPaired?.has(deviceId)).toBe(true);
		expect(isDefaultOn(key, switches.helloPaired)).toBe(false);
		expect(isEnabled(key, undefined, switches)).toBe(false);

		await setSwitch(user.user._id, key, true);
		switches = await loadSwitches(user.user._id);
		expect(isEnabled(key, undefined, switches)).toBe(true);
		await setSwitch(user.user._id, key, false);
		switches = await loadSwitches(user.user._id);
		expect(isEnabled(key, undefined, switches)).toBe(false);

		// Paired by a human act (the app's expectation, or a row from before the field): on.
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { pairedVia: "app" } }
		);
		await setSwitch(user.user._id, key, true);
		switches = await loadSwitches(user.user._id);
		expect(isEnabled(key, undefined, switches)).toBe(true);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $unset: { pairedVia: "" } }
		);
		switches = await loadSwitches(user.user._id);
		expect(isDefaultOn(key, switches.helloPaired)).toBe(true);
		// Other local servers stay opt-in whatever the row.
		expect(isDefaultOn(localConnectorId(deviceId, "notes"), switches.helloPaired)).toBe(false);
	});
});
