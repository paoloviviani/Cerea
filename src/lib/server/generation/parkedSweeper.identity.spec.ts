/**
 * Whose token a resumed turn calls the gateway with, where each user has their own: the web
 * session's while it lasts, then the background grant's. Without either the turn says what to do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const env = vi.hoisted(() => ({ userTokens: true }));
const seen = vi.hoisted(() => ({
	turns: [] as { token?: string; sessionId: string }[],
	abilities: [] as (string[] | undefined)[],
	/** What each run's `locals` took from its user, and the model it ran on. */
	runs: [] as { timezone?: string; showRedactionValues?: boolean; model: string }[],
	approvals: [] as { token?: string; sessionId?: string }[],
	/** What `agent_sessions`, run as the approved call, answered. */
	tools: [] as object[],
	/** What the resumed turn does while the model has it. */
	during: undefined as ((locals: App.Locals) => Promise<void>) | undefined,
}));

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => (key === "USE_USER_TOKEN" ? env.userTokens : Reflect.get(target, key)),
		}),
	};
});
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	async *resumeSubAgents() {},
	async *textGeneration({
		locals,
		clientAbilities,
		model,
	}: {
		locals: App.Locals;
		clientAbilities?: string[];
		model: { id: string };
	}) {
		const { timezone, showRedactionValues } = locals;
		seen.runs.push({ timezone, showRedactionValues, model: model.id });
		seen.abilities.push(clientAbilities);
		seen.turns.push({ token: locals.token, sessionId: locals.sessionId });
		await seen.during?.(locals);
		yield { type: "finalAnswer", text: "done", interrupted: false };
	},
}));
vi.mock("#lib/server/mcp/resumeElicitation.ts", () => ({
	resumeParkedToolCall: async (input: { token?: string; sessionId?: string }) => {
		seen.approvals.push({ token: input.token, sessionId: input.sessionId });
		const { runAgentSessionTool } =
			await import("#lib/server/textGeneration/builtinTools/agentSessionTools.ts");
		const row = await (await import("#lib/server/database.ts")).collections.users.findOne({});
		seen.tools.push(
			await runAgentSessionTool(
				"agent_sessions",
				{},
				{ userId: row?._id, sessionId: input.sessionId }
			)
		);
		return { resumed: true, updates: [] };
	},
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
}));
// The user's own models are listed for their token alone.
vi.mock("#lib/server/visibleModels.ts", async () => {
	const { models } = await import("#lib/server/models.ts");
	const own = { id: "my/private", name: "my/private", getEndpoint: async () => ({}) };
	return {
		askedModelsFor: async (locals: App.Locals, id: string) =>
			id.startsWith("my/") && locals.token ? [...models, own] : models,
	};
});
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { sweepParkedCalls, MAX_TOKEN_WAITS } = await import("./parkedSweeper.ts");
const { seal } = await import("#lib/server/mcp/secretBox.ts");
const { appSessionId } = await import("#lib/server/appSignIn/sessionId.ts");
const { newGrantGeneration } = await import("#lib/server/schedules/grants.ts");
const { createScheduleFromChat } =
	await import("#lib/server/textGeneration/builtinTools/scheduleTool.ts");
const { sweepExpiredToolApprovals } = await import("./toolApprovalSweeper.ts");
const { backfillApprovalResumes, answeredPending } = await import("./roundJoin.ts");
const { parkCodeCall } = await import("#lib/server/codeExecution/browserBackend.ts");
const { openToolApprovalPrompt } =
	await import("#lib/server/textGeneration/builtinTools/toolApproval.ts");
const { POST } = await import("../../../routes/conversation/[id]/elicitation/+server.ts");
const { runAgentSessionTool } =
	await import("#lib/server/textGeneration/builtinTools/agentSessionTools.ts");
const auth = await import("#lib/server/auth.ts");
type ParkedCall = import("#lib/types/ParkedCall.ts").ParkedCall;

const HOUR = 3_600_000;
const userId = new ObjectId();
const conversationId = new ObjectId();

