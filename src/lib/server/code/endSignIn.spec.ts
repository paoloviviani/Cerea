/**
 * Removing a computer ends its sign-in at the identity provider (`endSignIn.ts`): what is kept on
 * the row, what is sent, the retries, and the refusal of a removed computer's last token. Driven
 * with fake machines over real WebSockets and real Mongo. The identity provider is a `fetch` stub
 * on the issuer `vitest-setup-server.ts` configures.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sealing = vi.hoisted(() => ({ on: true }));
vi.mock("#lib/server/mcp/secretBox.ts", async (original) => {
	const real = await original<typeof import("#lib/server/mcp/secretBox.ts")>();
	return { ...real, sealingAvailable: () => sealing.on && real.sealingAvailable() };
});

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
type TestUser = Awaited<ReturnType<typeof createTestUser>>;
const { acceptMachineConnection, isMachineOnline } = await import("#lib/server/code/machines.ts");
const {
	authenticateMachineToken,
	resetMachineDiscoveryCacheForTests,
	revalidateMachineAuth,
	MachineAuthError,
} = await import("#lib/server/code/machineAuth.ts");
const { retrySignInEnds } = await import("#lib/server/code/endSignIn.ts");
const { removeOwnedDevice } = await import("#lib/server/code/removeDevice.ts");
const { listDevices } = await import("#lib/server/codeDevices.ts");
const { localMachineViews } = await import("#lib/server/localConnectors.ts");
const { open: unseal, seal } = await import("#lib/server/mcp/secretBox.ts");
const { FakeMachine } = await import("../../../../tests/fake-machine");

const ISSUER = "http://127.0.0.1:18999";
const REVOKE = `${ISSUER}/revoke`;

/** The identity provider: its answer to a revocation, and what it was sent. */
const idp = { status: 200 as number | "down", endpoint: true, sent: [] as URLSearchParams[] };
let signingKey: CryptoKey;
let publicKeys: object;
const nextFetch = globalThis.fetch;

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let user: TestUser;
let token: string;
let principal: Parameters<typeof acceptMachineConnection>[2];
const links: Array<InstanceType<typeof FakeMachine>> = [];

beforeAll(async () => {
	await ready;
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	signingKey = privateKey;
	publicKeys = { keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "k" }] };
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.startsWith(ISSUER)) return nextFetch(input, init);
		if (url === `${ISSUER}/jwks`) return Response.json(publicKeys);
		if (url === REVOKE) {
			idp.sent.push(new URLSearchParams(String(init?.body)));
			if (idp.status === "down") throw new TypeError("fetch failed");
			return new Response(null, { status: idp.status });
		}
		return Response.json({
			issuer: ISSUER,
			jwks_uri: `${ISSUER}/jwks`,
			...(idp.endpoint ? { revocation_endpoint: REVOKE } : {}),
		});
	});
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			acceptMachineConnection(ws, req, principal, token);
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	vi.unstubAllGlobals();
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

const sign = (sub: string) =>
	new SignJWT({ azp: "opencode-enrollment" })
		.setProtectedHeader({ alg: "RS256", kid: "k" })
		.setIssuer(ISSUER)
		.setAudience("pystino-api")
		.setSubject(sub)
		.setJti(randomUUID())
		.setExpirationTime("1h")
		.sign(signingKey);

beforeEach(async () => {
	Object.assign(idp, { status: 200, endpoint: true, sent: [] });
	sealing.on = true;
	resetMachineDiscoveryCacheForTests();
	user = await createTestUser();
});

afterEach(async () => {
	for (const m of links.splice(0)) m.close();
	await cleanupTestData();
});

/** A computer of `user` with a live link and a token of its own. */
async function connect(extra: Partial<typeof principal> = {}) {
	token = await sign(user.user.hfUserId);
	principal = {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: ISSUER,
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "fake machine",
		...extra,
	};
	const machine = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
	links.push(machine);
	const { deviceId } = await machine.hello();
	return { deviceId, machine, token };
}

const rowOf = (deviceId: string) => db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
const stored = async (deviceId: string) => {
	const signIn = (await rowOf(deviceId))?.signIn;
	return signIn && unseal(signIn.sealed);
};
const goOffline = async (deviceId: string, machine: InstanceType<typeof FakeMachine>) => {
	machine.close();
	await vi.waitFor(() => expect(isMachineOnline(deviceId)).toBe(false));
};
const remove = async (deviceId: string) =>
	expect(await removeOwnedDevice(user.user._id, deviceId)).toEqual({ ok: true });
const cleared = (deviceId: string) =>
	vi.waitFor(async () => expect((await rowOf(deviceId))?.signIn).toBeUndefined());
const formOf = (sent: string) => ({
	token: sent,
	token_type_hint: "access_token",
	client_id: "opencode-enrollment",
});

