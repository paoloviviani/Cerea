/**
 * `/api/v3/computers`, the `computer` event and the detail and sign-in of a computer's connector,
 * against fake machines over a real WebSocket and real Mongo.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerItem } from "#lib/api/v3/computers.ts";

const flags = vi.hoisted(() => ({
	agents: true,
	local: true,
	access: "ok" as "ok" | "not_granted",
	login: true,
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.agents,
	codeAgentsAccessFor: async () => (flags.agents ? "granted" : "refused") as "granted",
	localConnectorsEnabled: () => flags.local,
	localConnectorsAccessFor: async () => flags.access,
}));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	get loginEnabled() {
		return flags.login;
	},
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
const { acceptMachineConnection, isMachineOnline } = await import("#lib/server/code/machines.ts");
const { eventStream } = await import("../events.ts");
const { appToken, call, eventReader, twoUsers } = await import("./apiHarness.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const computers = await import("../../../../../routes/api/v3/computers/+server.ts");
const confirm = await import("../../../../../routes/api/v3/computers/confirm/+server.ts");
const upgrade = await import("../../../../../routes/api/v3/computers/upgrade/+server.ts");
const pairing = await import("../../../../../routes/api/v3/computers/pairing-code/+server.ts");
const { mintPairingCode } = await import("#lib/server/code/pairingCodes.ts");
const { mintAppPairing } = await import("#lib/server/code/appPairing.ts");
const { POST: signOutOfWeb } = await import("../../../../../routes/logout/+server.ts");
const { logger } = await import("#lib/server/logger.ts");
const { authenticateRequest } = await import("#lib/server/auth.ts");
const { disableRekey } = await import("#lib/server/identity/restPersonKey.testHelpers.ts");
const { forcePersonKeyStateForTests } = await import("#lib/server/identity/personKey.ts");
const detail = await import("../../../../../routes/api/v3/connectors/detail/+server.ts");
const signInRoute = await import("../../../../../routes/api/v3/connectors/sign-in/+server.ts");
const signOut = await import("../../../../../routes/api/v3/connectors/sign-out/+server.ts");
const localCallback =
	await import("../../../../../routes/api/v2/local-connectors/oauth/callback/+server.ts");
const { load: signedInLoad } = await import("../../../../../routes/mcp/signed-in/+page.server.ts");
const { resetLocalListCache } = await import("#lib/server/mcp/local.ts");
const { MachineLink } = await import("#lib/server/code/machines.ts");
const { removeOwnedDevice } = await import("#lib/server/code/removeDevice.ts");
const { localMachineViews } = await import("#lib/server/localConnectors.ts");
const { listLocalMachines } = await import("#lib/localConnectorsApi.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { APP_VERSION } = await import("#lib/utils/appVersion.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");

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
	Object.assign(flags, { agents: true, local: true, access: "ok", login: true });
	({ owner, stranger } = await twoUsers());
});

afterEach(async () => {
	for (const m of open.splice(0)) m.close();
	await settle();
	principals.clear();
	resetLocalListCache();
	await db().localConnectorOauth.deleteMany({});
	await db().codePairingCodes.deleteMany({});
	await cleanupTestData();
});

const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

async function machine(name: string, options: Options = {}, user: User = owner, id = randomUUID()) {
	principals.set(id, {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: name,
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(m);
	const hello = await m.hello();
	return { m, id: hello.deviceId, machineId: id };
}

const connectorsMachine = (name: string, servers: object[] = [], user: User = owner) =>
	machine(
		name,
		{
			backends: [],
			machine: { mode: "connectors", capabilities: { mcp: true } },
			mcp: {
				servers: servers as never,
				authorizationUrl: "https://provider.invalid/authorize?state=machine-state",
			},
		},
		user
	);

const appOf = (user: User) => appToken(user);
const staleApp = async (user: User) => ({
	token: (
		await signIn(user.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		})
	).accessToken,
});
const asAdmin = async (user: User) => {
	await db().users.updateOne({ _id: user.user._id }, { $set: { isAdmin: true } });
	return appOf(user);
};

const list = async (user: User = owner, query = "") =>
	call(computers.GET, await appOf(user), { query });
const items = async (user: User = owner) =>
	(await list(user)).body.items as Required<ComputerItem>[];
const patch = async (body: unknown, user: User = owner) =>
	call(computers.PATCH, await appOf(user), { body });
const remove = async (id: string, user: User = owner) =>
	call(computers.DELETE, await appOf(user), { query: `id=${id}` });
const post = async (route: typeof confirm, id: string, user: User = owner) =>
	call(route.POST, await appOf(user), { body: { id } });
/** The user's Confirm in the web interface, the only place for a computer with coding agents. */
const freshWeb = async (user: User = owner) => {
	await db().sessions.updateOne(
		{ sessionId: user.locals.sessionId },
		{ $set: { authTime: new Date() } }
	);
	return user;
};
const confirmInWeb = async (id: string, user: User = owner) =>
	call(confirm.POST, await freshWeb(user), { body: { id } });
const row = (id: string) => db().codeDevices.findOne({ _id: new ObjectId(id) });

const IN_PLACE = { inPlace: true, reason: "systemd" };
const outdated = (extra: Options = {}) => ({
	agentVersion: "0.0.1",
	agentUpgrade: IN_PLACE,
	...extra,
});

