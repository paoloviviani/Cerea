/**
 * Putting a reused session's step back after a scheduled run, against the fake machine the /code specs share
 * (`tests/fake-machine.ts`) over a real WebSocket and the real `MachineLink`:
 * what a run does is read off the ops the machine received (`opLog`), which
 * is exactly the contract with galopin — no op beyond the panel's own.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { PATCH as devicesPATCH } from "../../../routes/api/v2/code/devices/+server";
import { FakeMachine, type FakeMachineOptions } from "../../../../tests/fake-machine";
import { runNow } from "#lib/server/schedules/scheduler.ts";
import { createSchedule } from "#lib/server/schedules/store.ts";
import "./scheduleAgentExecutor";
import { forgetStepRestore, restoreDueSteps, restoreScheduleStep } from "./scheduleStepRestore";
import { setPermissionMode, setSessionMode } from "./panel/sessions";
import { MachineLink } from "./machines";
import { observeMachineEvent } from "#lib/server/push/watch.ts";

const flags = vi.hoisted(() => ({ codeAgents: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.codeAgents,
	codeAgentsAllowedFor: async () => true,
}));

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let person: Awaited<ReturnType<typeof createTestUser>>;
let machine: FakeMachine;
let deviceId: string;
const machines: FakeMachine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => acceptMachineConnection(ws, req, principal, "t"));
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

async function connectAndPair(options: FakeMachineOptions = {}): Promise<FakeMachine> {
	const m = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {}, options);
	machines.push(m);
	const { deviceId: id } = await m.hello();
	const res = await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${id}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: person.locals,
	});
	expect(res.status).toBe(200);
	await m.waitForPaired();
	return m;
}

function addWorkspace(m: FakeMachine, id = "ws1", name = "repo") {
	m.model.workspaces.push({
		id,
		name,
		path: `/work/${name}`,
		createdAt: new Date().toISOString(),
		isGitRepo: true,
	});
}

const target = (over: Record<string, unknown> = {}) => ({
	deviceId,
	workspaceId: "ws1",
	sessionMode: "new",
	modeId: "build",
	modelId: "pystino/mock-model",
	permissionMode: "allow",
	...over,
});

const ops = (name: string) => machine.opLog.filter((o) => o.op === name);

beforeEach(async () => {
	flags.codeAgents = true;
	person = await createTestUser();
	principal = {
		userId: person.user._id,
		sub: person.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "build box",
	};
	machine = await connectAndPair();
	deviceId = machine.deviceId as string;
	addWorkspace(machine);
	// The fake answers an unknown session with a generic error; galopin answers
	// not_found (PROTOCOL.md §6), which is what the executor reads.
	machine.onOp<{ sessionId: string }>("session.get", ({ sessionId }) => {
		const session = machine.model.sessions.find((s) => s.id === sessionId);
		if (!session) throw new OpError("not_found", `no such session ${sessionId}`);
		return { session: { ...session } };
	});
});

afterEach(async () => {
	for (const m of machines.splice(0)) m.close();
	await collections.schedules.deleteMany({});
	await collections.scheduleRuns.deleteMany({});
	await collections.scheduleStepRestores.deleteMany({});
	await collections.codeAudit.deleteMany({});
	await cleanupTestData();
});

const later = (ms = 60_000) => new Date(Date.now() + ms);
const sess = () => machine.model.sessions[0];
const rows = () => collections.scheduleStepRestores.find().toArray();
const audited = async () =>
	(
		await collections.codeAudit
			.find({ action: "permission.mode" })
			.sort({ at: 1, _id: 1 })
			.toArray()
	).map((r) => r.mode);
const end = () => restoreScheduleStep(person.user._id, deviceId, "s1");
const pinned = (over: Record<string, unknown> = {}) => ({
	sessionMode: "existing",
	sessionId: "s1",
	...over,
});
const run = async (targetOver: Record<string, unknown> = {}, by?: "person") => {
	const row = await createSchedule(
		person.user._id,
		{
			name: "Nightly",
			prompt: "run the suite",
			recurrence: { type: "daily", at: "02:00" },
			timezone: "Europe/Rome",
			target: target(pinned(targetOver)),
		},
		by ? { promptWrittenBy: by } : {}
	);
	return runNow(person.user._id, row._id.toString());
};

/** What the user chose before, as Cerea recorded it. */
async function chose(mode: string) {
	await collections.codeAudit.insertOne({
		_id: new ObjectId(),
		userId: person.user._id,
		deviceId: new ObjectId(deviceId),
		sessionId: "s1",
		action: "permission.mode",
		mode,
		outcome: "sent",
		at: new Date(Date.now() - 1000),
	});
}

beforeEach(() => {
	machine.model.sessions.push({
		...sessionRow("s1", "ws1", "Long-running", {
			createdAt: new Date(Date.now() - 3_600_000).toISOString(),
		}),
		modeId: "plan",
		modelId: "pystino/mock-model",
		permissionMode: "allow",
	});
});