describe("the token kept for a computer", () => {
	it("is stored sealed at hello and at each renewal, and no listing carries it", async () => {
		const { deviceId, machine, token: first } = await connect();
		expect(await stored(deviceId)).toBe(first);
		expect((await rowOf(deviceId))?.signIn?.sealed).not.toContain(first);

		const renewed = await sign(user.user.hfUserId);
		machine.ws.send(JSON.stringify({ type: "auth", token: renewed }));
		await vi.waitFor(async () => expect(await stored(deviceId)).toBe(renewed));

		const sealed = (await rowOf(deviceId))?.signIn?.sealed as string;
		const devices = await listDevices({ user: user.user } as never);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { "machine.mode": "connectors" } }
		);
		const connectors = await localMachineViews(user.user._id);
		expect([devices.length, connectors.length]).toEqual([1, 1]);
		const listed = JSON.stringify([devices, connectors]);
		for (const secret of [first, renewed, sealed, "signIn", "refusedTokenHashes"]) {
			expect(listed).not.toContain(secret);
		}
	});

	it("is not stored for a cloud environment's computer, and nothing is sent on its removal", async () => {
		const { deviceId, machine } = await connect({ cloudEnvironmentId: new ObjectId() });
		machine.ws.send(JSON.stringify({ type: "auth", token: await sign(user.user.hfUserId) }));
		await new Promise((r) => setTimeout(r, 100));
		expect((await rowOf(deviceId))?.signIn).toBeUndefined();
		await remove(deviceId);
		await new Promise((r) => setTimeout(r, 100));
		expect(idp.sent).toEqual([]);
		expect((await rowOf(deviceId))?.refusedTokenHashes).toBeUndefined();
	});
});