describe("GET /computers", () => {
	it("lists every computer of the user's, whatever it is used for, with its states", async () => {
		const agent = await machine("b agent");
		const only = await connectorsMachine("a files", [
			{ name: "notes", transport: "stdio", state: "ready", allowedTools: ["read"] },
			{ name: "cerea-playwright", transport: "stdio", state: "ready" },
		]);
		await connectorsMachine("not mine", [], stranger);
		await db().codeDevices.insertOne({
			_id: new ObjectId(),
			userId: owner.user._id,
			machineId: "cloud",
			name: "c cloud",
			status: "paired",
			cloudEnvironmentId: new ObjectId(),
			backends: [],
			policy: {},
			credentialState: "ok",
			sub: "s",
			iss: "i",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const found = await items();
		expect(found.map((c) => c.name)).toEqual(["a files", "b agent", "c cloud"]);
		const [files, coding, cloud] = found;
		// A connectors computer has no `agents.detail`, so this is where its own app finds it.
		expect(files).toMatchObject({
			id: only.id,
			machineId: only.machineId,
			kind: "computer",
			system: "linux",
			pending: false,
			online: true,
			removable: true,
			agents: { used: false, switchable: false, reason: "connectors_only" },
		});
		expect(files.galopin).toBeUndefined();
		expect(files.connectors.servers).toEqual([
			expect.objectContaining({
				id: `local:${only.id}:notes`,
				name: "notes",
				state: "ready",
				allowedTools: ["read"],
			}),
		]);
		expect(coding).toMatchObject({
			id: agent.id,
			pending: true,
			agents: { used: true, switchable: false, reason: "not_confirmed" },
			galopin: { version: "0.1.0" },
			connectors: { servers: [] },
		});
		expect(cloud).toMatchObject({
			kind: "cloud_environment",
			removable: false,
			agents: { reason: "cloud_environment" },
		});
	});

	it("says that the desktop app runs a computer, one for connectors only too", async () => {
		const app = await connectorsMachine("app", []);
		const plain = await connectorsMachine("plain", []);
		const run = async (id: string, reason: string) =>
			db().codeDevices.updateOne(
				{ _id: new ObjectId(id) },
				{ $set: { agentRunMode: "terminal", agentUpgrade: { inPlace: false, reason } } }
			);
		await run(app.id, "desktop_app");
		await run(plain.id, "foreground");
		expect((await items()).map((c) => [c.name, c.runMode])).toEqual([
			["app", "desktop_app"],
			["plain", "terminal"],
		]);
	});

	it("pages with a cursor", async () => {
		await machine("one");
		await machine("two");
		const first = await list(owner, "limit=1");
		expect(first.body.items.map((c: { name: string }) => c.name)).toEqual(["one"]);
		const second = await list(owner, `limit=1&cursor=${first.body.nextCursor}`);
		expect(second.body).toMatchObject({ items: [{ name: "two" }], nextCursor: null });
		expect((await list(owner, "cursor=nonsense")).body.code).toBe("invalid_cursor");
	});

	it("names the computers the user removed, also without the right to see them", async () => {
		const [gone, revoked] = [await machine("gone"), await machine("revoked")];
		await machine("kept");
		await removeOwnedDevice(owner.user._id, gone.id);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(revoked.id) },
			{ $set: { status: "revoked", revokedAt: new Date() } }
		);
		const first = (await list(owner, "include=agents&limit=1")).body;
		expect(first.removedIds).toEqual([gone.id]);
		const next = await list(owner, `include=agents&limit=1&cursor=${first.nextCursor}`);
		expect(next.body).not.toHaveProperty("removedIds");
		expect((await list(owner)).body).not.toHaveProperty("removedIds");
		expect((await list(stranger, "include=agents")).body.removedIds).toEqual([]);
		flags.agents = false;
		const denied = (await list(owner, "include=agents")).body;
		expect(denied.items).toEqual([]);
		expect(denied.removedIds).toEqual([gone.id]);
	});

	it("reads the computers once, however many there are", async () => {
		for (const name of ["one", "two", "three"]) await machine(name);
		const token = await appOf(owner);
		const find = vi.spyOn(db().codeDevices, "find");
		const findOne = vi.spyOn(db().codeDevices, "findOne");
		expect((await call(computers.GET, token)).body.items).toHaveLength(3);
		expect(find).toHaveBeenCalledTimes(1);
		expect(findOne).not.toHaveBeenCalled();
		find.mockRestore();
		findOne.mockRestore();
	});

	it("needs no recent sign-in, refuses a stranger to the API and gains nothing for an administrator", async () => {
		await connectorsMachine("mine");
		expect((await call(computers.GET, await staleApp(owner))).status).toBe(200);
		expect((await call(computers.GET, "signedOut")).status).toBe(401);
		expect((await call(computers.GET, await asAdmin(stranger))).body.items).toEqual([]);
	});
});

describe("GET /computers?include=agents", () => {
	const full = {
		policy: {
			workspaceRoots: ["/srv/secret-root"],
			allowFreeModels: false,
			fileDeny: ["*.pem"],
			terminal: "allowed" as const,
			fileWrite: "allowed" as const,
			permission: { max: { bash: "ask", edit: "allow" } },
		},
		machine: { capabilities: { files: true, git: true, runTools: true } },
	};
	const listed = async (user: User, query: string) =>
		(await list(user, query)).body.items as ComputerItem[];
	const withAgents = () => listed(owner, "include=agents");

	it("adds what a session screen reads, and nothing the web does not show", async () => {
		const agent = await machine("agent", full);
		const [computer] = await withAgents();
		expect(computer.agents.detail).toEqual({
			machineId: agent.machineId,
			engines: [
				{
					id: "opencode",
					version: "1.18.31",
					default: true,
					capabilities: {
						files: true,
						images: true,
						usage: true,
						compact: true,
						revert: false,
						revertFiles: false,
						revertPreview: false,
						unrevert: false,
						fork: false,
						efforts: false,
						plan: true,
						steer: false,
						queue: false,
						showUser: false,
					},
				},
			],
			capabilities: expect.objectContaining({ files: true, git: true, terminal: false }),
			policy: {
				files: "read",
				fileWrite: "allowed",
				terminal: "allowed",
				agentTools: "allowed",
				permissionCeiling: { bash: "ask" },
			},
			credential: "ok",
		});
		const text = JSON.stringify(computer);
		for (const internal of ["secret-root", "pem", "runTools", "fake-issuer"]) {
			expect(text).not.toContain(internal);
		}
		const [plain] = await items();
		expect(plain.agents).not.toHaveProperty("detail");
	});

	it("lists a computer whose row has no sign-in state", async () => {
		const agent = await machine("agent", full);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agent.id) },
			{ $set: { credentialState: null as never } }
		);
		const [computer] = await withAgents();
		expect(computer.agents.detail?.credential).toBe("ok");
	});

	it("gives the web's own session what only its pages show", async () => {
		await machine("agent", full);
		await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
		const res = await call(computers.GET, owner, { query: "include=agents" });
		const [computer] = res.body.items as ComputerItem[];
		expect(computer.agents.detail?.web?.workspaceRoots).toEqual(["/srv/secret-root"]);
		const [app] = await withAgents();
		expect(app.agents.detail).not.toHaveProperty("web");
	});

	it("tells the web that a computer was paired to keep its own models, from any galopin", async () => {
		const policy = { ...full.policy, allowFreeModels: false };
		await machine("forced", { ...full, policy });
		await machine("held back", { ...full, policy: { ...policy, ownModelsPaired: true } });
		await machine("older", { ...full, policy: { ...policy, allowFreeModels: true } });
		await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
		const res = await call(computers.GET, owner, { query: "include=agents" });
		expect(
			(res.body.items as ComputerItem[])
				.filter((c) => c.agents.detail?.web?.ownModelsPaired)
				.map((c) => c.name)
				.sort()
		).toEqual(["held back", "older"]);
	});

	it("does not ask a computer for its connectors, which a session screen does not wait for", async () => {
		const agent = await machine("agent with mcp", {
			machine: { mode: "agent", capabilities: { mcp: true } },
			mcp: { servers: [] },
		});
		expect((await confirmInWeb(agent.id)).status).toBe(200);
		resetLocalListCache();
		const asked = vi.spyOn(MachineLink.prototype, "mcpList");
		await withAgents();
		expect(asked).not.toHaveBeenCalled();
		await items();
		expect(asked).toHaveBeenCalled();
		asked.mockRestore();
	});

	it("is absent for a computer without agents, and without the right to them", async () => {
		await connectorsMachine("files");
		const [files] = await withAgents();
		expect(files.agents).not.toHaveProperty("detail");
		flags.agents = false;
		const rows = await withAgents();
		expect(rows.some((row) => row.agents.detail)).toBe(false);
	});

	it("needs a recent sign-in, as the panel's own list of computers does", async () => {
		await machine("agent", full);
		const stale = await staleApp(owner);
		const res = await call(computers.GET, stale, { query: "include=agents" });
		expect(res.body.code).toBe("reauth_required");
		expect((await call(computers.GET, "signedOut", { query: "include=agents" })).status).toBe(401);
		expect(await listed(stranger, "include=agents")).toEqual([]);
	});
});

