/**
 * The settings of agents in `/api/v3`: who gets through, that a change does what the code panel's
 * does, and that the review log shows only the user's own computers.
 */
import { INSTRUCTIONS_MAX } from "#lib/types/AgentReview.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ access: true }));
/** The gateway's decision models; `whileAsked` runs while a change waits for them. */
const gateway = vi.hoisted(() => ({
	models: [] as string[],
	whileAsked: undefined as undefined | (() => Promise<void>),
}));
vi.mock("#lib/server/agentReviewModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/agentReviewModels.ts")>()),
	probeDecisionModels: async () => {
		const wait = gateway.whileAsked;
		gateway.whileAsked = undefined;
		await wait?.();
		return { configured: true, reachable: true, models: gateway.models };
	},
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	localConnectorsEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.access,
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
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { twoUsers } = await import("./apiHarness.ts");
const { api, appToken, fakeComputers } = await import("./fakeComputers.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { appendReviewLog, getUserReviewSettings, registerReviewTester, reviewTester } =
	await import("#lib/server/agentReview.ts");
const old = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");
const oldSettings =
	await import("../../../../../routes/api/v2/code/auto-approval/settings/+server.ts");

const connectors = await import("../../../../../routes/api/v3/agents/connectors/+server.ts");
const session = await import("../../../../../routes/api/v3/agents/session-connectors/+server.ts");
const auto = await import("../../../../../routes/api/v3/agents/auto-approval/+server.ts");
const status = await import("../../../../../routes/api/v3/agents/auto-approval/status/+server.ts");
const trial = await import("../../../../../routes/api/v3/agents/auto-approval/test/+server.ts");
const log = await import("../../../../../routes/api/v3/agents/review-log/+server.ts");
const profiles = await import("../../../../../routes/api/v3/agents/profiles/+server.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];

let computers: Awaited<ReturnType<typeof fakeComputers>>;
let owner: User;
let stranger: User;
let token: { token: string };

beforeAll(async () => {
	await ready;
	computers = await fakeComputers();
}, 30_000);
afterAll(() => computers.stop());

beforeEach(async () => {
	flags.access = true;
	gateway.models = ["judge", "other"];
	gateway.whileAsked = undefined;
	({ owner, stranger } = await twoUsers());
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
	token = await appToken(owner);
});

afterEach(async () => {
	await computers.closeMachines();
	await db().codeAudit.deleteMany({});
	await db().agentReviewLog.deleteMany({});
	await db().agentReviewUserSettings.deleteMany({});
	await db().codeSessionConnectors.deleteMany({});
	await cleanupTestData();
});

const code = (res: Awaited<ReturnType<typeof api>>) => [res.status, res.body?.code];

const trialBody = { decisionModelId: "m", threshold: 0.8, instructions: "be careful" };

/** Every call, with an input it accepts, and whether it names a computer. */
const OPERATIONS = [
	["connectors", connectors.GET, {}, false],
	["set connectors", connectors.PATCH, { appsToo: false }, false],
	["session connectors", session.GET, {}, true],
	["set session connectors", session.PUT, { agentId: "a", keys: [] }, true],
	["auto-approval", auto.GET, {}, false],
	["set auto-approval", auto.PATCH, { threshold: 0.9 }, false],
	["auto status", status.GET, {}, false],
	["auto test", trial.POST, trialBody, false],
	["review log", log.GET, {}, false],
	["profiles", profiles.GET, {}, true],
	["set profiles", profiles.PUT, { defaultProfile: null, profiles: [] }, true],
] as const;

/** The code panel's own cookie session. */
const web = () => ({ cookie: owner.cookie, origin: TEST_ORIGIN });

describe("who gets through", () => {
	it.each(OPERATIONS)("%s", async (_name, handler, extra, named) => {
		const c = await computers.machine(owner);
		const input = { ...(named ? { computerId: c.deviceId } : {}), ...extra };
		const call = async (as: Parameters<typeof api>[2], values: object = input) =>
			code(await api(handler, values as Record<string, unknown>, as));

		expect(await call("signedOut")).toEqual([401, "unauthenticated"]);
		const stale = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		});
		expect(await call({ token: stale.accessToken })).toEqual([401, "reauth_required"]);
		flags.access = false;
		expect(await call(token)).toEqual([404, "not_found"]);
		flags.access = true;
		if (!named) return;
		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		expect(await call(await appToken(stranger))).toEqual([404, "not_found"]);
		const files = await computers.machine(owner, {
			machine: { mode: "connectors", capabilities: { mcp: true } },
		});
		expect(await call(token, { ...input, computerId: files.deviceId })).toEqual([404, "not_found"]);
	});
});

