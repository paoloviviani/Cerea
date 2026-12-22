/**
 * What happens around the re-key while it runs (ADR 0161 decision 5): merges wait, and a machine's
 * hello finds its row under either key and never inserts a second one.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

// The hello asks the gateway about the account before it writes anything; there is none here.
vi.mock("#lib/server/code/machineAuth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/code/machineAuth.ts")>()),
	resolveMachineUser: async () => null,
}));

const dbm = await import("#lib/server/database.ts");
const { ready } = dbm;
const { PERSON_KEY_MIGRATION_ID } = await import("#lib/types/PersonKeyMigration.ts");
const { setPersonKeyMigrationEnabledForTests } = await import("./personKey");
const { foldPendingStrays, mergeStrays } = await import("./gatewayLogin");
const { forgetGatewaySession, gatewaySessionCheck, settleGatewayFolds } =
	await import("#lib/server/gatewaySession.ts");
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { FakeMachine } = await import("../../../../tests/fake-machine");

const GID = "gw-window-0000-4000-8000-000000000001";

async function setRecord(state: "running" | "done" | "failed" | null) {
	await dbm.collections.personKeyMigration.deleteMany({});
	if (!state) return;
	await dbm.collections.personKeyMigration.insertOne({
		_id: PERSON_KEY_MIGRATION_ID,
		state,
		mode: "gateway",
		startedAt: new Date(),
		updatedAt: new Date(),
		targets: {},
	});
}

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(() => setPersonKeyMigrationEnabledForTests(true));
afterEach(async () => {
	setPersonKeyMigrationEnabledForTests(undefined);
	await dbm.collections.personKeyMigration.deleteMany({});
	await dbm.collections.codeDevices.deleteMany({});
	await dbm.collections.conversations.deleteMany({});
	await cleanupTestData();
});

async function strayAndTarget() {
	const user = (id: ObjectId, extra: Record<string, unknown> = {}) => ({
		_id: id,
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "n",
		hfUserId: new ObjectId().toString(),
		...extra,
	});
	const strayId = new ObjectId();
	const targetId = new ObjectId();
	await dbm.collections.users.insertMany([
		user(strayId, { gatewayUserId: `${GID}-stray` }),
		user(targetId, { gatewayUserId: `${GID}-target` }),
	] as never);
	const conv = new ObjectId();
	await dbm.collections.conversations.insertOne({
		_id: conv,
		userId: strayId,
		title: "t",
		messages: [],
		model: "m",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { strayId, targetId, conv };
}

describe("merges wait while the re-key runs", () => {
	it("login-time merges (mergeStrays, foldPendingStrays) do nothing in the window, and run after it", async () => {
		const { strayId, targetId, conv } = await strayAndTarget();
		const stray = (await dbm.collections.users.findOne({ _id: strayId })) as never;
		await setRecord("running");
		await mergeStrays([stray], targetId);
		await foldPendingStrays(targetId, [strayId]);
		expect(await dbm.collections.users.findOne({ _id: strayId })).not.toBeNull();
		expect(
			((await dbm.collections.conversations.findOne({ _id: conv })) as { userId: ObjectId }).userId
		).toEqual(strayId);

		await setRecord("done");
		await mergeStrays([stray], targetId);
		expect(await dbm.collections.users.findOne({ _id: strayId })).toBeNull();
		expect(
			((await dbm.collections.conversations.findOne({ _id: conv })) as { userId: string }).userId
		).toBe(`${GID}-target`);
	});

	it("is not paused when the re-key is not enabled", async () => {
		setPersonKeyMigrationEnabledForTests(false);
		const { strayId, targetId } = await strayAndTarget();
		await setRecord("running");
		await mergeStrays([(await dbm.collections.users.findOne({ _id: strayId })) as never], targetId);
		expect(await dbm.collections.users.findOne({ _id: strayId })).toBeNull();
	});

	it("the background fold leaves lastMergeSyncAt unstamped, and folds at the first check after", async () => {
		const { strayId, targetId, conv } = await strayAndTarget();
		const sessionId = `s-${new ObjectId()}`;
		await dbm.collections.sessions.insertOne({
			_id: new ObjectId(),
			sessionId,
			userId: targetId,
			createdAt: new Date(),
			updatedAt: new Date(),
			expiresAt: new Date(Date.now() + 3_600_000),
		} as never);
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString());
			const p = url.pathname.replace(/^.*\/v1/, "");
			const body =
				p === "/me/identities"
					? { id: `${GID}-target`, identities: [], merged_from: [`${GID}-stray`] }
					: { id: `${GID}-target`, is_admin: false, groups: [], merged_at: "2026-01-01T00:00:00Z" };
			return new Response(JSON.stringify(body), { status: 200 });
		}) as typeof fetch;
		const opts = { baseUrl: "http://gateway:8000/v1", userToken: true, fetchImpl };

		await setRecord("running");
		await gatewaySessionCheck(sessionId, "tok", opts);
		await settleGatewayFolds();
		expect(await dbm.collections.users.findOne({ _id: strayId })).not.toBeNull();
		expect(
			(await dbm.collections.users.findOne({ _id: targetId }))?.lastMergeSyncAt
		).toBeUndefined();

		await setRecord("done");
		forgetGatewaySession(sessionId);
		await gatewaySessionCheck(sessionId, "tok", opts);
		await settleGatewayFolds();
		expect(await dbm.collections.users.findOne({ _id: strayId })).toBeNull();
		expect(
			((await dbm.collections.conversations.findOne({ _id: conv })) as { userId: string }).userId
		).toBe(`${GID}-target`);
		expect(
			(await dbm.collections.users.findOne({ _id: targetId }))?.lastMergeSyncAt?.toISOString()
		).toBe("2026-01-01T00:00:00.000Z");
		forgetGatewaySession(sessionId);
	});
});

describe("a machine's hello during the window", () => {
	let httpServer: Server;
	let wss: WebSocketServer;
	let port: number;
	let principal: Parameters<typeof acceptMachineConnection>[2];
	const open: Array<InstanceType<typeof FakeMachine>> = [];
	let user: Awaited<ReturnType<typeof createTestUser>>;

	beforeAll(async () => {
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
		await dbm.collections.users.updateOne({ _id: user.user._id }, { $set: { gatewayUserId: GID } });
		principal = {
			userId: user.user._id,
			sub: user.user.hfUserId,
			iss: "http://fake-issuer.invalid",
			exp: Math.floor(Date.now() / 1000) + 3600,
			machineId: randomUUID(),
			machineName: "fake machine",
		};
		await setRecord("running");
	});
	afterEach(() => {
		for (const m of open.splice(0)) m.close();
	});

	const url = () => `ws://127.0.0.1:${port}/api/v2/code/machine`;
	const connect = () => {
		const m = new FakeMachine(
			url(),
			{},
			{ machine: { mode: "connectors", capabilities: { mcp: true } } }
		);
		open.push(m);
		return m;
	};
	const device = (userId: unknown, extra: Record<string, unknown> = {}) => ({
		_id: new ObjectId(),
		userId,
		machineId: principal.machineId,
		name: "old name",
		status: "paired",
		pairedAt: new Date("2026-11-01T10:00:00Z"),
		pairedVia: "app",
		sub: principal.sub,
		iss: principal.iss,
		backends: [],
		createdAt: new Date(),
		updatedAt: new Date(),
		machine: { mode: "connectors", capabilities: { mcp: true } },
		...extra,
	});
	const rows = () =>
		dbm.collections.codeDevices.find({ machineId: principal.machineId } as never).toArray();

	it("finds the row under the old key, keeps one row, and writes it under the person key with every field kept", async () => {
		const old = device(user.user._id);
		await dbm.collections.codeDevices.insertOne(old as never);
		const hello = await connect().hello();
		expect(hello.deviceId).toBe(old._id.toHexString());
		const all = await rows();
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({ status: "paired", pairedVia: "app" });
		expect((all[0].userId as unknown) === GID).toBe(true);
		expect(all[0].pairedAt).toEqual(old.pairedAt);
	});

	it("when a row exists under both keys, takes the new-key one and inserts nothing", async () => {
		const oldRow = device(user.user._id);
		const newRow = device(GID, { name: "new" });
		await dbm.collections.codeDevices.insertMany([oldRow, newRow] as never);
		const hello = await connect().hello();
		expect(hello.deviceId).toBe(newRow._id.toHexString());
		expect(await rows()).toHaveLength(2);
		// The old-key row is untouched, for the re-key to fold (the new-key row is kept).
		expect(
			((await dbm.collections.codeDevices.findOne({ _id: oldRow._id })) as { name: string }).name
		).toBe("old name");
	});

	it("inserts under the person key when neither exists, and a second hello reuses it", async () => {
		const first = await connect().hello();
		const second = await connect().hello();
		expect(second.deviceId).toBe(first.deviceId);
		const all = await rows();
		expect(all).toHaveLength(1);
		expect((all[0].userId as unknown) === GID).toBe(true);
	});

	it("a machine revoked under either key stays revoked", async () => {
		await dbm.collections.codeDevices.insertMany([
			device(user.user._id, { status: "revoked" }),
			device(GID, { status: "paired" }),
		] as never);
		const machine = connect();
		const ws = (machine as unknown as { ws: import("ws").WebSocket }).ws;
		const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
		void machine.hello();
		expect(await closed).toBe(4403);
		expect(await rows()).toHaveLength(2);
	});

	it("outside the window (not enabled) it is the lookup it always was: by the ObjectId", async () => {
		setPersonKeyMigrationEnabledForTests(false);
		const old = device(user.user._id);
		await dbm.collections.codeDevices.insertOne(old as never);
		await connect().hello();
		const all = await rows();
		expect(all).toHaveLength(1);
		expect((all[0].userId as ObjectId).equals(user.user._id)).toBe(true);
	});
});