describe("the two rights", () => {
	async function world() {
		const pendingAgent = await machine("agent waiting");
		const agent = await machine("agent with mcp", {
			machine: { mode: "agent", capabilities: { mcp: true } },
			mcp: { servers: [] },
		});
		expect((await confirmInWeb(agent.id)).status).toBe(200);
		const only = await connectorsMachine("connectors only");
		return { pendingAgent, agent, only };
	}
	const names = async () => (await items()).map((c) => c.name);

	it("coding agents alone: the Agents panel's computers, and no action on others", async () => {
		const { pendingAgent, only } = await world();
		flags.local = false;
		expect(await names()).toEqual(["agent waiting", "agent with mcp"]);
		expect((await remove(only.id)).status).toBe(404);
		expect((await patch({ id: only.id, neverReview: true })).status).toBe(404);
		expect((await items())[1].connectors.servers).toEqual([]);
		expect((await confirmInWeb(pendingAgent.id)).status).toBe(200);
	});

	it("local connectors alone: the Connectors tab's computers, and no action on agents", async () => {
		const { pendingAgent, agent, only } = await world();
		flags.agents = false;
		expect(await names()).toEqual(["agent with mcp", "connectors only"]);
		const [first] = await items();
		expect(first.galopin).toBeUndefined();
		expect(first.agents).toMatchObject({
			switchable: false,
			reason: "not_available",
			neverReview: false,
		});
		expect((await confirmInWeb(pendingAgent.id)).status).toBe(404);
		expect((await remove(pendingAgent.id)).status).toBe(404);
		for (const body of [{ agents: false }, { neverReview: true }]) {
			expect((await patch({ id: agent.id, ...body })).body.code).toBe("forbidden");
		}
		expect((await post(upgrade, agent.id)).body.code).toBe("upgrade_unavailable");
		expect((await remove(only.id)).status).toBe(204);
		expect((await remove(agent.id)).status).toBe(204);
	});

	it("with neither, nothing is there", async () => {
		const { only } = await world();
		flags.agents = false;
		flags.local = false;
		for (const res of [
			await list(),
			await patch({ id: only.id, neverReview: true }),
			await remove(only.id),
			await confirmInWeb(only.id),
			await post(upgrade, only.id),
		]) {
			expect(res.body.code).toBe("not_found");
		}
		expect((await row(only.id))?.status).toBe("paired");
	});
});

describe("another user, signed out and an administrator", () => {
	it("finds nothing to change on someone else's computer", async () => {
		const { id } = await machine("mine", outdated());
		const admin = await asAdmin(stranger);
		for (const res of [
			await call(computers.PATCH, admin, { body: { id, neverReview: true } }),
			await call(computers.DELETE, admin, { query: `id=${id}` }),
			await call(confirm.POST, admin, { body: { id } }),
			await call(upgrade.POST, admin, { body: { id } }),
		]) {
			expect(res.status).toBe(404);
		}
		for (const res of [
			await call(computers.PATCH, "signedOut", { body: { id, neverReview: true } }),
			await call(computers.DELETE, "signedOut", { query: `id=${id}` }),
			await call(confirm.POST, "signedOut", { body: { id } }),
			await call(upgrade.POST, "signedOut", { body: { id } }),
		]) {
			expect(res.status).toBe(401);
		}
		expect(await row(id)).toMatchObject({ status: "pending" });
		expect((await row(id))?.neverReview).toBeUndefined();
	});
});

describe("recent sign-in", () => {
	it("is needed to confirm, upgrade and for every change, from an app and from the web", async () => {
		const agent = await machine("agent", outdated());
		const stale = await staleApp(owner);
		for (const res of [
			await call(confirm.POST, stale, { body: { id: agent.id } }),
			await call(upgrade.POST, stale, { body: { id: agent.id } }),
		]) {
			expect(res.body.code).toBe("reauth_required");
		}
		expect((await row(agent.id))?.status).toBe("pending");

		await confirmInWeb(agent.id);
		// The web's cookie session, signed in as long ago.
		await db().sessions.updateOne(
			{ sessionId: owner.locals.sessionId },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3_600_000) } }
		);
		for (const caller of [stale, owner]) {
			for (const change of [
				{ agents: false },
				{ agents: true },
				{ neverReview: true },
				{ neverReview: false },
			]) {
				const res = await call(computers.PATCH, caller, { body: { id: agent.id, ...change } });
				expect(res.body.code).toBe("reauth_required");
			}
		}
		const kept = await row(agent.id);
		expect(kept?.agentsOffAt).toBeUndefined();
		expect(kept?.neverReview).toBeUndefined();
	});

	it("is not needed to read or remove", async () => {
		const agent = await machine("agent");
		await confirmInWeb(agent.id);
		const stale = await staleApp(owner);
		expect((await call(computers.GET, stale)).status).toBe(200);
		expect((await call(computers.DELETE, stale, { query: `id=${agent.id}` })).status).toBe(204);
	});
});

describe("PATCH /computers", () => {
	it("switches agents off and on, and sets neverReview, changing only what is sent", async () => {
		const agent = await machine("agent");
		await confirmInWeb(agent.id);
		const off = await patch({ id: agent.id, agents: false });
		expect(off.body.agents).toMatchObject({ used: false, switchable: true, neverReview: false });
		expect((await row(agent.id))?.agentsOffAt).toBeInstanceOf(Date);
		// The same again is done already.
		expect((await patch({ id: agent.id, agents: false })).status).toBe(200);

		const marked = await patch({ id: agent.id, neverReview: true });
		expect(marked.body.agents).toMatchObject({ used: false, neverReview: true });

		const on = await patch({ id: agent.id, agents: true });
		expect(on.body.agents).toMatchObject({ used: true, neverReview: true });
		expect((await row(agent.id))?.agentsOffAt).toBeUndefined();
	});

	it("refuses what the computer cannot do, each with its code", async () => {
		const waiting = await machine("waiting");
		expect((await patch({ id: waiting.id, agents: false })).body.code).toBe(
			"computer_not_confirmed"
		);
		const only = await connectorsMachine("files");
		expect((await patch({ id: only.id, agents: true })).body.code).toBe("computer_not_for_agents");
		expect((await patch({ id: only.id, neverReview: true })).body.code).toBe(
			"computer_not_for_agents"
		);
		const agent = await machine("agent");
		await confirmInWeb(agent.id);
		flags.access = "not_granted";
		const res = await patch({ id: agent.id, agents: false, neverReview: true });
		expect(res.body.code).toBe("connectors_unavailable");
		expect((await row(agent.id))?.neverReview).toBeUndefined();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agent.id) },
			{ $set: { cloudEnvironmentId: new ObjectId() } }
		);
		expect((await patch({ id: agent.id, agents: false })).body.code).toBe("conflict");
	});
});

