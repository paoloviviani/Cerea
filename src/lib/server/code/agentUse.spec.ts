/**
 * "Use for agents" switched apart from connectors (`agentUse.ts`), with what `onHello` does for a
 * computer it is off for, and the removal's refusals (`removeDevice.ts`). Driven against a fake
 * machine over a real WebSocket and real Mongo, like `machines.connectorsOnly.spec.ts`.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({
	codeAgents: true,
	localConnectors: true,
	access: "ok" as "ok" | "not_granted",
	capabilities: undefined as
		{ codeAgents: boolean; localConnectors: boolean; chatUnconfigured: boolean } | undefined,
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.codeAgents,
	localConnectorsEnabled: () => flags.localConnectors,
	localConnectorsAccessFor: async () => flags.access,
}));
vi.mock("#lib/server/code/machineAuth.ts", async (original) => {
	const real = await original<typeof import("#lib/server/code/machineAuth.ts")>();
	return {
		...real,
		resolveMachineUser: async (...args: Parameters<typeof real.resolveMachineUser>) => {
			const resolved = await real.resolveMachineUser(...args);
			return resolved.ok && flags.capabilities
				? { ...resolved, capabilities: flags.capabilities }
				: resolved;
		},
	};
});

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { acceptMachineConnection, MachineLink, deviceMode, revalidateLiveMachineConnections } =
	await import("#lib/server/code/machines.ts");
const { setAgentUse } = await import("#lib/server/code/agentUse.ts");
const { stopPassTiming } = await import("#lib/server/code/stopAgentWork.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
stopPassTiming.waitMs = 40;
stopPassTiming.maxRounds = 5;
const { removeOwnedDevice } = await import("#lib/server/code/removeDevice.ts");
const { deviceIsUsable } = await import("#lib/server/transfer/agentSessionSweep.ts");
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
	Object.assign(flags, {
		codeAgents: true,
		localConnectors: true,
		access: "ok",
		capabilities: undefined,
	});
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
const fake = (options: ConstructorParameters<typeof FakeMachine>[2] = {}) => {
	const m = new FakeMachine(url(), {}, options);
	open.push(m);
	return m;
};
const agent = () =>
	fake({ machine: { mode: "agent", capabilities: { mcp: true, terminal: true } } });
const connectors = () =>
	fake({ backends: [], machine: { mode: "connectors", capabilities: { mcp: true } } });
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
const rowOf = (deviceId: string) => db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
const closeCode = (m: InstanceType<typeof FakeMachine>) =>
	new Promise<number>((resolve) => m.ws.once("close", (code) => resolve(code)));
const caller = { sessionId: "s", token: "t" };
const off = (deviceId: string) => setAgentUse(user.user._id, deviceId, false, caller);
const on = (deviceId: string) => setAgentUse(user.user._id, deviceId, true, caller);

/** A paired coding-agent computer with a live link. */
async function paired() {
	const machine = agent();
	const { deviceId } = await machine.hello();
	await db().codeDevices.updateOne(
		{ _id: new ObjectId(deviceId) },
		{ $set: { status: "paired", pairedAt: new Date(), pairedVia: "approve" } }
	);
	machine.close();
	await settle();
	const live = agent();
	await live.hello();
	await live.settled();
	return { deviceId, machine: live };
}