describe("connectors", () => {
	it("keeps each user's list to them, and a session narrows it only", async () => {
		const c = await computers.machine(owner, { machine: { capabilities: { mcp: true } } });
		const set = await api(connectors.PATCH, { appsToo: false }, token);
		expect(set.body).toEqual({ selected: [], appsToo: false });
		const theirs = await api(connectors.GET, {}, await appToken(stranger));
		expect(theirs.body).toMatchObject({ selected: [], appsToo: true });
		const mine = await api(connectors.GET, {}, token);
		expect(mine.body).toMatchObject({ appsToo: false });
		expect(mine.body.computers.map((x: { computerId: string }) => x.computerId)).toContain(
			c.deviceId
		);

		const unknown = await api(connectors.PATCH, { keys: ["connector:nope"] }, token);
		expect(code(unknown)).toEqual([400, "invalid_request"]);
		expect(code(await api(connectors.PATCH, {}, token))).toEqual([400, "invalid_request"]);

		const input = { computerId: c.deviceId, agentId: c.sessionId };
		expect((await api(session.GET, input, token)).body).toEqual({ options: [], selected: [] });
		expect((await api(session.PUT, { ...input, keys: [] }, token)).body).toEqual({ selected: [] });
		const widen = await api(session.PUT, { ...input, keys: ["connector:nope"] }, token);
		expect(code(widen)).toEqual([400, "invalid_request"]);
	});
});