describe("DELETE /computers", () => {
	it("ends the computer's access and keeps a tombstone", async () => {
		const agent = await machine("agent");
		expect((await remove(agent.id)).status).toBe(204);
		expect((await row(agent.id))?.status).toBe("revoked");
		await settle();
		expect(isMachineOnline(agent.id)).toBe(false);
		expect(await items()).toEqual([]);
		expect((await remove(agent.id)).status).toBe(404);
		expect((await remove("nonsense")).status).toBe(404);
	});

	it("leaves a cloud environment", async () => {
		const agent = await machine("cloud");
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agent.id) },
			{ $set: { cloudEnvironmentId: new ObjectId() } }
		);
		expect((await remove(agent.id)).body.code).toBe("conflict");
		expect((await row(agent.id))?.status).toBe("pending");
	});
});

describe("POST /computers/confirm", () => {
	it("confirms a waiting computer and tells it", async () => {
		const agent = await machine("agent");
		const told = agent.m.waitForPaired();
		const res = await confirmInWeb(agent.id);
		expect(res.body).toMatchObject({ id: agent.id, pending: false });
		await told;
		expect(await row(agent.id)).toMatchObject({ status: "paired", pairedVia: "approve" });
		expect((await confirmInWeb(agent.id)).body.code).toBe("computer_not_pending");
	});

	it("leaves a computer with coding agents waiting when an app asks, however recent its sign-in", async () => {
		const agent = await machine("agent");
		const res = await call(confirm.POST, await appOf(owner), { body: { id: agent.id } });
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("confirm_in_browser");
		expect(await row(agent.id)).toMatchObject({ status: "pending" });
		expect((await confirmInWeb(agent.id)).status).toBe(200);
	});

	it("lets an app confirm a waiting computer that only offers connectors", async () => {
		const only = await connectorsMachine("connectors only");
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(only.id) },
			{ $set: { status: "pending" } }
		);
		const res = await call(confirm.POST, await appOf(owner), { body: { id: only.id } });
		expect(res.body).toMatchObject({ id: only.id, pending: false });
	});

	it("lets one of two confirms at once through", async () => {
		const agent = await machine("agent");
		await freshWeb();
		const both = await Promise.all([
			call(confirm.POST, owner, { body: { id: agent.id } }),
			call(confirm.POST, owner, { body: { id: agent.id } }),
		]);
		expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(both.find((r) => r.status === 409)?.body.code).toBe("computer_not_pending");
	});
});

describe("POST /computers/upgrade", () => {
	async function paired(options: Options = outdated()) {
		const agent = await machine("agent", options);
		const told = agent.m.waitForPaired();
		await confirmInWeb(agent.id);
		await told;
		return agent;
	}

	it("starts the upgrade and shows it running; a second one is refused", async () => {
		const agent = await paired();
		agent.m.onOp("machine.upgrade", () => ({ started: true }));
		const before = (await items())[0].galopin.upgrade;
		expect(before).toMatchObject({ available: true, possible: true, how: "button" });
		const res = await post(upgrade, agent.id);
		expect(res.body).toMatchObject({
			upgrade: { state: "running", targetVersion: APP_VERSION },
			unconfirmed: false,
		});
		expect((await items())[0].galopin.upgrade).toMatchObject({
			possible: false,
			run: { state: "running" },
		});
		expect((await post(upgrade, agent.id)).body.code).toBe("upgrade_running");
	});

	it("refuses with a code for each reason, and takes the record back", async () => {
		const waiting = await machine("waiting", outdated());
		expect((await post(upgrade, waiting.id)).body.code).toBe("computer_not_confirmed");
		const current = await paired({ agentVersion: APP_VERSION, agentUpgrade: IN_PLACE });
		expect((await post(upgrade, current.id)).body.code).toBe("computer_up_to_date");
		const manual = await paired({ agentVersion: "0.0.1" });
		expect((await post(upgrade, manual.id)).body.code).toBe("upgrade_unavailable");
		const refusing = await paired();
		for (const [op, code] of [
			["forbidden", "upgrade_unavailable"],
			["unavailable", "unavailable"],
			["backend", "upstream_error"],
		] as const) {
			refusing.m.onOp("machine.upgrade", () => {
				throw new OpError(op, "no");
			});
			expect((await post(upgrade, refusing.id)).body.code).toBe(code);
			expect((await row(refusing.id))?.upgradeRun).toBeUndefined();
		}
		refusing.m.close();
		await settle();
		expect((await post(upgrade, refusing.id)).body.code).toBe("computer_offline");
	});

	it("a removal during an upgrade ends it: the computer stays removed", async () => {
		const agent = await paired();
		agent.m.onOp("machine.upgrade", () => new Promise(() => {}));
		const running = post(upgrade, agent.id);
		await vi.waitFor(async () => expect((await row(agent.id))?.upgradeRun).toBeDefined());
		await settle();
		await removeOwnedDevice(owner.user._id, agent.id);
		expect((await running).body).toMatchObject({ unconfirmed: true });
		expect((await row(agent.id))?.status).toBe("revoked");
		expect(await items()).toEqual([]);
	});
});

