/**
 * Whose token a resumed turn calls the gateway with, where each user has their own: the web
 * session's while it lasts, then the background grant's. Without either the turn says what to do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const env = vi.hoisted(() => ({ userTokens: true }));
const seen = vi.hoisted(() => ({
	turns: [] as { token?: string; sessionId: string }[],
	approvals: [] as { token?: string; sessionId?: string }[],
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
	async *textGeneration({ locals }: { locals: App.Locals }) {
		seen.turns.push({ token: locals.token, sessionId: locals.sessionId });
		yield { type: "finalAnswer", text: "done", interrupted: false };
	},
}));
vi.mock("#lib/server/mcp/resumeElicitation.ts", () => ({
	resumeParkedToolCall: async (input: { token?: string; sessionId?: string }) => {
		seen.approvals.push({ token: input.token, sessionId: input.sessionId });
		return { resumed: true, updates: [] };
	},
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
}));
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
	seen.approvals.length = 0;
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
		].map((c) => c.deleteMany({}))
	);
});

async function webSession(tokenExpiresIn: number, authTime = new Date()) {
	await collections.sessions.insertOne({
		_id: new ObjectId(),
		sessionId: "web",
		userId,
		authTime,
		oauth: { token: { value: "web-token", expiresAt: new Date(Date.now() + tokenExpiresIn) } },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: new Date(Date.now() + HOUR),
	} as never);
}

async function grant() {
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

describe("a resumed turn's token", () => {
	it("is the web session's while that lasts", async () => {
		await webSession(HOUR);
		await grant();
		await park();
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([{ token: "web-token", sessionId: undefined }]);
		expect(seen.turns).toEqual([{ token: "web-token", sessionId: "web" }]);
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
	const signIn = (authTime: Date) =>
		collections.appSignIns.insertOne({
			_id: signInId,
			userId,
			authTime,
			lastUsedAt: new Date(),
		} as never);
	const stale = new Date(Date.now() - 30 * 24 * HOUR);
	const agents = () => runAgentSessionTool("agent_sessions", {}, { userId, sessionId: app });

	it("runs as the app's sign-in, not as the newest web session", async () => {
		await webSession(HOUR);
		await park({ sessionId: app });
		await sweepParkedCalls();
		expect(seen.approvals).toEqual([{ token: "web-token", sessionId: app }]);
		expect(seen.turns).toEqual([{ token: "web-token", sessionId: app }]);
	});

	it("takes a recent app sign-in for agent tools", async () => {
		await webSession(HOUR, stale);
		await signIn(new Date());
		expect(await agents()).not.toHaveProperty("error");
	});

	it("takes no old one, whatever the web session says", async () => {
		await webSession(HOUR);
		await signIn(stale);
		expect(await agents()).toHaveProperty("error");
	});
});