describe("switching agents off and on", () => {
	it("writes the row before anything is stopped, keeps the computer paired as connectors-only, and drops the link", async () => {
		const { deviceId, machine } = await paired();
		await db().schedules.insertOne({
			_id: new ObjectId(),
			userId: user.user._id,
			kind: "agent",
			enabled: true,
			target: { deviceId },
		} as never);
		await db().transferTickets.insertOne({ _id: new ObjectId(), deviceId } as never);
		const closed = closeCode(machine);

		expect(await off(deviceId)).toEqual({ ok: true });

		expect(await closed).toBe(1012);
		expect(machine.opLog).toEqual([]);
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("paired");
		expect(row?.agentsOffAt).toBeInstanceOf(Date);
		expect(row?.machine?.mode).toBe("connectors");
		expect(row?.machine?.capabilities.terminal).toBe(true);
		await vi.waitFor(async () => {
			const schedule = await db().schedules.findOne({ "target.deviceId": deviceId });
			expect(schedule?.enabled).toBe(false);
			expect(schedule?.disabledReason).toMatch(/no longer used for agents/);
			expect(await db().transferTickets.countDocuments({ deviceId })).toBe(0);
		});
		// The daily sweep still sees a usable computer, so it deletes none of its sessions' files.
		expect(await deviceIsUsable(user.user._id, deviceId)).toBe(true);
	});

	it("an agent hello stays connectors and paired, with no machine calls and no agent ops", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const again = agent();
		const welcome = await again.hello();
		expect(welcome).toMatchObject({ deviceId, status: "paired" });
		// Only the administrator's word on models, which every computer is told.
		expect(again.features).toEqual({ ownModels: true });
		expect(deviceMode(deviceId)).toBe("connectors");
		const row = await rowOf(deviceId);
		expect(row?.status).toBe("paired");
		expect(row?.machine?.mode).toBe("connectors");
		await expect(new MachineLink(deviceId).sessionList()).rejects.toMatchObject({
			code: "forbidden",
		});
	});

	it("an agent hello with no machine block is stored as connectors too", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		await fake().hello();
		expect((await rowOf(deviceId))?.machine).toEqual({ mode: "connectors", capabilities: {} });
	});

	it("judges the deployment switch and the account's capability by the mode it is held to", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		flags.codeAgents = false;
		flags.capabilities = { codeAgents: false, localConnectors: true, chatUnconfigured: false };
		expect((await agent().hello()).status).toBe("paired");
		// The periodic check uses the live link's mode: it stays connected.
		await revalidateLiveMachineConnections();
		expect(deviceMode(deviceId)).toBe("connectors");

		flags.capabilities = { codeAgents: true, localConnectors: false, chatUnconfigured: false };
		const refused = agent();
		const closed = closeCode(refused);
		void refused.hello();
		expect(await closed).toBe(4404);
	});

	it("switched on again, it is a paired agent computer with no new Confirm", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const asConnectors = agent();
		await asConnectors.hello();
		const closed = closeCode(asConnectors);

		expect(await on(deviceId)).toEqual({ ok: true });

		expect(await closed).toBe(1012);
		expect((await rowOf(deviceId))?.agentsOffAt).toBeUndefined();
		const back = agent();
		expect((await back.hello()).status).toBe("paired");
		expect(deviceMode(deviceId)).toBe("agent");
		const row = await rowOf(deviceId);
		expect(row).toMatchObject({ status: "paired", pairedVia: "approve" });
		expect(row?.machine?.mode).toBe("agent");
		await expect(new MachineLink(deviceId).sessionList()).resolves.toBeDefined();
	});

	it("a computer that enrolled connectors-only cannot be switched on, and gaining agents still asks to Confirm", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		expect(await on(deviceId)).toEqual({ ok: false, reason: "not_switched_off" });
		expect(await off(deviceId)).toEqual({ ok: false, reason: "connectors_only" });
		first.close();
		await settle();
		expect((await agent().hello()).status).toBe("pending");
		expect((await rowOf(deviceId))?.pairedAt).toBeUndefined();
	});

	it("a hello racing the switch is turned away and comes back as connectors-only", async () => {
		const { deviceId, machine } = await paired();
		machine.close();
		await settle();
		// The switch lands right after the hello's write, before its link is registered.
		const real = db().codeDevices.updateOne.bind(db().codeDevices);
		const spy = vi.spyOn(db().codeDevices, "updateOne");
		let armed = true;
		spy.mockImplementation((async (filter: never, update: never, ...rest: never[]) => {
			const result = await real(filter, update, ...rest);
			if (armed && (update as { $set?: { backends?: unknown } }).$set?.backends) {
				armed = false;
				await off(deviceId);
			}
			return result;
		}) as never);
		const racing = agent();
		const closed = closeCode(racing);
		try {
			void racing.hello();
			expect(await closed).toBe(1013);
		} finally {
			spy.mockRestore();
		}
		expect(deviceMode(deviceId)).toBeNull();
		expect((await agent().hello()).status).toBe("paired");
		expect(deviceMode(deviceId)).toBe("connectors");
	});

	it("a hello racing a removal is turned away, and refused when it comes back", async () => {
		const { deviceId, machine } = await paired();
		machine.close();
		await settle();
		// The removal lands right after the hello's write, before its link is registered.
		const real = db().codeDevices.updateOne.bind(db().codeDevices);
		const spy = vi.spyOn(db().codeDevices, "updateOne");
		let armed = true;
		spy.mockImplementation((async (filter: never, update: never, ...rest: never[]) => {
			const result = await real(filter, update, ...rest);
			if (armed && (update as { $set?: { backends?: unknown } }).$set?.backends) {
				armed = false;
				await removeOwnedDevice(user.user._id, deviceId);
			}
			return result;
		}) as never);
		const racing = agent();
		const closed = closeCode(racing);
		try {
			void racing.hello();
			expect(await closed).toBe(1013);
		} finally {
			spy.mockRestore();
		}
		expect(deviceMode(deviceId)).toBeNull();
		const again = agent();
		const refusedWith = closeCode(again);
		void again.hello().catch(() => undefined);
		expect(await refusedWith).toBe(4403);
	});

	it("a switch between the hello's read and its write is not overwritten", async () => {
		const { deviceId, machine } = await paired();
		machine.close();
		await settle();
		const real = db().codeDevices.updateOne.bind(db().codeDevices);
		const spy = vi.spyOn(db().codeDevices, "updateOne");
		let armed = true;
		spy.mockImplementation((async (filter: never, update: never, ...rest: never[]) => {
			if (armed && (update as { $set?: { backends?: unknown } }).$set?.backends) {
				armed = false;
				await off(deviceId);
			}
			return real(filter, update, ...rest);
		}) as never);
		const racing = agent();
		const closed = closeCode(racing);
		try {
			void racing.hello();
			expect(await closed).toBe(1013);
		} finally {
			spy.mockRestore();
		}
		const row = await rowOf(deviceId);
		expect(row?.agentsOffAt).toBeInstanceOf(Date);
		expect(row?.machine?.mode).toBe("connectors");
	});

	it("works on an offline computer, and off twice is still off", async () => {
		const { deviceId, machine } = await paired();
		machine.close();
		await settle();
		expect(await off(deviceId)).toEqual({ ok: true });
		expect(await off(deviceId)).toEqual({ ok: true });
		expect((await rowOf(deviceId))?.machine?.mode).toBe("connectors");
	});

	it("refuses everything it should", async () => {
		const { deviceId } = await paired();
		const other = new ObjectId();
		const notFound = { ok: false, reason: "not_found" };
		expect(await off("nonsense")).toEqual(notFound);
		expect(await off(new ObjectId().toString())).toEqual(notFound);
		expect(await setAgentUse(other, deviceId, false, caller)).toEqual(notFound);
		expect(await setAgentUse(other, deviceId, true, caller)).toEqual(notFound);
		expect(await on(deviceId)).toEqual({ ok: false, reason: "not_switched_off" });

		flags.localConnectors = false;
		expect(await off(deviceId)).toEqual({ ok: false, reason: "local_connectors_unavailable" });
		flags.localConnectors = true;
		flags.access = "not_granted";
		expect(await off(deviceId)).toEqual({ ok: false, reason: "local_connectors_unavailable" });
		flags.access = "ok";

		const set = (update: Record<string, unknown>) =>
			db().codeDevices.updateOne({ _id: new ObjectId(deviceId) }, update as never);
		await set({ $set: { status: "pending" } });
		expect(await off(deviceId)).toEqual({ ok: false, reason: "not_paired" });
		await set({ $set: { status: "revoked" } });
		expect(await off(deviceId)).toEqual(notFound);
		await set({ $set: { status: "paired", "machine.capabilities.browserPipe": true } });
		expect(await off(deviceId)).toEqual({ ok: false, reason: "browser" });
		await set({
			$set: { cloudEnvironmentId: new ObjectId() },
			$unset: { "machine.capabilities.browserPipe": "" },
		});
		expect(await off(deviceId)).toEqual({ ok: false, reason: "cloud_environment" });
		expect((await rowOf(deviceId))?.agentsOffAt).toBeUndefined();
	});
});