describe("the computer event", () => {
	async function follow(user: User = owner) {
		const res = eventStream(
			new Request("http://localhost/api/v3/events"),
			user.locals as App.Locals,
			{ minGapMs: 10, computerHoldMs: 400 }
		);
		const reader = eventReader(res);
		expect((await reader.next()) as object).toMatchObject({ event: "snapshot" });
		return {
			...reader,
			async computer() {
				for (;;) {
					const event = await reader.next();
					if (event === "closed") throw new Error("closed");
					if (event.event === "computer") return event.data;
				}
			},
		};
	}
	/** Every computer event that arrives within `ms`. */
	async function collect(reader: ReturnType<typeof eventReader>, ms: number) {
		const seen: unknown[] = [];
		const until = Date.now() + ms;
		for (;;) {
			try {
				const event = await reader.next(Math.max(1, until - Date.now()));
				if (event === "closed") return seen;
				if (event.event === "computer") seen.push(event.data);
			} catch {
				return seen;
			}
		}
	}

	it("says when one is added, changed, goes offline and is removed, with its id only", async () => {
		const events = await follow();
		const agent = await machine("agent");
		expect(await events.computer()).toEqual({ computerId: agent.id });
		await confirmInWeb(agent.id);
		expect(await events.computer()).toEqual({ computerId: agent.id });
		await patch({ id: agent.id, neverReview: true });
		expect(await events.computer()).toEqual({ computerId: agent.id });
		agent.m.close();
		expect(await events.computer()).toEqual({ computerId: agent.id });
		await remove(agent.id);
		expect(await events.computer()).toEqual({ computerId: agent.id });
		await events.cancel();
	}, 30_000);

	it("says nothing for a heartbeat, and little for a connection that flaps", async () => {
		const agent = await machine("agent");
		const res = eventStream(
			new Request("http://localhost/api/v3/events"),
			owner.locals as App.Locals,
			{ minGapMs: 10, computerHoldMs: 1_500 }
		);
		const reader = eventReader(res);
		await reader.next();
		agent.m.pushCredential("expiring");
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agent.id) },
			{ $set: { lastSeenAt: new Date(), updatedAt: new Date() } }
		);
		expect(await collect(reader, 500)).toEqual([]);
		let current: Machine = agent.m;
		const seen = collect(reader, 3_500);
		for (let i = 0; i < 6; i++) {
			current.close();
			await settle(60);
			current = (await machine("agent", {}, owner, agent.machineId)).m;
			await settle(60);
		}
		current.close();
		// Offline at once, and the last state once the hold is over.
		expect((await seen).length).toBeLessThanOrEqual(2);
		await reader.cancel();
	}, 30_000);

	it("tells only the computer's own user", async () => {
		const res = eventStream(
			new Request("http://localhost/api/v3/events"),
			stranger.locals as App.Locals,
			{ minGapMs: 10, computerHoldMs: 10 }
		);
		const reader = eventReader(res);
		await reader.next();
		await machine("agent");
		expect(await collect(reader, 800)).toEqual([]);
		await reader.cancel();
	});
});

describe("a computer's connector", () => {
	const tool = { name: "read", description: "Reads.", handler: () => "x" };
	const notes = { name: "notes", transport: "stdio", state: "ready", tools: [tool] };
	const login = { name: "crm", transport: "http", state: "needs-login" };
	const detailOf = async (id: string, user: User = owner) =>
		call(detail.GET, await appOf(user), { query: `id=${encodeURIComponent(id)}` });

	it("answers its detail with its tools, or why they cannot be listed", async () => {
		const { id, m } = await connectorsMachine("files", [notes]);
		const key = `local:${id}:notes`;
		const res = await detailOf(key);
		expect(res.body).toMatchObject({
			id: key,
			kind: "computer",
			url: "",
			manageable: false,
			canSignIn: false,
			lastError: null,
			tools: [{ name: "read", description: "Reads." }],
			auth: { type: "none" },
		});
		m.close();
		await settle();
		expect((await detailOf(key)).body).toMatchObject({ tools: [], lastError: "files is offline" });
		expect((await detailOf(key, stranger)).status).toBe(404);
		expect((await detailOf(`local:${id}:nothing`)).status).toBe(404);
		expect((await call(detail.GET, "signedOut", { query: `id=${key}` })).status).toBe(401);
		flags.local = false;
		expect((await detailOf(key)).status).toBe(404);
	});

	it("keeps refusing what the web has no action for", async () => {
		const { id } = await connectorsMachine("files", [notes]);
		const res = await call(signOut.POST, await appOf(owner), {
			body: { id: `local:${id}:notes` },
		});
		expect(res.body.code).toBe("conflict");
	});

	async function startSignIn(user: User = owner, key?: string) {
		return call(signInRoute.POST, await appOf(user), { body: { id: key } });
	}

	it("starts a sign-in on the computer that ends on the signed-in page", async () => {
		const { id, m } = await connectorsMachine("files", [login, notes]);
		const key = `local:${id}:crm`;
		expect((await startSignIn(stranger, key)).status).toBe(404);
		expect((await startSignIn(owner, `local:${id}:notes`)).body.code).toBe("conflict");
		const res = await startSignIn(owner, key);
		expect(res.body).toEqual({
			authorizeUrl: "https://provider.invalid/authorize?state=machine-state",
		});
		expect(await db().localConnectorOauth.findOne({ state: "machine-state" })).toMatchObject({
			next: "/mcp/signed-in",
		});
		m.close();
		await settle();
		expect((await startSignIn(owner, key)).body.code).toBe("computer_offline");
	});

	const callback = (query: string, cookie?: string) =>
		testRequest(localCallback.GET, {
			path: `/api/v2/local-connectors/oauth/callback?${query}`,
			routeId: "/api/v2/local-connectors/oauth/callback",
			headers: cookie ? { cookie } : {},
		});
	const load = (location: string, user?: User) =>
		signedInLoad({
			url: new URL(location, "http://localhost"),
			locals: user?.locals ?? {},
		} as never);

	it("finishes in a browser signed in as the same user and says so", async () => {
		const { id, m } = await connectorsMachine("files", [{ ...login }]);
		const key = `local:${id}:crm`;
		await startSignIn(owner, key);
		m.onOp("mcp.loginComplete", () => ({ ok: true }));
		const other = await callback("state=machine-state&code=c", stranger.cookie);
		expect(other.headers.get("location")).toContain(
			"/mcp/signed-in?mcp=failed&mcpDetail=wrong-user"
		);

		m.onOp("mcp.list", () => ({
			servers: [{ name: "crm", transport: "http", state: "ready" }],
		}));
		const res = await callback("state=machine-state&code=c", owner.cookie);
		const location = res.headers.get("location") as string;
		expect(location).toContain("/mcp/signed-in?mcp=connected");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		expect(await load(location, owner)).toMatchObject({
			connected: true,
			name: "crm · on files",
		});
		expect(await load(location, stranger)).toMatchObject({ connected: false, name: null });
	});

	it("answers a signed-out browser as before for the web's own sign-in", async () => {
		const res = await callback("state=unknown&code=c");
		expect(res.status).toBe(401);
	});

	it("does not name the connector to a signed-out browser", async () => {
		const { id } = await connectorsMachine("files", [login]);
		await startSignIn(owner, `local:${id}:crm`);
		const res = await callback("state=machine-state&error=access_denied");
		const location = res.headers.get("location") as string;
		expect(location).toContain("/mcp/signed-in?mcp=failed&mcpDetail=declined");
		expect(location).not.toContain(id);
	});

	it("still knows an expired flow is an app's, and does not finish it", async () => {
		const { id, m } = await connectorsMachine("files", [login]);
		await startSignIn(owner, `local:${id}:crm`);
		const [index] = (await db().localConnectorOauth.indexes()).filter((i) => i.key.expiresAt);
		// The row outlasts the flow, or a late callback would be taken for the web's.
		expect(index.expireAfterSeconds).toBeGreaterThanOrEqual(3_600);
		await db().localConnectorOauth.updateMany(
			{},
			{ $set: { expiresAt: new Date(Date.now() - 1) } }
		);
		let exchanged = 0;
		m.onOp("mcp.loginComplete", () => {
			exchanged++;
			return { ok: true };
		});
		const res = await callback("state=machine-state&code=c", owner.cookie);
		expect(res.headers.get("location")).toContain("/mcp/signed-in?mcp=failed&mcpDetail=expired");
		expect(exchanged).toBe(0);
	});

	it("asks a signed-out browser to sign in and resumes the same flow", async () => {
		const { id, m } = await connectorsMachine("files", [login]);
		await startSignIn(owner, `local:${id}:crm`);
		const res = await callback("state=machine-state&code=c");
		const location = res.headers.get("location") as string;
		expect(location).toContain("mcpDetail=no-session");
		expect(location).not.toContain("machine-state");
		const resume = new URL(location, "http://localhost").searchParams.get("resume") as string;
		const page = (await load(location)) as { signIn: string };
		expect(decodeURIComponent(page.signIn)).toContain(
			`/api/v2/local-connectors/oauth/callback?resume=${resume}`
		);
		const kept = (res.headers.get("set-cookie") as string).split(";")[0];
		let exchanged = 0;
		m.onOp("mcp.loginComplete", () => {
			exchanged++;
			return { ok: true };
		});
		const done = await callback(`resume=${resume}`, `${owner.cookie}; ${kept}`);
		expect(done.headers.get("location")).toContain("mcp=connected");
		expect(exchanged).toBe(1);
	});
});

