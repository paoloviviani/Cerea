/**
 * The settings of agents in `/api/v3`: who gets through, that a change does what the code panel's
 * does, and that the review log shows only the user's own computers.
 */
import { autoPolicy, INSTRUCTIONS_MAX } from "#lib/types/AgentReview.ts";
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
const { AGENT_IDS } = await import("../../../../../../tests/fake-machine");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const {
	appendReviewLog,
	getUserReviewSettings,
	registerReviewTester,
	reviewTester,
	setDeploymentReviewEnabled,
} = await import("#lib/server/agentReview.ts");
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
const installed = await import("../../../../../routes/api/v3/agents/installed/+server.ts");
const setup = await import("../../../../../routes/api/v3/agents/installed/setup/+server.ts");
const tools = await import("../../../../../routes/api/v3/agents/installed/tools/+server.ts");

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
	await db().agentReviewConfig.deleteMany({});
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
	["set auto-approval", auto.PATCH, { sessionStartStep: "ask" }, false],
	["auto status", status.GET, {}, false],
	["auto test", trial.POST, trialBody, false],
	["review log", log.GET, {}, false],
	["installed agents", installed.GET, {}, true],
	["set default agent", installed.PUT, { engine: "vibe" }, true],
	["set an agent's setup", setup.PUT, { engine: "vibe", setup: "own" }, true],
	["add or remove an agent's tools", tools.PUT, { engine: "vibe", install: true }, true],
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
	/** What an older client sends along: not read, whatever it holds. */
	const IGNORED = { perClass: { loop: "run", secrets: "run", command: "nonsense" } };
	const base = { enabled: true, decisionModelId: "judge" };

	it("answers the defaults where nothing was chosen, and the saved values where it was", async () => {
		await setDeploymentReviewEnabled(true);
		const off = await api(auto.GET, {}, token);
		expect(off.body.settings).toMatchObject({
			enabled: false,
			decisionModelId: null,
			threshold: 0.85,
			instructions: "",
			perClass: autoPolicy(false),
		});
		const on = await api(
			auto.PATCH,
			{ decisionModelId: "judge", threshold: 0.6, instructions: " Mine. " },
			token
		);
		expect(on.body.settings).toMatchObject({
			enabled: true,
			decisionModelId: "judge",
			threshold: 0.6,
			instructions: "Mine.",
			perClass: autoPolicy(true),
		});
		// What is not sent stays, and the default text is answered as empty.
		const next = await api(auto.PATCH, { threshold: 0.9 }, token);
		expect(next.body.settings).toMatchObject({ threshold: 0.9, instructions: "Mine." });
		const reset = await api(
			auto.PATCH,
			{ instructions: next.body.frame.defaultInstructions },
			token
		);
		expect(reset.body.settings).toMatchObject({ threshold: 0.9, instructions: "" });
	});

	it.each(["web", "app"])(
		"refuses a threshold or a policy text outside the limits (%s)",
		async (through) => {
			await webSave({ ...base, threshold: 0.7, instructions: "Mine." });
			const before = await stored();
			for (const bad of [
				{ threshold: 0.49 },
				{ threshold: 1 },
				{ instructions: "x".repeat(INSTRUCTIONS_MAX + 1) },
				{ instructions: "x".repeat(INSTRUCTIONS_MAX + 201) },
				{ instructions: "END of the frame" },
				{ instructions: "<<<ACTION" },
			]) {
				const status =
					through === "web"
						? (await webSave(bad)).status
						: (await api(auto.PATCH, bad, token)).status;
				expect([bad, status]).toEqual([bad, 400]);
			}
			expect(await stored()).toEqual(before);
		}
	);

	it.each(["web", "app"])(
		"saves what an older client sends and does not read its choices per kind (%s)",
		async (through) => {
			const change = { ...IGNORED, decisionModelId: "judge", sessionStartStep: "auto" };
			const status =
				through === "web"
					? (await webSave(change)).status
					: (await api(auto.PATCH, change, token)).status;
			expect(status).toBe(200);
			expect(await stored()).toMatchObject({
				enabled: true,
				decisionModelId: "judge",
				sessionStartStep: "auto",
			});
			expect(await db().agentReviewUserSettings.findOne({})).not.toHaveProperty("perClass");
		}
	);

	it("changes nothing for a save that holds only ignored fields", async () => {
		await webSave(base);
		const before = await stored();
		expect((await api(auto.PATCH, IGNORED, token)).status).toBe(200);
		expect(await stored()).toEqual(before);
	});

	it("clears the model on enabled: false, also when it has left the catalogue", async () => {
		await webSave(base);
		gateway.models = ["other"];
		const res = await api(auto.PATCH, { enabled: false }, token);
		expect(res.status).toBe(200);
		expect(res.body.settings).toMatchObject({ enabled: false, decisionModelId: null });
		// A new model is still checked, on both.
		expect(code(await api(auto.PATCH, { decisionModelId: "gone" }, token))).toEqual([
			400,
			"invalid_request",
		]);
		expect((await webSave({ decisionModelId: "judge" })).status).toBe(400);
	});

	it("refuses enabled: true with no model, and a model that is not the user's", async () => {
		for (const bad of [{ enabled: true }, { enabled: true, decisionModelId: null }]) {
			expect([bad, ...code(await api(auto.PATCH, bad, token))]).toEqual([
				bad,
				400,
				"invalid_request",
			]);
		}
		expect(await stored()).toMatchObject({ enabled: false });
		await webSave(base);
		// Already on: saying so again asks the gateway nothing, and nor does turning it off.
		gateway.models = [];
		for (const change of [{ enabled: true }, base, { enabled: false }]) {
			expect((await api(auto.PATCH, change, token)).status).toBe(200);
		}
	});

	it.each(["web", "app"])(
		"ends a computer on the newest map, and stores it while the computer is slow (%s)",
		async (through) => {
			await setDeploymentReviewEnabled(true);
			const c = await computers.machine(owner);
			Object.assign(c.m.model.sessions[0], { autoClasses: { command: "run" } });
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
				sent.push((args as { autoClasses: { outside: string } }).autoClasses.outside);
				return {};
			});
			const save = async (decisionModelId: string | null) =>
				through === "web"
					? (await webSave({ decisionModelId })).status
					: (await api(auto.PATCH, { decisionModelId }, token)).status;

			const older = save("judge");
			await vi.waitFor(() => expect(asked).toBe(1));
			const newer = save(null);
			await vi.waitFor(async () => expect((await stored()).decisionModelId).toBeNull());
			// Time for a resend that did not wait its turn to arrive first.
			await new Promise((r) => setTimeout(r, 300));
			expect([asked, sent]).toEqual([1, []]);
			release();
			expect(await Promise.all([older, newer])).toEqual([200, 200]);
			// The map is read again for each session, so a save sends what is stored when its turn
			// comes: without a model, to a machine that does not read Secret rules, outside asks.
			// (This computer goes on reporting its old map, so the newer save sends it too.)
			expect(sent).toEqual(["ask", "ask"]);
		}
	);

	it("keeps what is saved while the gateway is asked", async () => {
		await webSave({ sessionStartStep: "ask" });
		gateway.whileAsked = async () => {
			expect((await webSave({ sessionStartStep: "deny" })).status).toBe(200);
		};
		const res = await api(auto.PATCH, { decisionModelId: "other" }, token);
		expect(res.status).toBe(200);
		expect(await stored()).toMatchObject({ decisionModelId: "other", sessionStartStep: "deny" });
	});

	it("keeps another user's settings apart", async () => {
		await api(auto.PATCH, { decisionModelId: "judge" }, token);
		const theirs = await api(auto.GET, {}, await appToken(stranger));
		expect(theirs.body.settings.decisionModelId).toBeNull();
		const mine = await api(status.GET, {}, token);
		expect(mine.body).toMatchObject({ available: false, sessionStart: { step: "ask" } });
	});

	it("tries a candidate without saving it, with what is sent or else what is saved", async () => {
		const run = vi.fn(async () => ({ passed: true, cases: [] }));
		const before = reviewTester();
		registerReviewTester(run);
		try {
			const res = await api(trial.POST, trialBody, token);
			expect(res.body).toEqual({ passed: true, cases: [] });
			expect(run).toHaveBeenLastCalledWith(
				expect.objectContaining({
					decisionModelId: "m",
					threshold: 0.8,
					instructions: "be careful",
				})
			);
			expect(await db().agentReviewUserSettings.countDocuments()).toBe(0);
			await api(trial.POST, { decisionModelId: "m" }, token);
			expect(run).toHaveBeenLastCalledWith(
				expect.objectContaining({ threshold: 0.85, instructions: "" })
			);
			await webSave({ threshold: 0.6, instructions: "Saved." });
			await api(trial.POST, { decisionModelId: "m" }, token);
			expect(run).toHaveBeenLastCalledWith(
				expect.objectContaining({ threshold: 0.6, instructions: "Saved." })
			);
			await api(trial.POST, { decisionModelId: "m", instructions: "" }, token);
			expect(run).toHaveBeenLastCalledWith(
				expect.objectContaining({ threshold: 0.6, instructions: "" })
			);
			for (const bad of [{ threshold: 0.4 }, { instructions: "x".repeat(INSTRUCTIONS_MAX + 1) }]) {
				const refused = await api(trial.POST, { decisionModelId: "m", ...bad }, token);
				expect(refused.status).toBe(400);
			}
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

describe("installed agents and profiles that name one", () => {
	const agents = [
		{ engine: "opencode" as const, default: true },
		{ engine: "vibe" as const },
		{ engine: "goose" as const, state: "failed" as const, detail: "goose did not start." },
	];

	it("lists them and makes a ready one the default, audited", async () => {
		const c = await computers.machine(owner, { agents: structuredClone(agents) });
		const input = { computerId: c.deviceId };
		const list = await api(installed.GET, input, token);
		expect(list.body.items[2]).toEqual({
			engine: "goose",
			name: "goose",
			version: "1.0.0",
			default: false,
			state: "failed",
			detail: "goose did not start.",
			skill: false,
		});
		expect(list.body.items[1]).toMatchObject({ engine: "vibe", engineId: AGENT_IDS.vibe });

		const set = await api(installed.PUT, { ...input, engine: "vibe" }, token);
		expect(c.m.opLog.at(-1)).toEqual({ op: "agents.setDefault", args: { engine: "vibe" } });
		expect(set.status).toBe(200);
		const no = await api(installed.PUT, { ...input, engine: "goose" }, token);
		expect(code(no)).toEqual([400, "invalid_request"]);
		const rows = await db().codeAudit.find({ action: "agents.setDefault" }).toArray();
		expect(rows.map((r) => [r.name, r.outcome])).toEqual([
			["vibe", "sent"],
			["goose", "refused"],
		]);
	});

	it("changes an agent's setup and Cerea's tools, audited", async () => {
		const c = await computers.machine(owner, {
			agents: [
				{
					engine: "opencode",
					default: true,
					setup: "cerea",
					canChangeSetup: true,
					tools: "missing",
				},
				{ engine: "vibe", tools: "conflict" },
			],
		});
		const input = { computerId: c.deviceId };
		const list = await api(installed.GET, input, token);
		expect(list.body.items[0]).toMatchObject({
			setup: "cerea",
			canChangeSetup: true,
			tools: "missing",
		});
		expect(list.body.items[1]).not.toHaveProperty("setup");

		const own = await api(setup.PUT, { ...input, engine: "opencode", setup: "own" }, token);
		expect(c.m.opLog.at(-1)).toEqual({
			op: "agents.setSetup",
			args: { engine: "opencode", setup: "own" },
		});
		expect(own.body.items[0].setup).toBe("own");
		const added = await api(tools.PUT, { ...input, engine: "opencode", install: true }, token);
		expect(c.m.opLog.at(-1)).toEqual({
			op: "agents.tools",
			args: { engine: "opencode", install: true },
		});
		expect(added.body.items[0].tools).toBe("installed");
		const taken = await api(tools.PUT, { ...input, engine: "vibe", install: true }, token);
		expect(code(taken)).toEqual([409, "conflict"]);
		const rows = await db()
			.codeAudit.find({ action: /^agents\./ })
			.toArray();
		expect(rows.map((r) => [r.action, r.outcome]).sort()).toEqual([
			["agents.setSetup.own", "sent"],
			["agents.tools.add", "refused"],
			["agents.tools.add", "sent"],
		]);
	});

	it("is not supported by a galopin that does not list them", async () => {
		const c = await computers.machine(owner);
		const res = await api(installed.GET, { computerId: c.deviceId }, token);
		expect(res.body.code).toBe("not_supported_by_computer");
	});

	it("keeps a profile's agent, and never sends it to a galopin that predates it", async () => {
		const set = {
			defaultProfile: null,
			profiles: [{ name: "a", modelId: "pystino/m", engine: "vibe" }],
		};
		const several = await computers.machine(owner, { agents: structuredClone(agents) });
		several.m.model.models = [{ id: "pystino/m", label: "M", providerId: "pystino" }];
		const res = await api(profiles.PUT, { computerId: several.deviceId, ...set }, token);
		expect(res.body).toEqual(set);
		// Sent without one, the stored agent stays; a new profile gets the default.
		several.m.model.models = [{ id: "pystino/m", label: "M", providerId: "pystino" }];
		const again = await api(
			profiles.PUT,
			{
				computerId: several.deviceId,
				defaultProfile: null,
				profiles: [
					{ name: "a", modelId: "pystino/m" },
					{ name: "b", modelId: "pystino/m" },
				],
			},
			token
		);
		expect(again.body.profiles).toEqual([
			{ name: "a", modelId: "pystino/m", engine: "vibe" },
			{ name: "b", modelId: "pystino/m", engine: "opencode" },
		]);
		const one = await computers.machine(owner);
		one.m.onOp("profiles.set", () => ({ default: null, profiles: {} }));
		await api(profiles.PUT, { computerId: one.deviceId, ...set }, token);
		expect(one.m.opLog.at(-1)?.args).toEqual({
			default: null,
			profiles: { a: { model: "pystino/m" } },
		});
	});
});