describe("removing a computer", () => {
	it("revokes the live token of a connected computer and clears the stored one", async () => {
		const { deviceId, token: presented } = await connect();
		await remove(deviceId);
		await cleared(deviceId);
		expect(idp.sent.map((f) => Object.fromEntries(f))).toEqual([formOf(presented)]);
	});

	it("revokes the stored token of an offline computer", async () => {
		const { deviceId, machine, token: presented } = await connect();
		await goOffline(deviceId, machine);
		await remove(deviceId);
		await cleared(deviceId);
		expect(idp.sent.map((f) => Object.fromEntries(f))).toEqual([formOf(presented)]);
	});

	it.each(["down", 408, 429, 503] as const)(
		"keeps the token when the provider answers %s, retries, and drops it after 30 days",
		async (status) => {
			const { deviceId } = await connect();
			idp.status = status;
			await remove(deviceId);
			await vi.waitFor(() => expect(idp.sent).toHaveLength(1));
			await vi.waitFor(async () => expect((await rowOf(deviceId))?.signIn?.tries).toBe(1));
			await retrySignInEnds();
			expect(idp.sent).toHaveLength(1);
			await retrySignInEnds(new Date(Date.now() + 61_000));
			expect(idp.sent).toHaveLength(2);
			expect((await rowOf(deviceId))?.signIn?.tries).toBe(2);

			await retrySignInEnds(new Date(Date.now() + 31 * 24 * 60 * 60_000));
			expect(idp.sent).toHaveLength(2);
			expect((await rowOf(deviceId))?.signIn).toBeUndefined();
		}
	);

	it("clears the token once a retry is answered", async () => {
		const { deviceId } = await connect();
		idp.status = "down";
		await remove(deviceId);
		await vi.waitFor(() => expect(idp.sent).toHaveLength(1));
		idp.status = 200;
		await retrySignInEnds(new Date(Date.now() + 61_000));
		expect((await rowOf(deviceId))?.signIn).toBeUndefined();
	});

	it("waits one minute, doubling, at most an hour between retries", async () => {
		const { deviceId } = await connect();
		idp.status = "down";
		await remove(deviceId);
		await vi.waitFor(async () => expect((await rowOf(deviceId))?.signIn?.tries).toBe(1));
		let now = new Date((await rowOf(deviceId))?.signIn?.nextTry as Date);
		for (const minutes of [2, 4, 8, 16, 32, 60, 60]) {
			const before = idp.sent.length;
			await retrySignInEnds(new Date(now.getTime() - 1));
			expect(idp.sent).toHaveLength(before);
			await retrySignInEnds(now);
			expect(idp.sent).toHaveLength(before + 1);
			const next = (await rowOf(deviceId))?.signIn?.nextTry as Date;
			expect(next.getTime() - now.getTime()).toBe(minutes * 60_000);
			now = next;
		}
	});

	it.each([400, 401, 403])("does not retry after the provider answers %s", async (status) => {
		const { deviceId } = await connect();
		idp.status = status;
		await remove(deviceId);
		await cleared(deviceId);
		await retrySignInEnds(new Date(Date.now() + 2 * 60 * 60_000));
		expect(idp.sent).toHaveLength(1);
	});

	it.each([
		["a different", "older-token"],
		["no", undefined],
	])(
		"keeps the live token for retries when %s token was stored, and asks for both",
		async (_name, older) => {
			const { deviceId, token: presented } = await connect();
			await db().codeDevices.updateOne(
				{ _id: new ObjectId(deviceId) },
				older ? { $set: { "signIn.sealed": seal(older) } } : { $unset: { signIn: "" } }
			);
			idp.status = "down";
			await remove(deviceId);
			await vi.waitFor(async () => expect((await rowOf(deviceId))?.signIn?.tries).toBe(1));
			expect(idp.sent.map((f) => f.get("token")).sort()).toEqual(
				(older ? [older, presented] : [presented]).sort()
			);
			expect(await stored(deviceId)).toBe(presented);
			expect((await rowOf(deviceId))?.signIn?.endBy).toBeDefined();
			idp.status = 200;
			await retrySignInEnds(new Date(Date.now() + 61_000));
			expect(idp.sent.at(-1)?.get("token")).toBe(presented);
			expect((await rowOf(deviceId))?.signIn).toBeUndefined();
		}
	);

	it("lets the removed computer reach its hello and be closed with 4403, and no other id", async () => {
		const { deviceId, machine, token: presented } = await connect();
		const own = principal;
		await goOffline(deviceId, machine);
		await remove(deviceId);

		expect(await authenticateMachineToken(presented, randomUUID(), "another id")).toMatchObject({
			ok: false,
			status: 401,
		});
		const auth = await authenticateMachineToken(presented, own.machineId, own.machineName);
		if (!auth.ok) throw new Error(auth.message);
		await expect(
			revalidateMachineAuth(presented, own.sub, own.machineId, { userId: own.userId })
		).resolves.toMatchObject({ sub: own.sub });

		principal = auth.principal;
		token = presented;
		const again = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
		links.push(again);
		const closed = new Promise<number>((resolve) => again.ws.on("close", resolve));
		void again.hello().catch(() => {});
		expect(await closed).toBe(4403);
	});

	it("does not store a renewal that ends after its connection was replaced", async () => {
		const { deviceId, machine, token: first } = await connect();
		const real = globalThis.fetch;
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let asked = false;
		resetMachineDiscoveryCacheForTests();
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).endsWith("/openid-configuration")) {
				asked = true;
				await held;
			}
			return real(input, init);
		});
		try {
			const late = await sign(user.user.hfUserId);
			machine.ws.send(JSON.stringify({ type: "auth", token: late }));
			await vi.waitFor(() => expect(asked).toBe(true));
			await goOffline(deviceId, machine);
			release();
			await new Promise((r) => setTimeout(r, 200));
			expect(await stored(deviceId)).toBe(first);
		} finally {
			release();
			vi.stubGlobal("fetch", real);
		}
	});

	it("leaves the token of a computer that was not removed out of the retries", async () => {
		const { deviceId } = await connect();
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { status: "revoked", revokedReason: "account_disabled" } }
		);
		await retrySignInEnds();
		expect(idp.sent).toEqual([]);
		expect((await rowOf(deviceId))?.signIn).toBeDefined();
	});

	it("sends nothing to a provider other than the one the computer enrolled with", async () => {
		const { deviceId, machine } = await connect();
		await goOffline(deviceId, machine);
		await db().codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { enrolledIssuer: "https://previous.example" } }
		);
		await remove(deviceId);
		await cleared(deviceId);
		expect(idp.sent).toEqual([]);
	});

	it("clears the token when the provider names no revocation endpoint", async () => {
		const { deviceId } = await connect();
		idp.endpoint = false;
		resetMachineDiscoveryCacheForTests();
		await remove(deviceId);
		await cleared(deviceId);
		expect(idp.sent).toEqual([]);
	});

	it("without a sealing key stores nothing, and still revokes a connected computer's token", async () => {
		sealing.on = false;
		const { deviceId, token: presented } = await connect();
		expect((await rowOf(deviceId))?.signIn).toBeUndefined();
		await remove(deviceId);
		await vi.waitFor(() => expect(idp.sent).toHaveLength(1));
		expect(idp.sent[0].get("token")).toBe(presented);
	});

	it("refuses that computer's token under a new machine id, and no other computer's", async () => {
		const removed = await connect();
		const other = await connect();
		await remove(removed.deviceId);

		const auth = (presented: string) =>
			authenticateMachineToken(presented, randomUUID(), "another id");
		expect(await auth(removed.token)).toMatchObject({ ok: false, status: 401 });
		expect((await auth(other.token)).ok).toBe(true);
		const renewal = { userId: user.user._id };
		await expect(
			revalidateMachineAuth(removed.token, user.user.hfUserId, "x", renewal)
		).rejects.toBeInstanceOf(MachineAuthError);
		await expect(
			revalidateMachineAuth(other.token, user.user.hfUserId, "x", renewal)
		).resolves.toMatchObject({ sub: user.user.hfUserId });
		expect(isMachineOnline(other.deviceId)).toBe(true);
	});
});