describe("stopping the agent work of a computer switched off", () => {
	/** A pass is over when two listings in a row led to nothing. */
	const stopped = (machine: InstanceType<typeof FakeMachine>) =>
		vi.waitFor(() =>
			expect(
				machine.opLog
					.map((o) => o.op)
					.filter((op) => op !== "terminal.list")
					.slice(-2)
			).toEqual(["session.list", "session.list"])
		);
	const session = (id: string, status: string, pendingPermissions = 0) => ({
		id,
		status,
		pendingPermissions,
	});
	const cancelled = (machine: InstanceType<typeof FakeMachine>) =>
		machine.opLog
			.filter((o) => o.op === "session.cancel")
			.map((o) => (o.args as { sessionId: string }).sessionId);

	/** Sessions that stop when cancelled, on a computer that has not connected yet. */
	function working(sessions: ReturnType<typeof session>[], onCancel?: (id: string) => void) {
		const machine = agent();
		machine.onOp("session.list", () => ({ sessions }));
		machine.onOp<{ sessionId: string }>("session.cancel", ({ sessionId }) => {
			const found = sessions.find((s) => s.id === sessionId);
			if (found) Object.assign(found, { status: "idle", pendingPermissions: 0 });
			onCancel?.(sessionId);
			return {};
		});
		return machine;
	}

	it("counts a session with a command still running, and ends its commands too", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const sessions = [
			{ ...session("server", "idle"), background: { running: 0, persistent: 1 } },
			{ ...session("build", "idle"), background: { running: 1, persistent: 0 } },
		];
		const machine = working(sessions, (id) => {
			const found = sessions.find((s) => s.id === id);
			if (found) found.background.running = 0;
		});
		await machine.hello();
		await stopped(machine);
		expect(cancelled(machine)).toEqual(["build"]);
		expect(machine.opLog.find((o) => o.op === "session.cancel")?.args).toEqual({
			sessionId: "build",
			background: true,
		});
	});

	it("cancels what is running on the connection the computer comes back on, and closes its terminals", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const machine = working([
			session("busy", "busy"),
			session("retrying", "retry"),
			session("asking", "idle", 1),
			session("idle", "idle"),
		]);
		let open = true;
		machine.onOp("terminal.list", () => ({
			terminals: [{ id: "term1", state: open ? "running" : "exited" }],
		}));
		machine.onOp("terminal.close", () => {
			open = false;
			return {};
		});

		await machine.hello();

		await stopped(machine);
		expect(cancelled(machine).sort()).toEqual(["asking", "busy", "retrying"]);
		expect(machine.opLog.filter((o) => o.op === "terminal.close")).toEqual([
			{ op: "terminal.close", args: { terminalId: "term1" } },
		]);
		expect(deviceMode(deviceId)).toBe("connectors");
		await expect(new MachineLink(deviceId).sessionList()).rejects.toMatchObject({
			code: "forbidden",
		});
	});

	it("cancels a parent that wakes after its child is cancelled", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const sessions = [session("parent", "idle"), session("child", "busy")];
		let woken = false;
		const machine = working(sessions, (id) => {
			// Later than the next listing would come without its wait, as galopin's note is.
			if (id === "child" && !woken) {
				woken = true;
				setTimeout(() => (sessions[0].status = "busy"), 10);
			}
		});

		await machine.hello();

		await stopped(machine);
		expect(cancelled(machine)).toEqual(["child", "parent"]);
	});

	it("takes a computer that knows no terminal ops to have no terminals", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const machine = working([session("busy", "busy")]);
		machine.onOp("terminal.list", () => {
			throw new OpError("unsupported", "unknown op");
		});
		await machine.hello();
		await stopped(machine);
		expect(cancelled(machine)).toEqual(["busy"]);
	});

	it("closes terminals although the sessions cannot be listed, and a later tick stops the sessions", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const sessions = [session("busy", "busy")];
		const machine = working(sessions);
		let broken = true;
		let open = true;
		machine.onOp("session.list", () => {
			if (broken) throw new OpError("backend", "the engine is not up");
			return { sessions };
		});
		machine.onOp("terminal.list", () => ({
			terminals: [{ id: "term1", state: open ? "running" : "exited" }],
		}));
		machine.onOp("terminal.close", () => {
			open = false;
			return {};
		});
		await machine.hello();
		await vi.waitFor(() => expect(open).toBe(false));
		await settle(50);
		expect(cancelled(machine)).toEqual([]);

		broken = false;
		await revalidateLiveMachineConnections();
		await vi.waitFor(() => expect(cancelled(machine)).toEqual(["busy"]));
		await stopped(machine);
	});

	it("does not call a computer quiet on a listing that is not whole", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const sessions = [session("hidden", "busy")];
		const machine = working(sessions);
		let whole = false;
		machine.onOp("session.list", () => (whole ? { sessions } : { sessions: [], complete: false }));
		await machine.hello();
		await vi.waitFor(() =>
			expect(machine.opLog.filter((o) => o.op === "session.list")).toHaveLength(1)
		);
		await settle(50);
		// The pass ended without the second look that would call it stopped.
		expect(machine.opLog.filter((o) => o.op === "session.list")).toHaveLength(1);

		whole = true;
		await revalidateLiveMachineConnections();
		await vi.waitFor(() => expect(cancelled(machine)).toEqual(["hidden"]));
	});

	it("stops work that starts by itself long after the first pass", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const sessions = [session("spawner", "idle")];
		const machine = working(sessions);
		await machine.hello();
		await stopped(machine);
		expect(cancelled(machine)).toEqual([]);

		sessions[0].status = "busy";
		await settle(50);
		await revalidateLiveMachineConnections();
		await vi.waitFor(() => expect(cancelled(machine)).toEqual(["spawner"]));
	});

	it("gives up a pass after the last round, and a later tick tries again", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const machine = working([]);
		machine.onOp("session.list", () => ({ sessions: [session("stuck", "busy")] }));
		await machine.hello();
		await vi.waitFor(() => expect(cancelled(machine)).toHaveLength(stopPassTiming.maxRounds));
		await settle(50);
		expect(cancelled(machine)).toHaveLength(stopPassTiming.maxRounds);
		await revalidateLiveMachineConnections();
		await vi.waitFor(() =>
			expect(cancelled(machine).length).toBeGreaterThan(stopPassTiming.maxRounds)
		);
	});

	it("never runs two passes at once on one connection", async () => {
		const { deviceId } = await paired();
		await off(deviceId);
		const machine = working([]);
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let listings = 0;
		machine.onOp("session.list", async () => {
			listings++;
			await held;
			return { sessions: [] };
		});
		await machine.hello();
		await vi.waitFor(() => expect(listings).toBe(1));
		await revalidateLiveMachineConnections();
		await settle(50);
		expect(listings).toBe(1);
		release();
		await stopped(machine);
	});

	it("switched on again before the computer comes back, nothing is stopped", async () => {
		const { deviceId, machine } = await paired();
		machine.close();
		await settle();
		await off(deviceId);
		expect(await on(deviceId)).toEqual({ ok: true });
		const back = working([session("busy", "busy")]);
		await back.hello();
		await revalidateLiveMachineConnections();
		await settle(50);
		// Only what the event feed reads of any computer that connects: nothing that stops.
		expect(back.opLog.map((o) => o.op)).toEqual(["session.list", "permissions.pending"]);
	});

	it("sends no agent op to a computer that says connectors-only, switched off or not", async () => {
		const first = connectors();
		const { deviceId } = await first.hello();
		await revalidateLiveMachineConnections();
		await settle(50);
		expect(first.opLog).toEqual([]);

		const { deviceId: switched } = await (async () => {
			principal = { ...principal, machineId: randomUUID() };
			return paired();
		})();
		expect(switched).not.toBe(deviceId);
		await off(switched);
		const asConnectors = connectors();
		await asConnectors.hello();
		await revalidateLiveMachineConnections();
		await settle(50);
		expect(asConnectors.opLog).toEqual([]);
	});
});

describe("removeOwnedDevice", () => {
	it("refuses another user's, an invalid id, and a cloud environment when asked to", async () => {
		const { deviceId } = await paired();
		const notFound = { ok: false, reason: "not_found" };
		expect(await removeOwnedDevice(new ObjectId(), deviceId)).toEqual(notFound);
		expect(await removeOwnedDevice(user.user._id, "nonsense")).toEqual(notFound);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { cloudEnvironmentId: new ObjectId() } }
		);
		expect(await removeOwnedDevice(user.user._id, deviceId, { refuseCloud: true })).toEqual({
			ok: false,
			reason: "cloud_environment",
		});
		expect((await rowOf(deviceId))?.status).toBe("paired");
		expect(await removeOwnedDevice(user.user._id, deviceId)).toEqual({ ok: true });
		expect((await rowOf(deviceId))?.status).toBe("revoked");
	});
});