describe("a run on a reused session", () => {
	it("puts the step and the mode back when the session ends, and the record with them", async () => {
		await chose("allow");
		expect((await run({}, "person")).status).toBe("sent");
		expect(sess().autoClasses).toBeDefined();
		expect(sess().modeId).toBe("build");

		await end();
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "plan" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
		expect(await audited()).toEqual(["allow", "auto", "allow"]);
	});

	it("runs on Allow when the schedule says so, with no map", async () => {
		sess().permissionMode = "ask";
		const result = await run({ step: "allow" });
		expect(result.detail).toContain("with Allow permissions");
		expect(sess().permissionMode).toBe("allow");
		expect(sess().autoClasses).toBeUndefined();
		await end();
		expect(sess().permissionMode).toBe("ask");
	});

	it("touches nothing on the session's own step", async () => {
		const result = await run({ step: "session", modeId: "build" }, "person");
		expect(result.detail).toContain("with the session's own permissions");
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(ops("session.setMode")).toHaveLength(0);
		expect(await rows()).toEqual([]);
		expect(await audited()).toEqual([]);
	});

	it("puts an earlier run's step back before one on the session's own step", async () => {
		await run();
		expect(sess().autoClasses).toBeDefined();
		await run({ step: "session" });
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "plan" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
	});

	it("waits while the session is busy", async () => {
		await run();
		sess().status = "busy";
		await end();
		await restoreDueSteps(later());
		expect(sess().autoClasses).toBeDefined();
		expect(await rows()).toHaveLength(1);
		sess().status = "idle";
		await restoreDueSteps(later());
		expect(sess().autoClasses).toBeUndefined();
	});

	it("leaves a step the user changed on the computer", async () => {
		await run();
		sess().permissionMode = "deny";
		delete sess().autoClasses;
		await end();
		expect(sess()).toMatchObject({ permissionMode: "deny", modeId: "build" });
		expect(await rows()).toEqual([]);
	});

	it("lets a choice made in Cerea stand, for the step and for the mode", async () => {
		const event = {
			locals: person.locals,
			request: new Request("http://x"),
			getClientAddress: () => "127.0.0.1",
		} as never;
		const link = new MachineLink(deviceId);
		await run();
		await setPermissionMode(event, link, deviceId, "s1", { mode: "ask" });
		expect(await rows()).toEqual([]);
		await run();
		await setSessionMode(event, link, deviceId, "s1", "build");
		expect(await rows()).toEqual([]);
		await forgetStepRestore(person.user._id, deviceId, "s1");
	});

	it("keeps the first step through two runs in a row", async () => {
		await run();
		await run({ permissionMode: "deny" });
		expect(await rows()).toHaveLength(1);
		expect(sess().permissionMode).toBe("deny");
		await end();
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "plan" });
	});

	it("puts it back at once when the prompt cannot be sent", async () => {
		machine.onOp("session.prompt", () => {
			throw new OpError("invalid", "no");
		});
		expect((await run()).status).toBe("failed");
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "plan" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
	});

	it("puts it back at once when the step cannot be set", async () => {
		machine.onOp("session.setPermissionMode", () => {
			throw new OpError("invalid", "no");
		});
		expect((await run({ permissionMode: "deny" })).status).toBe("failed");
		expect(sess().modeId).toBe("plan");
		expect(await rows()).toEqual([]);
	});

	it("is picked up by the tick only once settled, and a run cut short after five minutes", async () => {
		await run();
		await restoreDueSteps(new Date());
		expect(await rows()).toHaveLength(1);
		await collections.scheduleStepRestores.updateMany({}, { $unset: { sentAt: "" } });
		await restoreDueSteps(later(60_000));
		await end();
		expect(await rows()).toHaveLength(1);
		await restoreDueSteps(later(6 * 60_000));
		expect(await rows()).toEqual([]);
		expect(sess().autoClasses).toBeUndefined();
	});

	it("keeps the row of an offline computer, and drops that of a session that is gone", async () => {
		await run();
		await collections.scheduleStepRestores.updateMany({}, { $set: { deviceId: "gone" } });
		await restoreDueSteps(later());
		expect(await rows()).toHaveLength(1);
		await collections.scheduleStepRestores.updateMany({}, { $set: { deviceId } });
		machine.model.sessions.length = 0;
		await restoreDueSteps(later());
		expect(await rows()).toEqual([]);
	});

	it("is asked when a turn ends, a scheduled run's included", async () => {
		const stepRestore = vi.fn();
		const deps = { notify: vi.fn(), now: () => Date.now(), stepRestore };
		for (const status of ["busy", "idle"]) {
			observeMachineEvent(
				person.user._id,
				deviceId,
				{ sessionId: "s1", rootSessionId: "s1", event: { kind: "status", status } } as never,
				deps
			);
		}
		expect(stepRestore).toHaveBeenCalledWith(person.user._id, deviceId, "s1");
	});
});

function sessionRow(
	id: string,
	workspaceId: string,
	title: string,
	over: Record<string, unknown> = {}
) {
	const now = new Date().toISOString();
	return {
		id,
		workspaceId,
		backend: "opencode",
		title,
		status: "idle" as const,
		pendingPermissions: 0,
		modeId: null,
		modelId: null,
		permissionMode: "ask" as const,
		parentId: null,
		createdAt: now,
		updatedAt: now,
		usage: null,
		...over,
	};
}