describe("what the web interface's screens draw and send", () => {
	/** The browser's fetch, answered by the list route for a signed-in web session. */
	const asTheWeb = (user: User) =>
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const { search } = new URL(input, "http://localhost");
				const res = await call(computers.GET, user, { query: search.slice(1) });
				return Response.json(res.body, { status: res.status });
			})
		);
	afterEach(() => vi.unstubAllGlobals());

	it("draws the same computers, in the same order, as the old Connectors list", async () => {
		const only = await connectorsMachine("b files", [
			{ name: "notes", transport: "stdio", state: "ready", allowedTools: ["read"] },
			{ name: "crm", transport: "http", state: "needs-login", detail: "Sign in." },
			{ name: "cerea-browser", transport: "stdio", state: "ready" },
		]);
		const agent = await machine("a agent", {
			machine: { mode: "agent", capabilities: { mcp: true } },
			mcp: { servers: [{ name: "db", transport: "stdio", state: "ready" }] as never },
		});
		expect((await confirmInWeb(agent.id)).status).toBe(200);
		const off = await machine("c off", {
			machine: { mode: "agent", capabilities: { mcp: true } },
			mcp: { servers: [] },
		});
		expect((await confirmInWeb(off.id)).status).toBe(200);
		expect((await patch({ id: off.id, agents: false })).status).toBe(200);
		// Listed by neither screen's Connectors tab: an agent computer with no servers file.
		const bare = await machine("d bare");
		expect((await confirmInWeb(bare.id)).status).toBe(200);
		// Read once while it is on, so its servers are kept.
		await items();
		only.m.close();
		await settle();
		for (const [index, id] of [off.id, only.id, agent.id].entries()) {
			await db().codeDevices.updateOne(
				{ _id: new ObjectId(id) },
				{ $set: { updatedAt: new Date(Date.UTC(2026, 0, 10 - index)) } }
			);
		}

		asTheWeb(owner);
		const drawn = await listLocalMachines();
		const before = await localMachineViews(owner.user._id, { codeAgents: true });
		expect(drawn.map((c) => c.name)).toEqual(["c off", "b files", "a agent"]);
		expect(drawn).toEqual(
			// Not drawn by the tab.
			before.map(({ pairedAt: _p, serversAt: _s, ...view }) => view)
		);
		expect(drawn[0]).toMatchObject({ canUseForAgents: true, mode: "connectors" });
		// An old galopin's `cerea-browser` is neither a browser nor a connector.
		expect(drawn[1]).toMatchObject({ online: false });
		expect(drawn[1].browser).toBeUndefined();
		expect(drawn[1].servers.map((s) => s.name)).toEqual(["notes", "crm"]);
	});

	it("says which computers offer connectors, and when each last changed", async () => {
		const bare = await machine("bare");
		const [item] = await items();
		expect(item.connectors).toMatchObject({ offered: false, browserReason: null });
		expect(item.updatedAt).toBe((await row(bare.id))?.updatedAt.toISOString());
	});

	it("words a refusal to switch agents as the old route did", async () => {
		const only = await connectorsMachine("files");
		const browser = new ObjectId();
		await db().codeDevices.insertOne({
			_id: browser,
			userId: owner.user._id,
			machineId: "browser",
			name: "browser",
			status: "paired",
			machine: { mode: "connectors", capabilities: { mcp: true, browserPipe: true } },
			backends: [],
			policy: {},
			credentialState: "ok",
			sub: "s",
			iss: "i",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect((await patch({ id: only.id, agents: true })).body.detail).toBe(
			"Coding agents were not switched off for that computer."
		);
		expect((await patch({ id: browser.toString(), agents: true })).body.detail).toBe(
			"That is a browser; it does not run coding agents."
		);
	});

	it("brings the web's sign-in back to the page it began on, and an app's to its own", async () => {
		const { id, m } = await connectorsMachine("files", [
			{ name: "crm", transport: "http", state: "needs-login" },
		]);
		const key = `local:${id}:crm`;
		const next = () =>
			db()
				.localConnectorOauth.findOneAndDelete({ state: "machine-state" })
				.then((pending) => pending?.next);
		const body = { id: key, next: "/resources?tab=mcp" };
		expect((await call(signInRoute.POST, owner, { body })).status).toBe(200);
		expect(await next()).toBe("/resources?tab=mcp");
		expect((await call(signInRoute.POST, await appOf(owner), { body })).status).toBe(200);
		expect(await next()).toBe("/mcp/signed-in");
		m.close();
		await settle();
		expect((await call(signInRoute.POST, owner, { body })).body).toMatchObject({
			code: "computer_offline",
			detail: "files is offline. Start galopin there first.",
		});
	});

	it("says a login is required where the instance has none, as the old list did", async () => {
		flags.login = false;
		const res = await call(computers.GET, { cookie: "cerea-session=nobody" });
		expect(res.body).toMatchObject({ code: "forbidden", detail: "Login required" });
	});
});