describe("auto-approval", () => {
	const stored = async () => {
		const settings = await getUserReviewSettings(owner.user._id);
		return { ...settings, updatedAt: undefined };
	};
	const webSave = (body: object) =>
		testRequest(oldSettings.PUT, {
			method: "PUT",
			path: "/api/v2/code/auto-approval/settings",
			headers: { ...web(), "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const base = { enabled: false, decisionModelId: null, threshold: 0.9, instructions: "Mine." };

	it.each([{ enabled: false }, { perClass: { edit: "you" } }])(
		"saves %j when the stored model has left the catalogue",
		async (change) => {
			await webSave({ ...base, enabled: true, decisionModelId: "judge" });
			gateway.models = ["other"];
			const res = await api(auto.PATCH, change, token);
			expect(res.status).toBe(200);
			expect(res.body.settings).toMatchObject({ decisionModelId: "judge", ...change });
			// A new model is still checked, and the web still checks the one it sends.
			expect(code(await api(auto.PATCH, { decisionModelId: "gone" }, token))).toEqual([
				400,
				"invalid_request",
			]);
			expect((await webSave({ ...base, decisionModelId: "judge" })).status).toBe(400);
		}
	);

	it("checks the model the reviewer will use when it is turned on", async () => {
		await webSave({ ...base, decisionModelId: "judge" });
		gateway.models = ["other"];
		for (const change of [{ enabled: true }, { enabled: true, decisionModelId: "judge" }]) {
			expect([change, ...code(await api(auto.PATCH, change, token))]).toEqual([
				change,
				400,
				"invalid_request",
			]);
		}
		expect(await stored()).toMatchObject({ enabled: false });
		const picked = await api(auto.PATCH, { enabled: true, decisionModelId: "other" }, token);
		expect(picked.status).toBe(200);
		// Already on: saying so again asks nothing, and nor does turning it off.
		gateway.models = [];
		for (const change of [{ enabled: true }, { enabled: false }]) {
			expect((await api(auto.PATCH, change, token)).status).toBe(200);
		}
	});

	it.each(["web", "app"])(
		"ends a computer on the newest rows, and stores them while it is slow (%s)",
		async (through) => {
			const c = await computers.machine(owner);
			Object.assign(c.m.model.sessions[0], { autoClasses: { edit: "ask" } });
			let release = () => {};
			const slow = new Promise<void>((resolve) => (release = resolve));
			let asked = 0;
			c.m.onOp("session.list", async () => {
				const sessions = structuredClone(c.m.model.sessions);
				if (asked++ === 0) await slow;
				return { sessions };
			});
			const sent: string[] = [];
			c.m.onOp("session.setPermissionMode", (args: unknown) => {
				sent.push((args as { autoClasses: { edit: string } }).autoClasses.edit);
				return {};
			});
			const save = async (edit: "run" | "you") =>
				through === "web"
					? (await webSave({ ...base, perClass: { edit } })).status
					: (await api(auto.PATCH, { perClass: { edit } }, token)).status;

			const older = save("run");
			await vi.waitFor(() => expect(asked).toBe(1));
			const newer = save("you");
			await vi.waitFor(async () => expect((await stored()).perClass.edit).toBe("you"));
			// Time for a resend that did not wait its turn to arrive first.
			await new Promise((r) => setTimeout(r, 300));
			expect([asked, sent]).toEqual([1, []]);
			release();
			expect(await Promise.all([older, newer])).toEqual([200, 200]);
			// The map is read again for each session, so a save sends what is stored when its turn comes.
			// (This computer goes on reporting its old map, so the newer save sends it too.)
			expect(sent).toEqual(["ask", "ask"]);
		}
	);

	it("keeps what is saved while the gateway is asked", async () => {
		await webSave(base);
		gateway.whileAsked = async () => {
			const meanwhile = { ...base, threshold: 0.99, perClass: { edit: "you" } };
			expect((await webSave(meanwhile)).status).toBe(200);
		};
		const res = await api(auto.PATCH, { decisionModelId: "other" }, token);
		expect(res.status).toBe(200);
		expect(await stored()).toMatchObject({
			decisionModelId: "other",
			threshold: 0.99,
			perClass: { edit: "you" },
		});
	});

	it("changes only what is sent, a kind of request included", async () => {
		await webSave({ ...base, perClass: { edit: "you", web: "you" }, sessionStartStep: "deny" });
		const res = await api(auto.PATCH, { perClass: { web: "run" } }, token);
		expect(res.status).toBe(200);
		expect(res.body.settings).toMatchObject({
			threshold: 0.9,
			instructions: "Mine.",
			sessionStartStep: "deny",
			perClass: { edit: "you", web: "run", command: "reviewer" },
		});
		expect(await stored()).toMatchObject({ threshold: 0.9, perClass: { edit: "you" } });
	});

	it("stores what the code panel stores, and refuses what it refuses", async () => {
		const change = { ...base, perClass: { edit: "you" }, sessionStartStep: "auto" };
		expect((await webSave(change)).status).toBe(200);
		const web = await stored();
		await db().agentReviewUserSettings.deleteMany({});
		expect((await api(auto.PATCH, change, token)).status).toBe(200);
		expect(await stored()).toEqual(web);

		for (const bad of [
			{ threshold: 0.1 },
			{ enabled: true },
			{ perClass: { loop: "run" } },
			{ perClass: { secrets: "run" } },
			{ perClass: { edit: "rules" } },
			{ instructions: "x".repeat(INSTRUCTIONS_MAX + 1) },
		]) {
			expect([bad, ...code(await api(auto.PATCH, bad, token))]).toEqual([
				bad,
				400,
				"invalid_request",
			]);
		}
		expect(await stored()).toEqual(web);
	});

	it("keeps another user's settings apart", async () => {
		await api(auto.PATCH, { instructions: "Mine." }, token);
		const theirs = await api(auto.GET, {}, await appToken(stranger));
		expect(theirs.body.settings.instructions).toBe("");
		const mine = await api(status.GET, {}, token);
		expect(mine.body).toMatchObject({ available: false, sessionStart: { step: "ask" } });
	});

	it("tries a candidate without saving it", async () => {
		const run = vi.fn(async () => ({ passed: true, cases: [] }));
		const before = reviewTester();
		registerReviewTester(run);
		try {
			const res = await api(trial.POST, trialBody, token);
			expect(res.body).toEqual({ passed: true, cases: [] });
			expect(run).toHaveBeenCalledWith(expect.objectContaining(trialBody));
			expect(await db().agentReviewUserSettings.countDocuments()).toBe(0);
			registerReviewTester(null);
			expect(code(await api(trial.POST, trialBody, token))).toEqual([503, "unavailable"]);
		} finally {
			registerReviewTester(before);
		}
	});
});

describe("the review log", () => {
	const entry = (user: User, deviceId: string, summary: string, time: Date) =>
		appendReviewLog({
			userId: user.user._id,
			deviceId,
			machine: "Fake",
			sessionId: "s",
			class: "command",
			summary,
			probability: 0.5,
			outcome: "escalated",
			reason: "r",
			applied: false,
			modelId: "m",
			time,
		});

	it("pages through entries that share a time without missing one", async () => {
		const c = await computers.machine(owner);
		const theirs = await computers.machine(stranger);
		const time = new Date("2026-03-01T00:00:00Z");
		for (const summary of ["a", "b", "c"]) await entry(owner, c.deviceId, summary, time);
		await entry(owner, c.deviceId, "older", new Date(time.getTime() - 1000));
		await entry(stranger, theirs.deviceId, "not yours", time);

		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const res = await api(log.GET, { limit: 1, ...(cursor ? { cursor } : {}) }, token);
			expect(res.status).toBe(200);
			seen.push(...res.body.items.map((e: { summary: string }) => e.summary));
			cursor = res.body.nextCursor ?? undefined;
		} while (cursor);
		expect(seen).toEqual(["c", "b", "a", "older"]);

		const one = await api(log.GET, { onComputerId: c.deviceId }, token);
		expect(one.body.items).toHaveLength(4);
		const other = await api(log.GET, { onComputerId: theirs.deviceId }, token);
		expect(code(other)).toEqual([404, "not_found"]);
		expect(code(await api(log.GET, { cursor: "nope" }, token))).toEqual([400, "invalid_cursor"]);
	});
});

describe("profiles", () => {
	const set = { defaultProfile: "fast", profiles: [{ name: "fast", modelId: "p/m" }] };

	it("reads and replaces them, with the code panel's audit row", async () => {
		const c = await computers.machine(owner);
		let kept: unknown = { profiles: {} };
		const sent: unknown[] = [];
		c.m.onOp("profiles.list", () => kept);
		c.m.onOp("profiles.set", (args: unknown) => {
			sent.push(args);
			return (kept = args);
		});
		const input = { computerId: c.deviceId };

		const byWeb = await testRequest(old.POST, {
			method: "POST",
			path: `/api/v2/code/v1/profiles?device=${c.deviceId}`,
			headers: { ...web(), "content-type": "application/json" },
			body: JSON.stringify({ default: "fast", profiles: [{ name: "fast", model: "p/m" }] }),
		});
		expect(byWeb.status).toBe(200);
		const res = await api(profiles.PUT, { ...input, ...set }, token);
		expect(res.body).toEqual(set);
		expect(sent[1]).toEqual(sent[0]);
		expect((await api(profiles.GET, input, token)).body).toEqual(set);
		const rows = await db().codeAudit.find({}).sort({ at: 1, _id: 1 }).toArray();
		expect(rows.map((r) => [r.action, r.name, r.outcome, Boolean(r.appSignInId)])).toEqual([
			["profiles.set", "fast", "sent", false],
			["profiles.set", "fast", "sent", true],
		]);

		const twice = [...set.profiles, ...set.profiles];
		const dup = await api(profiles.PUT, { ...input, ...set, profiles: twice }, token);
		expect(code(dup)).toEqual([400, "invalid_request"]);
		c.m.onOp("profiles.set", () => {
			throw new OpError("unavailable", "lost", { linkLost: true });
		});
		expect(code(await api(profiles.PUT, { ...input, ...set }, token))).toEqual([
			504,
			"computer_did_not_answer",
		]);
	});
});