beforeEach(async () => {
	env.userTokens = true;
	await collections.users.insertOne({ _id: userId, username: "u" } as never);
});
afterEach(async () => {
	vi.restoreAllMocks();
	seen.turns.length = 0;
	seen.abilities.length = 0;
	seen.runs.length = 0;
	seen.approvals.length = 0;
	seen.tools.length = 0;
	seen.during = undefined;
	await Promise.all(
		[
			collections.users,
			collections.sessions,
			collections.scheduleGrants,
			collections.appSignIns,
			collections.parkedCalls,
			collections.turnStates,
			collections.generations,
			collections.generationEvents,
			collections.conversations,
			collections.mcpElicitations,
			collections.settings,
			collections.customModels,
		].map((c) => c.deleteMany({}))
	);
});

async function webSession(tokenExpiresIn: number, authTime = new Date(), sessionId = "web") {
	await collections.sessions.insertOne({
		_id: new ObjectId(),
		sessionId,
		userId,
		authTime,
		oauth: { token: { value: "web-token", expiresAt: new Date(Date.now() + tokenExpiresIn) } },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: new Date(Date.now() + HOUR),
	} as never);
}

async function grant(over: object = {}) {
	await collections.scheduleGrants.insertOne({
		_id: new ObjectId(),
		userId,
		refreshSealed: seal("refresh"),
		accessSealed: seal("grant-token"),
		accessExpiresAt: new Date(Date.now() + HOUR),
		accessLifetimeMs: HOUR,
		issuedAt: new Date(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
}

async function park(over: Partial<ParkedCall> = {}) {
	await collections.conversations.insertOne({
		_id: conversationId,
		userId,
		model: "test/model",
		title: "parked",
		rootMessageId: "sys",
		messages: [
			{ id: "sys", from: "system", content: "", children: ["u"] },
			{ id: "u", from: "user", content: "go", ancestors: ["sys"], children: ["a"] },
			{ id: "a", from: "assistant", content: "", ancestors: ["sys", "u"], children: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await collections.turnStates.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "a",
		producerId: "g",
		userId,
		status: "awaiting_input",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await collections.parkedCalls.insertOne({
		_id: new ObjectId(),
		parkedCallId: "ask-1",
		conversationId,
		messageId: "a",
		toolCallId: "c",
		toolUuid: "u",
		kind: "approval",
		status: "waiting",
		resumeAt: new Date(Date.now() - 1_000),
		reason: "tool approval",
		userId,
		attempts: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	});
}

const row = () => collections.parkedCalls.findOne({});
const state = () => collections.turnStates.findOne({ conversationId });

describe("a resumed turn's client abilities", () => {
	it("are those stored on the reply", async () => {
		await webSession(HOUR);
		await park();
		await collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": "a" },
			{ $set: { "messages.$.clientAbilities": [] } }
		);
		await sweepParkedCalls();
		expect(seen.abilities).toEqual([[]]);
	});
});

const reply = () =>
	collections.conversations
		.findOne({ _id: conversationId })
		.then((conv) => conv?.messages.find((message) => message.id === "a"));
const onModel = (model: string) =>
	collections.conversations.updateOne({ _id: conversationId }, { $set: { model } });

describe("a resumed turn's request", () => {
	it("has the timezone stored on the reply, and the user's redaction switch", async () => {
		await webSession(HOUR);
		await park();
		await collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": "a" },
			{ $set: { "messages.$.timezone": "Europe/Rome" } }
		);
		await collections.settings.insertOne({
			userId,
			showRedactionValues: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await sweepParkedCalls();
		expect(seen.runs).toEqual([
			{ timezone: "Europe/Rome", showRedactionValues: true, model: "test/model" },
		]);
	});
});

describe("a resumed turn's model", () => {
	it("is the user's own model the chat is on", async () => {
		await webSession(HOUR);
		await park();
		await onModel("my/private");
		await sweepParkedCalls();
		expect(seen.runs.map((run) => run.model)).toEqual(["my/private"]);
		expect((await state())?.status).toBe("done");
	});

	it("is the user's own model a custom model is based on", async () => {
		await webSession(HOUR);
		await park();
		const _id = new ObjectId();
		await collections.customModels.insertOne({
			_id,
			userId,
			name: "Mine",
			baseModelId: "my/private",
			systemPrompt: "p",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await onModel(`custom:${_id}`);
		await sweepParkedCalls();
		expect(seen.runs.map((run) => run.model)).toEqual(["my/private"]);
	});

	it("that is gone ends an answered approval's turn, saying so", async () => {
		await webSession(HOUR);
		await park();
		await onModel("gone/model");
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId: "ask-1",
			conversationId,
			status: "resolved",
			action: "accept",
		} as never);
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([]);
		const error = expect.stringContaining("model of this chat is no longer available");
		expect(await state()).toMatchObject({ status: "failed", error });
		expect((await reply())?.updates).toContainEqual({
			type: "status",
			status: "error",
			message: error,
		});
		expect((await collections.mcpElicitations.findOne({}))?.consumedAt).toBeInstanceOf(Date);
	});
});

describe("a resumed turn's token", () => {
	it("is the web session's while that lasts", async () => {
		await webSession(HOUR);
		await grant();
		await park();
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([{ token: "web-token", sessionId: "web" }]);
		expect(seen.turns).toEqual([{ token: "web-token", sessionId: "web" }]);
	});

	it("marks the resume of a scheduled or woken turn as one the user did not send", async () => {
		await webSession(HOUR);
		await park();
		await collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": "a" },
			{ $set: { "messages.$.scheduledTurn": true } }
		);
		const marks: unknown[] = [];
		seen.during = async (locals) => {
			marks.push([locals.forSchedule, locals.scheduledRun]);
		};
		await sweepParkedCalls();
		expect(marks).toEqual([[true, undefined]]);
	});

	it.each([
		["the web session's has expired", () => webSession(-HOUR)],
		["the web session's is about to", () => webSession(10_000)],
		["there is no web session", async () => {}],
	])("is the grant's when %s", async (_, session) => {
		await session();
		await grant();
		await park();
		await sweepParkedCalls();
		expect(seen.approvals.map((a) => a.token)).toEqual(["grant-token"]);
		expect(seen.turns.map((t) => t.token)).toEqual(["grant-token"]);
		expect((await state())?.status).toBe("done");
	});

	it("ends the turn asking to sign in again when there is no grant, before the call runs", async () => {
		await webSession(-HOUR);
		await park();
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([]);
		expect(seen.turns).toEqual([]);
		expect(await state()).toMatchObject({ status: "failed" });
		expect((await state())?.error).toContain("Sign in again");
		expect((await row())?.status).toBe("abandoned");
	});

	it.each([
		["has no web session left", async () => {}],
		["has a web session that ran out", () => webSession(-HOUR, new Date(), "old")],
	])("asks to sign in again when the user stopped background access and %s", async (_, session) => {
		await session();
		await collections.sessions.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });
		await grant({ scheduleUse: false });
		await park();
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([]);
		expect((await state())?.error).toContain("Sign in again");
	});

	it("still refreshes a live web session's token after background access was stopped", async () => {
		await webSession(-HOUR);
		await grant({ scheduleUse: false });
		await park();
		await sweepParkedCalls();
		expect(seen.approvals.map((a) => a.token)).toEqual(["grant-token"]);
	});

	it("waits for a provider that does not answer, and gives up in the end", async () => {
		await grant();
		await collections.scheduleGrants.updateOne(
			{},
			{ $set: { accessExpiresAt: new Date(Date.now() - 1) } }
		);
		vi.spyOn(auth, "refreshOAuthToken").mockRejectedValue(new Error("connect ECONNREFUSED"));
		await park();
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([]);
		expect(await row()).toMatchObject({ status: "waiting", tokenWaits: 1, attempts: 0 });
		expect((await row())?.resumeAt.getTime()).toBeGreaterThan(Date.now());
		expect((await state())?.status).toBe("awaiting_input");

		await collections.parkedCalls.updateOne(
			{},
			{ $set: { tokenWaits: MAX_TOKEN_WAITS, resumeAt: new Date(0) } }
		);
		await sweepParkedCalls();
		expect((await row())?.status).toBe("abandoned");
		expect((await state())?.error).toContain("did not respond");
	});

	it("is left as it was where users have no token of their own", async () => {
		env.userTokens = false;
		await webSession(-HOUR);
		await park({ kind: "timer" });
		await sweepParkedCalls();
		expect(seen.turns).toEqual([{ token: undefined, sessionId: "web" }]);
		expect((await state())?.status).toBe("done");
	});
});

describe("a turn an app answered", () => {
	const signInId = new ObjectId();
	const app = appSessionId(signInId);
	const signIn = async (authTime = new Date(), grantGeneration = "g1") => {
		await collections.appSignIns.insertOne({
			_id: signInId,
			userId,
			authTime,
			grantGeneration,
			lastUsedAt: new Date(),
		} as never);
	};
	const stale = new Date(Date.now() - 30 * 24 * HOUR);
	const agents = () => runAgentSessionTool("agent_sessions", {}, { userId, sessionId: app });

	it("runs as the app's sign-in, on its grant and not the web session's token", async () => {
		await webSession(HOUR);
		await grant({ generation: "g1" });
		await signIn();
		await park({ sessionId: app });
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([{ token: "grant-token", sessionId: app }]);
		expect(seen.turns).toEqual([{ token: "grant-token", sessionId: app }]);
	});

	it.each([
		[
			"the user stopped background access",
			async () => {
				await signIn();
				await newGrantGeneration(userId);
			},
		],
		["the app was removed", async () => {}],
		[
			"the app's sign-in was revoked",
			async () => {
				await signIn();
				await collections.appSignIns.updateOne({}, { $set: { revokedAt: new Date() } });
			},
		],
	])("ends before the call runs when %s", async (_, then) => {
		await webSession(HOUR);
		await grant({ generation: "g1" });
		await then();
		await park({ sessionId: app });
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([]);
		expect(seen.turns).toEqual([]);
		expect((await state())?.error).toContain("Sign in again");
	});

	it("takes a recent app sign-in for agent tools", async () => {
		await webSession(HOUR, stale);
		await signIn();
		expect(await agents()).not.toHaveProperty("error");
	});

	it("takes no old one, whatever the web session says", async () => {
		await webSession(HOUR);
		await signIn(stale);
		expect(await agents()).toHaveProperty("error");
	});
});

describe("an approval an app's turn raised", () => {
	const signInId = new ObjectId();
	const app = appSessionId(signInId);
	const elicitationId = "00000000-0000-4000-8000-000000000001";
	const signIn = async () => {
		await collections.appSignIns.insertOne({
			_id: signInId,
			userId,
			authTime: new Date(),
			grantGeneration: "g1",
			lastUsedAt: new Date(),
		} as never);
	};
	const stale = new Date(Date.now() - 30 * 24 * HOUR);

	async function raised(expiresAt = new Date(Date.now() + HOUR)) {
		// The turn is parked on the card alone: no row is due until it is answered.
		await park();
		await collections.parkedCalls.deleteMany({});
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId,
			status: "pending",
			request: { elicitationId, server: "s", mode: "form", message: "?" },
			pending: {
				kind: "tool-approval",
				messageId: "a",
				toolCallId: "c",
				toolUuid: "u",
				tool: "agent_start",
				args: {},
				queue: [],
				userId,
				sessionId: app,
			},
			expiresAt,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
	}

	/** The web page's own endpoint, then the sweep it kicks. */
	async function answeredOnWeb(sessionId = "web") {
		await POST({
			params: { id: conversationId.toString() },
			locals: { user: { _id: userId }, sessionId },
			request: new Request("http://localhost", {
				method: "POST",
				body: JSON.stringify({ elicitationId, action: "accept" }),
			}),
		} as never);
		await vi.waitFor(async () => {
			await sweepParkedCalls();
			expect((await state())?.status).toMatch(/done|failed/);
		});
	}

	it("is judged by the web sign-in that answered: an old one is refused", async () => {
		await webSession(HOUR, stale);
		// A newer session does not speak for the one that answered.
		await webSession(HOUR, new Date(), "other");
		await grant({ generation: "g1" });
		await signIn();
		await raised();
		await answeredOnWeb();
		expect(seen.approvals.map((a) => a.sessionId)).toEqual(["web"]);
		expect(seen.turns.map((t) => t.sessionId)).toEqual(["web"]);
		expect(seen.tools[0]).toHaveProperty("error");
		expect(
			await createScheduleFromChat({
				args: {},
				conversationId,
				userId,
				token: "t",
				sessionId: "web",
				confirmed: true,
			})
		).toMatchObject({ error: expect.stringContaining("older than 7 days") });
	});

	it("goes on with a fresh web sign-in after the app was removed", async () => {
		await webSession(HOUR);
		await raised();
		await answeredOnWeb();
		expect(seen.approvals.map((a) => a.sessionId)).toEqual(["web"]);
		expect(seen.tools[0]).not.toHaveProperty("error");
		expect((await state())?.status).toBe("done");
	});

	it("keeps the answering session when the answer is queued later", async () => {
		await webSession(HOUR);
		await raised();
		await collections.mcpElicitations.updateOne(
			{ elicitationId },
			{
				$set: {
					status: "resolved",
					action: "accept",
					resolvedAt: new Date(),
					answeredBy: { sessionId: "web" },
				},
			}
		);
		await backfillApprovalResumes();
		expect((await row())?.sessionId).toBe("web");
	});

	it("keeps the asker's session when it is denied by timeout", async () => {
		await webSession(HOUR);
		await grant({ generation: "g1" });
		await signIn();
		await raised(new Date(Date.now() - 1_000));
		await sweepExpiredToolApprovals();
		expect(seen.approvals.map((a) => a.sessionId)).toEqual([app]);
	});
});

describe("whose sign-in an answered turn is held to", () => {
	const elicitationId = "00000000-0000-4000-8000-000000000002";
	const stale = new Date(Date.now() - 30 * 24 * HOUR);

	async function raised(expiresAt = new Date(Date.now() + HOUR), sessionId = "web") {
		await park();
		await collections.parkedCalls.deleteMany({});
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId,
			status: "pending",
			request: { elicitationId, server: "s", mode: "form", message: "?" },
			pending: {
				kind: "tool-approval",
				messageId: "a",
				toolCallId: "c",
				toolUuid: "u",
				tool: "agent_start",
				args: {},
				queue: [],
				userId,
				sessionId,
			},
			expiresAt,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		// Keeps the queued answer from being resumed until the test has signed the session out.
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId: "g",
			conversationId,
			messageId: "a",
			status: "running",
			lastHeartbeatAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
	}

	const answer = (authTime?: Date) =>
		POST({
			params: { id: conversationId.toString() },
			locals: { user: { _id: userId }, sessionId: "web", authTime },
			request: new Request("http://localhost", {
				method: "POST",
				body: JSON.stringify({ elicitationId, action: "accept" }),
			}),
		} as never);

	/** Signs "web" out, leaves the user a newer sign-in that is fresh, and lets the turn go on. */
	async function signOutThenResume() {
		await collections.sessions.deleteMany({ sessionId: "web" });
		await webSession(HOUR, new Date(), "newer");
		await collections.generations.deleteMany({});
		await vi.waitFor(async () => {
			await collections.parkedCalls.updateMany(
				{ status: "waiting", kind: "approval" },
				{ $set: { resumeAt: new Date() } }
			);
			await sweepParkedCalls();
			expect((await state())?.status).toMatch(/done|failed/);
		});
	}

	const schedule = () =>
		createScheduleFromChat({
			args: {},
			conversationId,
			userId,
			token: "t",
			sessionId: "newer",
			confirmed: true,
		});
	const tooOld = { error: expect.stringContaining("older than 7 days") };

	it("is the answerer's, by the time stored with the answer, after they signed out", async () => {
		await webSession(HOUR, stale);
		await raised();
		await answer(stale);
		let later: object | undefined;
		seen.during = async () => void (later = await schedule());
		await signOutThenResume();
		expect(seen.tools[0]).toHaveProperty("error");
		expect(later).toMatchObject(tooOld);
	});

	it("takes a stored time that is recent", async () => {
		await webSession(HOUR);
		await raised();
		await answer(new Date());
		await signOutThenResume();
		expect(seen.tools[0]).not.toHaveProperty("error");
	});

	it("refuses when the answering session is gone and no time was stored", async () => {
		await webSession(HOUR);
		await raised();
		await answer();
		await signOutThenResume();
		expect(seen.tools[0]).toHaveProperty("error");
	});

	it("refuses an ask nobody answered whose asking session is gone", async () => {
		await webSession(HOUR);
		await raised(new Date(Date.now() - 1_000));
		await collections.generations.deleteMany({});
		await collections.sessions.deleteMany({});
		await webSession(HOUR, new Date(), "newer");
		await sweepExpiredToolApprovals();
		expect(seen.tools[0]).toHaveProperty("error");
	});

	it("still takes the newest session for a park nobody had to answer", async () => {
		await webSession(HOUR, new Date(), "newer");
		await park({ kind: "timer", sessionId: "gone" });
		let later: object | undefined;
		seen.during = async () => {
			later = await runAgentSessionTool("agent_sessions", {}, { userId, sessionId: "gone" });
		};
		await sweepParkedCalls();
		expect(later).not.toHaveProperty("error");
	});

	it("stays with a code run the answered turn parks, and with that run's own resume", async () => {
		await webSession(HOUR, stale);
		await raised();
		await answer(stale);
		let ran = false;
		seen.during = async (locals) => {
			if (ran) return;
			ran = true;
			await parkCodeCall(
				{
					call: {
						conversationId,
						messageId: "a",
						toolCallId: "c2",
						toolUuid: "u2",
						userId,
						sessionId: locals.sessionId,
					},
					code: "1",
					limits: { deadlineMs: HOUR },
				} as never,
				"code"
			);
		};
		await signOutThenResume();
		const code = await collections.parkedCalls.findOne({ kind: "code" });
		expect(code).toMatchObject({ heldToSignIn: true, sessionId: "web", authTime: stale });

		let later: object | undefined;
		seen.during = async () => void (later = await schedule());
		await collections.turnStates.updateOne({}, { $set: { status: "waiting" } });
		await collections.parkedCalls.updateOne({ kind: "code" }, { $set: { resumeAt: new Date() } });
		await sweepParkedCalls();
		expect(later).toMatchObject(tooOld);
	});

	it("stays with a sibling of the round that carries the turn on", async () => {
		await webSession(HOUR, stale);
		await raised();
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: "run-1",
			conversationId,
			messageId: "a",
			toolCallId: "c2",
			toolUuid: "u2",
			kind: "code",
			status: "waiting",
			resumeAt: new Date(Date.now() + HOUR),
			reason: "code",
			userId,
			sessionId: "web",
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await answer(stale);
		let later: object | undefined;
		seen.during = async () => void (later = await schedule());
		await collections.sessions.deleteMany({ sessionId: "web" });
		await webSession(HOUR, new Date(), "newer");
		await collections.generations.deleteMany({});
		await vi.waitFor(async () => {
			await collections.parkedCalls.updateMany(
				{ status: "waiting", kind: "approval" },
				{ $set: { resumeAt: new Date() } }
			);
			await sweepParkedCalls();
			const approval = await collections.mcpElicitations.findOne({ elicitationId });
			expect(approval?.consumedAt).toBeInstanceOf(Date);
		});
		await collections.parkedCalls.updateOne({ kind: "code" }, { $set: { resumeAt: new Date() } });
		await vi.waitFor(async () => {
			await sweepParkedCalls();
			expect((await state())?.status).toBe("done");
		});
		expect(later).toMatchObject(tooOld);
	});

	it("stays with a further ask the answered turn raises, until somebody answers it", async () => {
		await webSession(HOUR, stale);
		await raised();
		await answer(stale);
		seen.during = async () =>
			void (await openToolApprovalPrompt({
				sink: { conversationId, emit: () => {} },
				toolUuid: "u3",
				toolCallId: "c3",
				messageId: "a",
				tool: "web_fetch",
				args: {},
				queue: [],
				userId,
				sessionId: "newer",
			}));
		await signOutThenResume();
		const next = await collections.mcpElicitations.findOne({ "pending.toolUuid": "u3" });
		expect(next?.pending).toMatchObject({ sessionId: "web", authTime: stale });
	});

	it("is the new answerer's alone: no stored time of the ask goes with their session", () => {
		expect(
			answeredPending({ sessionId: "web", authTime: new Date() }, { sessionId: "other" })
		).toEqual({ sessionId: "other", authTime: undefined });
	});

	it("keeps the stored time when the answer is queued later", async () => {
		await webSession(HOUR);
		await raised();
		await collections.mcpElicitations.updateOne(
			{ elicitationId },
			{
				$set: {
					status: "resolved",
					action: "accept",
					resolvedAt: new Date(),
					answeredBy: { sessionId: "web", authTime: stale },
				},
			}
		);
		await backfillApprovalResumes();
		expect((await row())?.authTime).toEqual(stale);
	});
});