describe("POST /computers/pairing-code", () => {
	const mint = async (as: Parameters<typeof call>[1]) => call(pairing.POST, as);
	const codes = () => db().codePairingCodes.find({}).toArray();

	it("gives an app and the web a code that works for 15 minutes, never cached or stored as is", async () => {
		for (const caller of [await appOf(owner), await freshWeb()]) {
			const res = await mint(caller);
			expect(res.status).toBe(200);
			expect(res.res.headers.get("cache-control")).toBe("no-store");
			expect(res.body.code).toMatch(/^cerea_pc_[\w-]{43}$/);
			const left = Date.parse(res.body.expiresAt) - Date.now();
			expect(left).toBeGreaterThan(14 * 60_000);
			expect(left).toBeLessThanOrEqual(15 * 60_000);
			expect(JSON.stringify(await codes())).not.toContain(res.body.code);
		}
		expect((await codes()).map((r) => String(r.userId))).toEqual(
			Array(2).fill(String(owner.user._id))
		);
	});

	it("needs the right to coding agents", async () => {
		flags.agents = false;
		expect((await mint(await appOf(owner))).body.code).toBe("forbidden");
		flags.local = false;
		expect((await mint(await appOf(owner))).body.code).toBe("not_found");
		expect(await codes()).toHaveLength(0);
	});

	it("needs a sign-in from the last 7 days, from an app and from the web", async () => {
		await db().sessions.updateOne(
			{ sessionId: owner.locals.sessionId },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3_600_000) } }
		);
		for (const caller of [await staleApp(owner), owner]) {
			expect((await mint(caller)).body.code).toBe("reauth_required");
		}
		expect(await codes()).toHaveLength(0);
	});

	it("is refused to a computer's own token, and to nobody", async () => {
		await machine("agent");
		const jwt = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJtYWNoaW5lIn0", "c2lnbmF0dXJl"].join(".");
		for (const token of [jwt, "test-token"]) {
			const res = await mint({ token });
			expect(res.status).toBe(401);
			expect(res.body.code).toBe("invalid_token");
		}
		expect((await mint("signedOut")).status).toBe(401);
		expect(await codes()).toHaveLength(0);
	});
});

