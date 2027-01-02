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
import { restoreDueSteps, restoreScheduleStep, restoreTiming } from "./scheduleStepRestore";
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
		const result = await run({ permissionMode: "ask", step: "session", modeId: "build" }, "person");
		expect(result.detail).toContain("with the session's own permissions");
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(ops("session.setMode")).toHaveLength(0);
		expect(await rows()).toEqual([]);
		expect(await audited()).toEqual([]);
	});

	it("puts an earlier run's step back before one on the session's own step", async () => {
		await run();
		expect(sess().autoClasses).toBeDefined();
		await run({ permissionMode: "ask", step: "session" });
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
		// The step is the user's now; the mode they left alone still comes back.
		expect(sess()).toMatchObject({ permissionMode: "deny", modeId: "plan" });
		expect(await rows()).toEqual([]);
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

	const apply = (op: string, args: Record<string, unknown>) => {
		const session = sess();
		if (op === "session.setMode") {
			session.modeId = args.modeId as string;
			return { session: { ...session } };
		}
		session.permissionMode = args.mode as "ask";
		if (args.autoClasses) session.autoClasses = args.autoClasses as never;
		else delete session.autoClasses;
		return {};
	};

	/** Holds the next `op` of the computer until let go. */
	function gate(op: "session.setMode" | "session.setPermissionMode") {
		let open = () => {};
		let reached = () => {};
		const there = new Promise<void>((resolve) => (reached = resolve));
		const go = new Promise<void>((resolve) => (open = resolve));
		let first = true;
		machine.onOp<Record<string, unknown>>(op, async (args) => {
			if (first) {
				first = false;
				reached();
				await go;
			}
			return apply(op, args);
		});
		return { there, open };
	}

	const event = () =>
		({
			locals: person.locals,
			request: new Request("http://x"),
			getClientAddress: () => "127.0.0.1",
		}) as never;
	const pick = (mode: "deny" | "ask" | "allow") =>
		setPermissionMode(event(), new MachineLink(deviceId), deviceId, "s1", { mode });
	const pickMode = (mode: string) =>
		setSessionMode(event(), new MachineLink(deviceId), deviceId, "s1", mode);

	it("still puts the step back when the user changed only the mode, in Cerea or on the computer", async () => {
		await run();
		await pickMode("custom");
		await end();
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "custom" });
		expect(sess().autoClasses).toBeUndefined();

		sess().modeId = "plan";
		await run();
		sess().modeId = "other";
		await end();
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "other" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
	});

	it("still puts the mode back when the user chose only the step", async () => {
		sess().modeId = "custom";
		await run();
		await pick("ask");
		await end();
		expect(sess()).toMatchObject({ permissionMode: "ask", modeId: "custom" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
	});

	it("does not bring Plan back over a step the user chose", async () => {
		await run();
		await pick("ask");
		await end();
		expect(sess()).toMatchObject({ permissionMode: "ask", modeId: "build" });
		expect(await rows()).toEqual([]);
	});

	it("skips the second of two runs that found the session idle together", async () => {
		machine.onOp("session.prompt", () => {
			sess().status = "busy";
			return {};
		});
		const both = await Promise.all([run(), run({ permissionMode: "deny" })]);
		expect(both.map((r) => r.status).sort()).toEqual(["sent", "skipped-still-running"]);
		expect(ops("session.prompt")).toHaveLength(1);
		expect(ops("session.setPermissionMode")).toHaveLength(1);
	});

	it.each(["session.setMode", "session.setPermissionMode"] as const)(
		"stops a run the user chose over without getting the lock (during %s)",
		async (op) => {
			restoreTiming.userWaitMs = 50;
			try {
				const held = gate(op);
				const running = run();
				await held.there;
				await pick("deny");
				held.open();
				expect(await running).toMatchObject({
					status: "failed",
					detail: expect.stringContaining("changed while the run was starting"),
				});
				expect(ops("session.prompt")).toHaveLength(0);
				expect(sess().permissionMode).toBe("deny");
				expect(sess().autoClasses).toBeUndefined();
				expect(await rows()).toEqual([]);
			} finally {
				restoreTiming.userWaitMs = 3_000;
			}
		}
	);

	it("stops a run when the choice landed before its row was written", async () => {
		let chosen = false;
		machine.onOp("session.get", async () => {
			if (!chosen && (await rows()).length) {
				chosen = true;
				sess().permissionMode = "deny";
			}
			return { session: { ...sess() } };
		});
		expect((await run()).status).toBe("failed");
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(sess().permissionMode).toBe("deny");
	});

	it("keeps what comes back when the user's choice is refused", async () => {
		await run();
		machine.onOp("session.setPermissionMode", () => {
			throw new OpError("invalid", "no");
		});
		await expect(pick("allow")).rejects.toBeDefined();
		machine.onOp<Record<string, unknown>>("session.setPermissionMode", (a) =>
			apply("session.setPermissionMode", a)
		);
		await end();
		expect(sess().permissionMode).toBe("allow");
		expect(sess().autoClasses).toBeUndefined();
	});

	it("goes back to a stricter step the computer refused or never got", async () => {
		await run();
		machine.onOp("session.setPermissionMode", () => {
			throw new OpError("unavailable", "gone");
		});
		await expect(pick("deny")).rejects.toBeDefined();
		machine.onOp<Record<string, unknown>>("session.setPermissionMode", (a) =>
			apply("session.setPermissionMode", a)
		);
		await end();
		expect(sess().permissionMode).toBe("deny");
		expect((await audited()).at(-1)).toBe("deny");
	});

	it("puts the step back although the earlier mode is gone", async () => {
		await run();
		machine.onOp("session.setMode", () => {
			throw new OpError("invalid", "no such mode");
		});
		await end();
		expect(sess()).toMatchObject({ permissionMode: "allow", modeId: "build" });
		expect(sess().autoClasses).toBeUndefined();
		expect(await rows()).toEqual([]);
	});

	it("keeps the mode to put back while the computer only cannot do it now", async () => {
		await run();
		machine.onOp("session.setMode", () => {
			throw new OpError("unavailable", "later");
		});
		await end();
		expect(sess().autoClasses).toBeUndefined();
		expect((await rows())[0].mode).toBeDefined();
	});

	it("does not let a Plan run overlap a restore", async () => {
		await run();
		const held = gate("session.setPermissionMode");
		const restoring = end();
		await held.there;
		let atPrompt: string | undefined;
		machine.onOp("session.prompt", () => {
			atPrompt = sess().permissionMode;
			return {};
		});
		const running = run({ permissionMode: "deny" });
		await new Promise((resolve) => setTimeout(resolve, 500));
		held.open();
		await Promise.all([restoring, running]);
		expect(atPrompt).toBe("deny");
		expect(sess().permissionMode).toBe("deny");
	});

	it("does not start a run on the session's own step while an earlier step is still on it", async () => {
		await run();
		machine.onOp("session.setPermissionMode", () => {
			throw new OpError("unavailable", "later");
		});
		machine.opLog.length = 0;
		const result = await run({ permissionMode: "ask", step: "session" });
		expect(result).toMatchObject({
			status: "failed",
			detail: expect.stringContaining("could not be put back yet"),
		});
		expect(ops("session.prompt")).toHaveLength(0);
	});

	it("lets a choice the user makes while a restore is running win", async () => {
		await run();
		const held = gate("session.setMode");
		const restoring = end();
		await held.there;
		const picking = pick("deny");
		await new Promise((resolve) => setTimeout(resolve, 300));
		held.open();
		await Promise.all([restoring, picking]);
		expect(sess().permissionMode).toBe("deny");
	});

	/** galopin's `setHeldMode`: leaving Plan lifts Deny to Ask, after the session was read. */
	function liftsPlan() {
		machine.onOp<{ modeId: string }>("session.setMode", ({ modeId }) => {
			const session = sess();
			const read = { ...session, modeId };
			if (session.modeId === "plan" && session.permissionMode === "deny") {
				session.permissionMode = "ask";
			}
			session.modeId = modeId;
			return { session: read };
		});
	}

	it("sets the run's step on what the session is after its mode changed", async () => {
		Object.assign(sess(), { permissionMode: "deny", modeId: "plan" });
		liftsPlan();
		await run({ permissionMode: "deny" });
		expect(sess().permissionMode).toBe("deny");
	});

	it("does not leave Plan lifted when the mode goes back", async () => {
		Object.assign(sess(), { permissionMode: "deny", modeId: "build" });
		liftsPlan();
		await run({ modeId: "plan" });
		await end();
		expect(sess()).toMatchObject({ permissionMode: "deny", modeId: "build" });
	});

	it("leaves a new session under a reused id alone", async () => {
		await run();
		sess().createdAt = new Date().toISOString();
		machine.opLog.length = 0;
		await end();
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(ops("session.setMode")).toHaveLength(0);
		expect(await rows()).toEqual([]);
	});

	it("records Ask afterwards when nothing was recorded before", async () => {
		await run({}, "person");
		await end();
		expect(await audited()).toEqual(["auto", "ask"]);
		// Also where the step itself did not change.
		await collections.codeAudit.deleteMany({});
		sess().permissionMode = "allow";
		await run({ step: "allow" }, "person");
		await end();
		expect(await audited()).toEqual(["allow", "ask"]);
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
