/**
 * The event feed is shared by all of a user's streams and outlives the request that made it, so it
 * never asks the gateway anything: run here with the real gateway check and a fake gateway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	const set: Record<string, unknown> = {
		OPENAI_BASE_URL: "http://gateway.invalid/v1",
		USE_USER_TOKEN: true,
		CODE_AGENTS_ENABLED: true,
		LOCAL_CONNECTORS_ENABLED: false,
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
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { forgetGatewaySession, gatewaySessionCheck } = await import("#lib/server/gatewaySession.ts");
const { codeAgentsAllowedForOwner } = await import("#lib/server/codeEnabled.ts");
const { getBus } = await import("#lib/server/bus/index.ts");
const { computersChannel } = await import("#lib/server/bus/channels.ts");
const { eventStream } = await import("../events.ts");
const { call, eventReader } = await import("./apiHarness.ts");
const events = await import("../../../../../routes/api/v3/events/+server.ts");
const me = await import("../../../../../routes/api/v3/me/+server.ts");

type User = Awaited<ReturnType<typeof createTestUser>>;

/** The tokens the fake gateway accepts, and every one it was asked about. */
const accepted = new Set<string>();
const asked: string[] = [];
let user: User;
const readers: ReturnType<typeof eventReader>[] = [];

beforeEach(async () => {
	accepted.clear();
	asked.length = 0;
	vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
		if (!String(url).endsWith("/v1/me")) return Response.json({ data: [] });
		const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
		asked.push(token);
		return accepted.has(token)
			? Response.json({
					id: "gw-user",
					is_admin: false,
					groups: [],
					capabilities: { code_agents: true, local_connectors: false },
				})
			: new Response("no", { status: 401 });
	});
	user = await createTestUser();
});
afterEach(async () => {
	for (const reader of readers.splice(0)) await reader.cancel();
	vi.unstubAllGlobals();
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

async function follow(res: Response) {
	const reader = eventReader(res);
	readers.push(reader);
	expect((await reader.next()) as object).toMatchObject({ event: "snapshot" });
	return reader;
}

async function computer() {
	const _id = new ObjectId();
	const now = new Date();
	await collections.codeDevices.insertOne({
		_id,
		userId: user.user._id,
		machineId: _id.toString(),
		name: "desk",
		status: "paired",
		sub: "s",
		iss: "i",
		backends: [],
		createdAt: now,
		updatedAt: now,
	} as never);
	return _id;
}

async function rename(_id: ObjectId, name: string) {
	await collections.codeDevices.updateOne({ _id }, { $set: { name } });
	getBus().publish(computersChannel({ userId: user.user._id }));
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the event feed and the gateway", () => {
	it("keeps a web session signed in when its token changes while a stream is open", async () => {
		const token = (value: string) => ({
			"oauth.token": { value },
			"oauth.expiresAt": new Date(Date.now() + 3_600_000),
		});
		accepted.add("old");
		await collections.sessions.updateOne({ sessionId: user.session.sessionId }, {
			$set: token("old"),
		} as never);
		const id = await computer();
		const stream = await call(events.GET, { cookie: user.cookie });
		const reader = await follow(stream.res);

		accepted.clear();
		accepted.add("new");
		await collections.sessions.updateOne({ sessionId: user.session.sessionId }, {
			$set: token("new"),
		} as never);
		// A minute on: the gateway's last answer is no longer kept.
		forgetGatewaySession(user.session.sessionId);
		asked.length = 0;
		await settle(1_100);
		await rename(id, "study");
		expect(await reader.next()).toEqual({ event: "computer", data: { computerId: String(id) } });
		expect(asked).toEqual([]);

		expect((await call(me.GET, { cookie: user.cookie })).status).toBe(200);
		expect(await collections.sessions.countDocuments({ sessionId: user.session.sessionId })).toBe(
			1
		);
		expect(codeAgentsAllowedForOwner(user.user._id)).toBe(true);
	}, 30_000);

	it("goes on telling other apps when the one that opened it is removed", async () => {
		await saveGrant(user.user._id, {
			access_token: "grant",
			refresh_token: "refresh",
			expires_at: Math.floor(Date.now() / 1000) + 3600,
			claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
		});
		accepted.add("grant");
		const first = await signIn(user.user._id);
		const second = await signIn(user.user._id);
		const id = await computer();
		const opener = await follow((await call(events.GET, { token: first.accessToken })).res);
		const other = await follow((await call(events.GET, { token: second.accessToken })).res);

		const signInRow = await collections.appSignIns.findOne({ _id: new ObjectId(first.signInId) });
		await endAppSignIn(new ObjectId(first.signInId), "user", {
			familyHash: signInRow?.familyHash as string,
		});
		expect(await opener.next()).toBe("closed");
		forgetGatewaySession(`app:${first.signInId}`);
		asked.length = 0;
		for (const name of ["study", "attic"]) {
			await settle(1_100);
			await rename(id, name);
			if (name === "attic") await settle(5_000);
			expect(await other.next()).toEqual({ event: "computer", data: { computerId: String(id) } });
		}
		expect(asked).toEqual([]);
		expect(await gatewaySessionCheck(`app:${second.signInId}`, "grant")).toMatchObject({
			kind: "valid",
		});
		expect(codeAgentsAllowedForOwner(user.user._id)).toBe(true);
	}, 40_000);

	it("reads nothing but the computers when only a computer rings", async () => {
		const id = await computer();
		const reader = await follow(
			eventStream(new Request("http://localhost/api/v3/events"), user.locals as App.Locals, {
				minGapMs: 10,
				computerHoldMs: 10,
			})
		);
		const turns = vi.spyOn(collections.turnStates, "find");
		await rename(id, "study");
		expect(await reader.next()).toMatchObject({ event: "computer" });
		expect(turns).not.toHaveBeenCalled();
		turns.mockRestore();
	}, 30_000);
});