describe("a hello with a pairing code", () => {
	const codeFor = async (user: User = owner) =>
		(await mintPairingCode(user.user._id, user.locals.sessionId)).code;
	const left = () => db().codePairingCodes.countDocuments({});
	const connectorsHello = {
		backends: [],
		machine: { mode: "connectors", capabilities: { mcp: true } },
	};

	it("pairs a new computer with no Confirm, once", async () => {
		const pairingCode = await codeFor();
		const agent = await machine("agent", { pairingCode });
		expect(agent.m.status).toBe("paired");
		const paired = await row(agent.id);
		expect(paired).toMatchObject({ status: "paired", pairedVia: "code" });
		expect(paired?.pairedAt).toBeInstanceOf(Date);
		expect(JSON.stringify(paired)).not.toContain(pairingCode);
		expect(await left()).toBe(0);
		// The same code on another computer is no code.
		const second = await machine("second", { pairingCode });
		expect((await row(second.id))?.status).toBe("pending");
	});

	it("pairs a computer that was waiting", async () => {
		const waiting = await machine("agent");
		expect((await row(waiting.id))?.status).toBe("pending");
		const again = await machine(
			"agent",
			{ pairingCode: await codeFor() },
			owner,
			waiting.machineId
		);
		expect(again.id).toBe(waiting.id);
		expect(again.m.status).toBe("paired");
		expect(await row(waiting.id)).toMatchObject({ status: "paired", pairedVia: "code" });
	});

	it("keeps a connectors computer paired when it gains agents", async () => {
		const files = await connectorsMachine("box");
		const before = await row(files.id);
		await settle(10);
		const gained = await machine("box", { pairingCode: await codeFor() }, owner, files.machineId);
		expect(gained.m.status).toBe("paired");
		const after = await row(files.id);
		expect(after).toMatchObject({ status: "paired", pairedVia: "code" });
		expect(after?.machine?.mode).not.toBe("connectors");
		expect(after?.pairedAt?.getTime()).toBeGreaterThan(before?.pairedAt?.getTime() ?? Infinity);
	});

	it("leaves a paired computer as it was paired", async () => {
		const agent = await machine("agent");
		await confirmInWeb(agent.id);
		const before = await row(agent.id);
		await machine("agent", { pairingCode: await codeFor() }, owner, agent.machineId);
		const after = await row(agent.id);
		expect(after).toMatchObject({ status: "paired", pairedVia: "approve" });
		expect(after?.pairedAt).toEqual(before?.pairedAt);
	});

	it("counts a wrong, expired or foreign code as none", async () => {
		const past = new Date(Date.now() - 16 * 60_000);
		const expired = (await mintPairingCode(owner.user._id, owner.locals.sessionId, past)).code;
		const foreign = await codeFor(stranger);
		const wrong = `cerea_pc_${"a".repeat(43)}`;
		for (const pairingCode of [wrong, "nonsense", expired, foreign]) {
			const agent = await machine("agent", { pairingCode });
			expect(agent.m.status).toBe("pending");
			const waiting = await row(agent.id);
			expect(waiting?.status).toBe("pending");
			expect(waiting?.pairedVia).toBeUndefined();
		}
		// The other user's code is still theirs to use.
		const theirs = await machine("theirs", { pairingCode: foreign }, stranger);
		expect((await row(theirs.id))?.status).toBe("paired");
	});

	it("does not let a revoked computer back, and keeps the code", async () => {
		const agent = await machine("agent");
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(agent.id) },
			{ $set: { status: "revoked", revokedAt: new Date() } }
		);
		const pairingCode = await codeFor();
		const m = new FakeMachine(
			`ws://127.0.0.1:${port}/api/v2/code/machine`,
			{ "x-test-machine": agent.machineId },
			{ pairingCode }
		);
		open.push(m);
		void m.hello();
		await settle(300);
		expect((await row(agent.id))?.status).toBe("revoked");
		expect(await left()).toBe(1);
	});

	it("does not turn agents back on, and a connectors computer does not use it up", async () => {
		const agent = await machine("agent");
		await confirmInWeb(agent.id);
		await patch({ id: agent.id, agents: false });
		await machine("agent", { pairingCode: await codeFor() }, owner, agent.machineId);
		expect((await row(agent.id))?.agentsOffAt).toBeInstanceOf(Date);

		const files = await machine("files", { ...connectorsHello, pairingCode: await codeFor() });
		expect(await row(files.id)).toMatchObject({
			status: "paired",
			pairedVia: "hello",
			machine: { mode: "connectors" },
		});
		expect(await left()).toBe(2);
	});

	/** A hello that is not expected to be welcomed. */
	const tryHello = async (machineId: string, pairingCode: string) => {
		const m = new FakeMachine(
			`ws://127.0.0.1:${port}/api/v2/code/machine`,
			{ "x-test-machine": machineId },
			{ pairingCode }
		);
		open.push(m);
		void m.hello();
		await settle(300);
	};
	const mintedBy = async (as: Parameters<typeof call>[1]): Promise<string> =>
		(await call(pairing.POST, as)).body.code;

	it("stays pending once the computer it came with is removed, under a new machine id", async () => {
		const first = await codeFor();
		const second = await codeFor();
		const paired = await machine("agent", { pairingCode: first });
		expect((await row(paired.id))?.status).toBe("paired");
		await remove(paired.id);
		expect(await left()).toBe(0);
		const again = await machine("agent", { pairingCode: second });
		expect((await row(again.id))?.status).toBe("pending");
	});

	it("is dropped when a waiting computer is rejected, another user's kept", async () => {
		const waiting = await machine("agent");
		const pairingCode = await codeFor();
		await codeFor(stranger);
		await remove(waiting.id);
		expect((await db().codePairingCodes.find({}).toArray()).map((r) => String(r.userId))).toEqual([
			String(stranger.user._id),
		]);
		const again = await machine("agent", { pairingCode });
		expect((await row(again.id))?.status).toBe("pending");
	});

	it("is worth nothing once the app sign-in that asked for it has ended", async () => {
		const pairingCode = await mintedBy(await appOf(owner));
		await db().appSignIns.updateMany({}, { $set: { revokedAt: new Date() } });
		const agent = await machine("agent", { pairingCode });
		expect((await row(agent.id))?.status).toBe("pending");
		expect(await left()).toBe(0);
	});

	it("is worth nothing after the web sign-out of the session that asked for it", async () => {
		const pairingCode = await mintedBy(await freshWeb());
		await expect(
			signOutOfWeb({
				locals: owner.locals,
				cookies: { delete: () => {} },
				url: new URL("http://localhost/logout"),
			} as never)
		).rejects.toMatchObject({ status: expect.any(Number) });
		const agent = await machine("agent", { pairingCode });
		expect((await row(agent.id))?.status).toBe("pending");
	});

	it("goes with a web sign-in the server refuses while its row stays", async () => {
		await codeFor();
		// An expired token with nothing to renew it: the sign-in is over, the row is not removed.
		await db().sessions.updateOne(
			{ sessionId: owner.locals.sessionId },
			{ $set: { oauth: { token: { value: "old", expiresAt: new Date(Date.now() - 1000) } } } }
		);
		const signedOut = await authenticateRequest(
			{ get: () => owner.secretSessionId } as never,
			new URL("http://localhost")
		);
		expect(signedOut.user).toBeUndefined();
		expect(await left()).toBe(0);
	});

	it("leaves a trace of which computer and which kind of sign-in, never the code", async () => {
		const info = vi.spyOn(logger, "info");
		const traced = () =>
			info.mock.calls.filter(([, text]) => text === "machine link: paired with a pairing code");
		const fromWeb = await codeFor();
		const web = await machine("agent", { pairingCode: fromWeb });
		const fromApp = await mintedBy(await appOf(owner));
		const app = await machine("agent", { pairingCode: fromApp });
		const signInId = (await db().appSignIns.findOne({}))?._id.toHexString();
		expect(traced().map(([fields]) => fields)).toEqual([
			{ deviceId: web.id, from: "web" },
			{ deviceId: app.id, from: "app", appSignInId: signInId },
		]);
		const said = JSON.stringify(info.mock.calls);
		for (const secret of [fromWeb, fromApp, owner.locals.sessionId]) {
			expect(said).not.toContain(secret);
		}
		info.mockRestore();
	});

	it("pairs exactly one of several computers presenting it at once", async () => {
		const pairingCode = await codeFor();
		const found = await Promise.all(
			["a", "b", "c", "d", "e"].map((name) => machine(name, { pairingCode }))
		);
		const statuses = await Promise.all(found.map(async (f) => (await row(f.id))?.status));
		expect(statuses.filter((s) => s === "paired")).toHaveLength(1);
		expect(statuses.filter((s) => s === "pending")).toHaveLength(4);
	});

	it("leaves one row when a computer says hello with and without it at once", async () => {
		const id = randomUUID();
		const pairingCode = await codeFor();
		principals.set(id, {
			userId: owner.user._id,
			sub: owner.user.hfUserId,
			iss: "http://fake-issuer.invalid",
			exp: Math.floor(Date.now() / 1000) + 3600,
			machineId: id,
			machineName: "twice",
		});
		for (const options of [{ pairingCode }, {}]) {
			const m = new FakeMachine(
				`ws://127.0.0.1:${port}/api/v2/code/machine`,
				{ "x-test-machine": id },
				options
			);
			open.push(m);
			void m.hello();
		}
		await settle(500);
		const rows = await db().codeDevices.find({ machineId: id }).toArray();
		expect(rows.map((r) => r.status)).toEqual(["paired"]);
		expect(await left()).toBe(0);
	});

	it.each(["ObjectId", "person key"])(
		"stays refused in the re-key window with a revoked row under the %s",
		async (key) => {
			await db().users.updateOne({ _id: owner.user._id }, { $set: { gatewayUserId: "gw-o" } });
			forcePersonKeyStateForTests("running");
			try {
				const id = randomUUID();
				// Beside it a waiting row under the other key, which a code would otherwise pair.
				const [revoked, other] =
					key === "ObjectId" ? [owner.user._id, "gw-o"] : ["gw-o", owner.user._id];
				for (const [userId, status] of [
					[revoked, "revoked"],
					[other, "pending"],
				]) {
					await db().codeDevices.insertOne({
						_id: new ObjectId(),
						userId,
						machineId: id,
						name: "gone",
						status,
						createdAt: new Date(),
						updatedAt: new Date(),
					} as never);
				}
				principals.set(id, {
					userId: owner.user._id,
					sub: owner.user.hfUserId,
					iss: "http://fake-issuer.invalid",
					exp: Math.floor(Date.now() / 1000) + 3600,
					machineId: id,
					machineName: "gone",
				});
				await tryHello(id, await codeFor());
				const rows = await db().codeDevices.find({ machineId: id }).toArray();
				expect(rows.map((r) => r.status).sort()).toEqual(["pending", "revoked"]);
				expect(await left()).toBe(1);
			} finally {
				await disableRekey();
			}
		}
	);

	it("is the only way: the desktop app's record pairs no computer with agents", async () => {
		const id = randomUUID();
		await mintAppPairing(owner.user._id, id);
		const agent = await machine("agent", {}, owner, id);
		expect((await row(agent.id))?.status).toBe("pending");
	});
});
