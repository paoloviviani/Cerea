/**
 * `agentRoute` against fake machines over a real WebSocket and real Mongo: who gets through, which
 * computer, and what each refusal of the code panel's shared code is called here.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { COMPUTER_CALL_ERRORS, computerId } from "#lib/api/v3/agentCommon.ts";
import { defineEndpoint } from "#lib/api/v3/define.ts";

const flags = vi.hoisted(() => ({ on: true, access: true, terminal: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.on,
	codeAgentsAllowedFor: async () => flags.access,
	codeTerminalEnabled: () => flags.terminal,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { acceptMachineConnection, MachineLink } = await import("#lib/server/code/machines.ts");
const { callOp } = await import("#lib/server/code/panel/errors.ts");
const { requireTerminalAllowed } = await import("#lib/server/code/panel/gates.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const { agentRoute } = await import("../agentRoute.ts");
const { ApiProblem, toProblem } = await import("../problem.ts");
const { getPairedDevice } = await import("#lib/server/codeDevices.ts");
const { resolveReplyTarget } = await import("#lib/server/code/panel/lookup.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");
const { OpError } = await import("#lib/types/machineProtocol.ts");

const common = {
	area: "agents",
	access: "user",
	recentSignIn: true,
	summary: "A test entry.",
	errors: COMPUTER_CALL_ERRORS,
} as const;

const read = agentRoute(
	defineEndpoint({
		...common,
		errors: [...COMPUTER_CALL_ERRORS, "file_changed"],
		name: "testRead",
		method: "GET",
		path: "/api/v3/agents/test",
		query: z.object({ computerId, terminal: z.string().optional() }),
		response: z.object({ deviceId: z.string(), workspaces: z.number() }),
	}),
	async ({ event, device, deviceId, link, query }) => {
		if (query.terminal) await requireTerminalAllowed(event, device, deviceId);
		const { workspaces } = await callOp(() => link.workspaceList());
		return { deviceId, workspaces: workspaces.length };
	}
);

const write = agentRoute(
	defineEndpoint({
		...common,
		name: "testWrite",
		method: "POST",
		path: "/api/v3/agents/test",
		body: z.object({ computerId }),
		response: z.object({ name: z.string() }),
	}),
	({ device }) => ({ name: device.name })
);

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Machine = InstanceType<typeof FakeMachine>;
type Options = ConstructorParameters<typeof FakeMachine>[2];

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let owner: User;
let stranger: User;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: Machine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			const principal = principals.get(String(req.headers["x-test-machine"]));
			if (principal) acceptMachineConnection(ws, req, principal, "test-token");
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
	Object.assign(flags, { on: true, access: true, terminal: true });
	({ owner, stranger } = await twoUsers());
});

afterEach(async () => {
	for (const m of open.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	principals.clear();
	await cleanupTestData();
});

async function machine(options: Options = {}, { confirmed = true } = {}) {
	const id = randomUUID();
	principals.set(id, {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(m);
	const { deviceId } = await m.hello();
	if (confirmed) {
		const row = await db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
		if (row && row.status === "pending") await confirmPendingDevice(row);
	}
	return { m, deviceId };
}

const app = () => appToken(owner);
const get = async (deviceId: string, extra = "") =>
	call(read, await app(), { query: `computerId=${deviceId}${extra}` });

const staleApp = async (user: User) => ({
	token: (
		await signIn(user.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		})
	).accessToken,
});

describe("agentRoute", () => {
	it("hands over the user's computer and its live link, from the query or the body", async () => {
		const { deviceId } = await machine();
		expect((await get(deviceId)).body).toEqual({ deviceId, workspaces: 0 });
		const posted = await call(write, await app(), { body: { computerId: deviceId } });
		expect(posted.body).toEqual({ name: "Fake" });
	});

	it("refuses signed out, an old sign-in, and someone else's computer, administrator or not", async () => {
		const { deviceId } = await machine();
		const query = `computerId=${deviceId}`;
		expect((await call(read, "signedOut", { query })).status).toBe(401);
		const stale = await call(read, await staleApp(owner), { query });
		expect(stale.body.code).toBe("reauth_required");

		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		const other = await call(read, await appToken(stranger), { query });
		expect([other.status, other.body.code]).toEqual([404, "not_found"]);
		const posted = await call(write, await appToken(stranger), {
			body: { computerId: deviceId },
		});
		expect(posted.body).toMatchObject({ code: "not_found", detail: "No such computer." });
		expect((await get("nonsense")).body.code).toBe("not_found");
		expect((await get(new ObjectId().toString())).body.code).toBe("not_found");
	});

	it("refuses without the panel or the right to agents, before the body", async () => {
		flags.access = false;
		const res = await call(write, await app(), { body: {} });
		expect([res.status, res.body.code]).toEqual([404, "not_found"]);
		flags.access = true;
		flags.on = false;
		expect((await call(write, await app(), { body: {} })).body.code).toBe("not_found");
	});

	it("refuses a computer that is waiting, and one that only offers connectors", async () => {
		const waiting = await machine({}, { confirmed: false });
		const res = await get(waiting.deviceId);
		expect([res.status, res.body.code]).toEqual([409, "computer_not_confirmed"]);
		const files = await machine({ machine: { mode: "connectors", capabilities: { mcp: true } } });
		expect((await get(files.deviceId)).body.code).toBe("not_found");
	});

	it("says a computer is offline only after its policy has had its say", async () => {
		const { m, deviceId } = await machine();
		m.close();
		await vi.waitFor(async () => expect((await get(deviceId)).body.code).toBe("computer_offline"));
		// The default fake policy allows no terminal.
		const refused = await get(deviceId, "&terminal=1");
		expect([refused.status, refused.body.code]).toEqual([403, "refused_by_computer"]);
		flags.terminal = false;
		expect((await get(deviceId, "&terminal=1")).body.code).toBe("not_found");
	});

	it("maps what the computer answers", async () => {
		const { m, deviceId } = await machine();
		m.onOp("workspace.list", () => {
			throw new OpError("unsupported", "Too old.");
		});
		expect((await get(deviceId)).body).toMatchObject({
			code: "not_supported_by_computer",
			status: 409,
			detail: "Too old.",
		});
		m.onOp("workspace.list", () => {
			throw new OpError("conflict", "Changed.", { revision: "r2" });
		});
		expect((await get(deviceId)).body).toMatchObject({
			code: "file_changed",
			details: { revision: "r2" },
		});
	});

	it("tells a request the computer may have carried out from one it never got", async () => {
		const { m, deviceId } = await machine();
		let asked = () => {};
		const received = new Promise<void>((resolve) => (asked = resolve));
		m.onOp("workspace.list", () => {
			asked();
			return new Promise(() => {});
		});
		const pending = get(deviceId);
		await received;
		m.close();
		expect((await pending).body).toMatchObject({ code: "computer_did_not_answer", status: 504 });
	});

	it("does not call a computer that answers offline, whatever failed on it", async () => {
		const { m, deviceId } = await machine();
		m.onOp("workspace.list", () => {
			throw new OpError("unavailable", "No space left on device.");
		});
		expect((await get(deviceId)).body).toMatchObject({ code: "upstream_error", status: 502 });
	});

	it("tells a removed computer from one to enrol again, and the old routes as before", async () => {
		const { m, deviceId } = await machine();
		m.close();
		const set = (fields: Record<string, unknown>) =>
			db().codeDevices.updateOne(
				{ _id: new ObjectId(deviceId) },
				{ $set: { status: "revoked", ...fields } }
			);
		const old = () =>
			getPairedDevice(owner.locals, deviceId).then(
				() => null,
				(thrown) => [thrown.status, thrown.body.message]
			);
		await set({});
		expect((await get(deviceId)).body).toMatchObject({
			code: "not_found",
			detail: "No such computer.",
		});
		expect(await old()).toEqual([409, "That device is not paired yet."]);
		await set({ revokedAt: new Date() });
		expect((await get(deviceId)).body).toMatchObject({
			code: "conflict",
			detail: "That computer must be enrolled again first.",
		});
		expect(await old()).toEqual([409, "That device is not paired yet."]);
	});

	it("keeps why a reply's target could not be looked up, and the old 404", async () => {
		const { m, deviceId } = await machine();
		const link = new MachineLink(deviceId);
		const old = () =>
			resolveReplyTarget(link, "parent", "child").then(
				() => null,
				(thrown) => [thrown.status, thrown.body.message, toProblem(thrown).code]
			);
		const sentence = "No such session on this computer.";
		for (const [code, apiCode] of [
			["not_found", "not_found"],
			["backend", "upstream_error"],
		] as const) {
			m.onOp("session.get", () => {
				throw new OpError(code, "Said.");
			});
			expect(await old()).toEqual([404, sentence, apiCode]);
		}
		m.close();
		await vi.waitFor(async () => expect(await old()).toEqual([404, sentence, "computer_offline"]));
	});

	it("fails a handler that answers a code its entry does not declare", async () => {
		const { deviceId } = await machine();
		const undeclared = agentRoute(
			defineEndpoint({
				...common,
				errors: [],
				name: "testUndeclared",
				method: "GET",
				path: "/api/v3/agents/undeclared",
				query: z.object({ computerId }),
				response: z.object({}),
			}),
			() => {
				throw new ApiProblem("commit_failed", "No.");
			}
		);
		const res = await call(undeclared, await app(), { query: `computerId=${deviceId}` });
		expect(res.body).toMatchObject({
			code: "internal",
			detail: "testUndeclared does not declare commit_failed.",
		});
	});

	it.each<[string, z.ZodObject | undefined, z.ZodObject | undefined]>([
		["twice", z.object({ computerId }), z.object({ computerId })],
		["optional", z.object({ computerId: computerId.optional() }), undefined],
		["with a default", undefined, z.object({ computerId: computerId.default("x") })],
	])("will not serve an entry whose computerId is %s", (_, query, body) => {
		expect(() =>
			agentRoute(
				defineEndpoint({
					...common,
					name: "testWrong",
					method: "POST",
					path: "/api/v3/agents/wrong",
					query,
					body,
					response: z.object({}),
				}),
				() => ({})
			)
		).toThrow("computerId");
	});

	it("will not serve an entry that names no computer", () => {
		expect(() =>
			agentRoute(
				defineEndpoint({
					...common,
					name: "testNone",
					method: "GET",
					path: "/api/v3/agents/none",
					response: z.object({}),
				}),
				() => ({})
			)
		).toThrow("computerId");
	});
});
