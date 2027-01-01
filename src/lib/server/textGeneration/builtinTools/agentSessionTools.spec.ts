/**
 * The chat's `agent_*` tools (ADR 0106) against the fake machine the /code specs share
 * (`tests/fake-machine.ts`) over a real WebSocket and the real `MachineLink`: what a call does is
 * read off the ops the machine received (`opLog`), which is the contract with galopin.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, Database, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { OpError, type Part, type Session } from "#lib/types/machineProtocol.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { acceptMachineConnection, isMachineOnline } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import { PATCH as devicesPATCH } from "../../../../routes/api/v2/code/devices/+server";
import { AGENT_IDS, FakeMachine, type FakeMachineOptions } from "../../../../../tests/fake-machine";
import { resumeParkedToolCall } from "#lib/server/mcp/resumeElicitation.ts";
import { saveUserReviewSettings } from "#lib/server/agentReview.ts";
import { getEnabledBuiltinTools } from "./index";
import {
	AGENT_ACTING_TOOLS,
	AGENT_DELETE_TOOL_NAME,
	NOT_STARTED_BY_THIS_CHAT,
	PROMPTED_AFTER_STOP,
	PROMPTED_BY_ANOTHER_CHAT,
	SIGN_IN_REFUSAL,
	AGENT_READ_TOOL_NAME,
	AGENT_SEND_TOOL_NAME,
	AGENT_SESSIONS_TOOL_NAME,
	AGENT_START_TOOL_NAME,
	AGENT_STOP_TOOL_NAME,
	AGENTS_REFUSED_MESSAGE,
	AGENTS_UNREACHABLE_MESSAGE,
	MAX_LAST_ANSWER_CHARS,
	MAX_TRANSCRIPT_CHARS,
	NOT_THIS_CHATS_SESSION,
	NO_TARGET_ERROR,
	agentSessionsFor,
	createAgentSessionBuiltins,
	pinAgentTarget,
	runAgentSessionTool,
	stopToolTiming,
} from "./agentSessionTools";
import { stopPassTiming } from "#lib/server/code/stopAgentWork.ts";
import { forgetSession } from "#lib/server/code/chatWake.ts";
import { EXTERNAL_BUILTIN_TOOLS, UNTRUSTED_DESCRIPTION_SUFFIX } from "../untrusted";
import { recordSessionCreated } from "#lib/server/code/messageOrigins.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

const flags = vi.hoisted(() => ({
	codeAgents: true,
	access: "granted" as "granted" | "refused" | "unconfirmed",
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.codeAgents,
	codeAgentsAllowedFor: async () => true,
	codeAgentsAccessFor: async () => flags.access,
}));

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let person: Awaited<ReturnType<typeof createTestUser>>;
let machine: FakeMachine;
let deviceId: string;
let conversationId: ObjectId;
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

/** Pair a fake machine to `owner` (the principal the connection authenticates as). */
async function pairFor(
	owner: Awaited<ReturnType<typeof createTestUser>>,
	options: FakeMachineOptions = {}
): Promise<FakeMachine> {
	principal = {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "build box",
	};
	const m = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {}, options);
	machines.push(m);
	const { deviceId: id } = await m.hello();
	const res = await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${id}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: owner.locals,
	});
	expect(res.status).toBe(200);
	await m.waitForPaired();
	await m.settled();
	m.model.workspaces.push({
		id: "ws1",
		name: "repo",
		path: "/work/repo",
		createdAt: new Date().toISOString(),
		isGitRepo: true,
	});
	// galopin answers not_found for an unknown session (PROTOCOL.md §6).
	m.onOp<{ sessionId: string }>("session.get", ({ sessionId }) => {
		const session = m.model.sessions.find((s) => s.id === sessionId);
		if (!session) throw new OpError("not_found", `no such session ${sessionId}`);
		return { session: { ...session } };
	});
	return m;
}

const ops = (name: string, m: FakeMachine = machine) => m.opLog.filter((o) => o.op === name);

function addSession(m: FakeMachine, over: Partial<Session> = {}): Session {
	const now = new Date().toISOString();
	const session: Session = {
		id: randomUUID(),
		workspaceId: "ws1",
		backend: "opencode",
		title: "Existing work",
		status: "idle",
		pendingPermissions: 0,
		modeId: "build",
		modelId: null,
		permissionMode: "allow",
		parentId: null,
		createdAt: now,
		updatedAt: now,
		usage: null,
		...over,
	};
	m.model.sessions.push(session);
	m.model.transcripts.set(session.id, {
		messages: [],
		permissions: [],
		status: "idle",
		usage: null,
		todos: [],
	});
	return session;
}

const textPart = (messageId: string, role: string, text: string): Part => ({
	id: randomUUID(),
	messageId,
	role,
	type: "text",
	text,
});

function say(m: FakeMachine, sessionId: string, role: "user" | "assistant", text: string) {
	const id = randomUUID();
	m.model.transcripts.get(sessionId)?.messages.push({
		message: { id, role, createdAt: new Date().toISOString() },
		parts: [textPart(id, role, text)],
	});
}

const ctx = () => ({
	userId: person.user._id,
	conversationId,
	sessionId: person.session.sessionId,
});
const run = (name: string, args: Record<string, unknown>) => runAgentSessionTool(name, args, ctx());
const parse = (outcome: Awaited<ReturnType<typeof run>>) => {
	if ("error" in outcome) throw new Error(`unexpected refusal: ${outcome.error}`);
	return JSON.parse(outcome.text) as Record<string, unknown>;
};
const errorOf = (outcome: Awaited<ReturnType<typeof run>>) => {
	if (!("error" in outcome)) throw new Error("expected a refusal");
	return outcome.error;
};
const auditRows = () => collections.codeAudit.find({}).sort({ at: 1 }).toArray();

async function waitOffline(id: string) {
	for (let i = 0; i < 100 && isMachineOnline(id); i++) await new Promise((r) => setTimeout(r, 20));
	expect(isMachineOnline(id)).toBe(false);
}

beforeEach(async () => {
	flags.codeAgents = true;
	person = await createTestUser();
	await collections.sessions.updateOne(
		{ sessionId: person.session.sessionId },
		{ $set: { authTime: new Date() } }
	);
	machine = await pairFor(person);
	deviceId = machine.deviceId as string;
	conversationId = new ObjectId();
	await collections.conversations.insertOne({
		_id: conversationId,
		userId: person.user._id,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [{ id: "r", from: "system", content: "", ancestors: [], children: [] }],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
});

afterEach(async () => {
	for (const m of machines.splice(0)) m.close();
	await collections.agentReviewUserSettings.deleteMany({});
	await collections.projects.deleteMany({});
	await collections.codeAudit.deleteMany({});
	await cleanupTestData();
});

describe("agent_sessions", () => {
	it("lists the caller's own machines with workspaces and sessions", async () => {
		addSession(machine, { title: "Refactor", status: "busy" });
		addSession(machine, { title: "Review", pendingPermissions: 1 });

		const out = parse(await run(AGENT_SESSIONS_TOOL_NAME, {}));
		const [m] = out.machines as Array<{ sessions: Array<{ title: string; state: string }> }>;
		expect(m).toMatchObject({
			id: deviceId,
			state: "online",
			workspaces: [{ id: "ws1", name: "repo" }],
		});
		expect(m.sessions.map((s) => [s.title, s.state]).sort()).toEqual([
			["Refactor", "working"],
			["Review", "needs-you"],
		]);
		expect(out.projectDefault).toBeUndefined();
	});

	it("never shows another user's machine", async () => {
		const other = await createTestUser();
		const theirs = await pairFor(other);
		const out = parse(await run(AGENT_SESSIONS_TOOL_NAME, {}));
		expect((out.machines as Array<{ id: string }>).map((x) => x.id)).toEqual([deviceId]);
		expect(
			theirs.opLog.filter((o) => o.op.startsWith("session.") || o.op === "workspace.list")
		).toEqual([]);
	});

	it("says when the list is only what the computer has seen since it started", async () => {
		machine.onOp("session.list", () => ({ sessions: [], fromMemory: true }));
		const out = parse(await run(AGENT_SESSIONS_TOOL_NAME, {}));
		expect((out.machines as Array<{ note?: string }>)[0].note).toContain("not known to be gone");
	});

	it("says a machine that is away is offline", async () => {
		await machine.close();
		await waitOffline(deviceId);
		const out = parse(await run(AGENT_SESSIONS_TOOL_NAME, {}));
		expect((out.machines as Array<{ state: string }>)[0].state).toBe("offline");
	});
});

describe("naming the computer", () => {
	const rename = (id: string | null | undefined, name: string) =>
		collections.codeDevices.updateOne({ _id: new ObjectId(id as string) }, { $set: { name } });
	const send = (named: string, session: Session) =>
		run(AGENT_SEND_TOOL_NAME, { deviceId: named, sessionId: session.id, prompt: "Go on" });

	it("takes a computer's name for its id, in every tool", async () => {
		const session = addSession(machine);
		expect(parse(await send("build box", session))).toMatchObject({ prompted: true, deviceId });
		expect(parse(await send(" Build BOX ", addSession(machine)))).toMatchObject({ deviceId });
		const target = { deviceId: "build box", sessionId: session.id };
		expect(parse(await run(AGENT_READ_TOOL_NAME, target))).toMatchObject({ title: session.title });
		const begun = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId: "build box", workspaceId: "ws1", prompt: "x" })
		);
		expect(begun).toMatchObject({ started: true, deviceId });
		// What is stored names the computer by its id, so this chat may stop and delete it by name too.
		const mine = { deviceId: "build box", sessionId: begun.sessionId };
		expect(parse(await run(AGENT_STOP_TOOL_NAME, mine))).toMatchObject({ deviceId });
		expect(errorOf(await run(AGENT_DELETE_TOOL_NAME, target))).toBe(NOT_STARTED_BY_THIS_CHAT);
		expect((await auditRows()).every((r) => r.deviceId?.toString() === deviceId)).toBe(true);
	});

	it("answers an id with a character missing with the valid ones, and corrects nothing", async () => {
		const session = addSession(machine);
		const typo = deviceId.slice(0, 10) + deviceId.slice(11);
		const refusal = errorOf(await send(typo, session));
		expect(refusal).toContain("No such machine");
		expect(refusal).toContain(`"build box" (deviceId ${deviceId}, online)`);
		expect(ops("session.prompt")).toHaveLength(0);
	});

	it("never chooses between computers of one name, and lists only those", async () => {
		const second = await pairFor(person);
		const third = await pairFor(person);
		await rename(third.deviceId, "laptop");
		const session = addSession(machine);
		const refusal = errorOf(await send("build box", session));
		expect(refusal).toContain("2 of the user's computers");
		expect(refusal).toContain(deviceId);
		expect(refusal).toContain(second.deviceId as string);
		expect(refusal).not.toContain("laptop");
		for (const m of [machine, second, third]) expect(ops("session.prompt", m)).toHaveLength(0);
		// The id still says which.
		expect(parse(await send(deviceId, session))).toMatchObject({ prompted: true });
		// Names that differ only in case: the one written exactly so is meant.
		await rename(second.deviceId, "Build Box");
		expect(parse(await send("build box", addSession(machine)))).toMatchObject({ deviceId });
		expect(errorOf(await send("BUILD BOX", session))).toContain("2 of the user's computers");
	});

	it("never finds or lists another user's computer, or one that does not run agents", async () => {
		const theirs = await pairFor(await createTestUser());
		await rename(theirs.deviceId, "their box");
		const connectors = await pairFor(person);
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(connectors.deviceId as string) },
			{ $set: { name: "only connectors", "machine.mode": "connectors" } }
		);
		const session = addSession(machine);
		for (const named of ["their box", theirs.deviceId as string, "only connectors"]) {
			const refusal = errorOf(await send(named, session));
			expect(refusal).toContain("No such machine");
			expect(refusal.match(/deviceId [0-9a-f]{24}/g)).toEqual([`deviceId ${deviceId}`]);
		}
	});

	it("settles the name before the approval: a later rename does not move the call", async () => {
		const pinned = await pinAgentTarget(
			AGENT_SEND_TOOL_NAME,
			{ deviceId: "build box", computer: "something else", sessionId: "s", prompt: "x" },
			ctx()
		);
		expect(pinned).toEqual({
			args: { computer: "build box", deviceId, sessionId: "s", prompt: "x" },
		});
		expect(
			await pinAgentTarget(AGENT_SEND_TOOL_NAME, { computer: "claimed", prompt: "x" }, ctx())
		).toEqual({
			args: { prompt: "x" },
		});
		expect(
			await pinAgentTarget(AGENT_SEND_TOOL_NAME, { deviceId: "nowhere" }, ctx())
		).toMatchObject({
			error: expect.stringContaining(deviceId),
		});
	});

	it("settles a start that names no computer before the approval, or refuses it", async () => {
		const start = (args: Record<string, unknown> = {}) =>
			pinAgentTarget(AGENT_START_TOOL_NAME, { prompt: "x", ...args }, ctx());
		expect(await start({ computer: "claimed" })).toEqual({
			args: { prompt: "x", computer: "build box", deviceId, workspaceId: "ws1" },
		});
		expect(await start({ workspaceId: "ws1" })).toEqual({ error: NO_TARGET_ERROR });
		expect(await start({ deviceId: "build box" })).toEqual({ error: NO_TARGET_ERROR });
		expect(await start({ deviceId: "build box", workspaceId: "ws1" })).toMatchObject({
			args: { deviceId, workspaceId: "ws1" },
		});
		await pairFor(person);
		expect(await start()).toEqual({ error: NO_TARGET_ERROR });
	});

	it("refuses the id of a removed or connectors-only computer before the approval, with the valid ones", async () => {
		const other = await pairFor(person);
		const _id = new ObjectId(other.deviceId as string);
		const args = { deviceId: other.deviceId, sessionId: "s", prompt: "x" };
		for (const [set, words] of [
			[{ status: "revoked" }, "not paired"],
			[{ status: "paired", "machine.mode": "connectors" }, "only offers connectors"],
		] as const) {
			await collections.codeDevices.updateOne({ _id }, { $set: set });
			const pinned = await pinAgentTarget(AGENT_SEND_TOOL_NAME, args, ctx());
			const refusal = "error" in pinned ? pinned.error : "";
			expect(refusal).toContain(words);
			expect(refusal).toContain(`deviceId ${deviceId}`);
			expect(refusal).not.toContain(other.deviceId as string);
			expect(errorOf(await run(AGENT_SEND_TOOL_NAME, args))).toBe(refusal);
		}
	});

	it("lists no computers to a caller who may not use the tools", async () => {
		expect(
			await pinAgentTarget(
				AGENT_SEND_TOOL_NAME,
				{ deviceId: "nowhere" },
				{ ...ctx(), access: async () => "refused" }
			)
		).toEqual({ error: AGENTS_REFUSED_MESSAGE });
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(Date.now() - 9 * 24 * 3600 * 1000) } }
		);
		expect(await pinAgentTarget(AGENT_SEND_TOOL_NAME, { deviceId: "nowhere" }, ctx())).toEqual({
			error: SIGN_IN_REFUSAL,
		});
	});
});

describe("agent_start", () => {
	it("with no settings starts on Ask, sends the prompt and returns at once with the ids", async () => {
		const outcome = await run(AGENT_START_TOOL_NAME, {
			deviceId,
			workspaceId: "ws1",
			prompt: "Fix the flaky test",
		});
		const out = parse(outcome);
		expect(out).toMatchObject({
			started: true,
			deviceId,
			workspaceId: "ws1",
			permissionMode: "Ask",
		});
		const session = machine.model.sessions.find((s) => s.id === out.sessionId);
		expect(session).toMatchObject({ permissionMode: "ask", title: "Fix the flaky test" });
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(ops("session.prompt")).toHaveLength(1);
		expect(ops("session.prompt")[0].args).toMatchObject({
			sessionId: out.sessionId,
			text: "Fix the flaky test",
		});
		// The card is emitted with the call and survives a reload with the message.
		expect("extraUpdates" in outcome && outcome.extraUpdates).toEqual([
			{
				type: MessageUpdateType.AgentSession,
				action: "started",
				deviceId,
				workspaceId: "ws1",
				sessionId: out.sessionId,
				title: "Fix the flaky test",
				labels: { device: "build box", workspace: "repo" },
			},
		]);
	});

	it("starts on the user's Begin in: Auto carries its map", async () => {
		await saveUserReviewSettings(person.user._id, {
			sessionStartStep: "auto",
		});
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" })
		);
		expect(out.permissionMode).toBe("Auto");
		const created = ops("session.setPermissionMode")[0].args as {
			autoClasses?: Record<string, string>;
		};
		expect(created.autoClasses).toMatchObject({ edit: "run", web: "run", command: "ask" });
	});

	it("starts on Plan, then Allow, as the user's Begin in says", async () => {
		await saveUserReviewSettings(person.user._id, { sessionStartStep: "deny" });
		const plan = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" })
		);
		expect(plan.permissionMode).toBe("Plan");
		await saveUserReviewSettings(person.user._id, { sessionStartStep: "allow" });
		const allow = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" })
		);
		expect(allow.permissionMode).toBe("Allow");
		expect(machine.model.sessions.find((x) => x.id === allow.sessionId)).toMatchObject({
			permissionMode: "allow",
		});
	});

	it.each([
		{ step: "deny", asked: undefined, modeId: "plan", word: "Plan" },
		{ step: "ask", asked: undefined, modeId: "build", word: "Ask" },
		{ step: "auto", asked: undefined, modeId: "build", word: "Auto" },
		{ step: "allow", asked: undefined, modeId: "build", word: "Allow" },
		// The model can ask for Plan, and never for more than the user's own step.
		{ step: "allow", asked: "plan", modeId: "plan", word: "Plan" },
		{ step: "deny", asked: "build", modeId: "plan", word: "Plan" },
		{ step: "allow", asked: " Plan ", modeId: "plan", word: "Plan" },
		{ step: "deny", asked: "my-agent", modeId: "my-agent", word: "Plan" },
		{ step: "ask", asked: "My-Agent", modeId: "my-agent", word: "Ask" },
		{ step: "allow", asked: "my-agent", modeId: "my-agent", word: "Allow" },
	] as const)(
		"runs the agent the step names: Begin in $step, asked for $asked",
		async ({ step, asked, modeId, word }) => {
			machine.model.modes.push({ id: "my-agent", label: "My agent" });
			await saveUserReviewSettings(person.user._id, { sessionStartStep: step });
			const out = parse(
				await run(AGENT_START_TOOL_NAME, {
					deviceId,
					workspaceId: "ws1",
					prompt: "x",
					...(asked ? { modeId: asked } : {}),
				})
			);
			expect(out.permissionMode).toBe(word);
			expect(ops("session.create")[0].args).toMatchObject({ modeId });
		}
	);

	it("starts nothing for an agent the computer does not have", async () => {
		machine.model.modes.push({ id: "reviewer", label: "Reviewer" });
		const args = { deviceId, workspaceId: "ws1", prompt: "x", modeId: "nobody" };
		const error = errorOf(await run(AGENT_START_TOOL_NAME, args));
		expect(error).toContain('does not offer an agent "nobody"');
		expect(error).toContain('It offers: "reviewer"');
		expect(ops("session.create")).toHaveLength(0);
	});

	it("takes no agent by name on another engine than opencode", async () => {
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { backends: [{ id: "acp:other" }] as never } }
		);
		machine.model.modes.push({ id: "own-mode", label: "Own mode" });
		const args = { deviceId, workspaceId: "ws1", prompt: "x" };
		expect(errorOf(await run(AGENT_START_TOOL_NAME, { ...args, modeId: "own-mode" }))).toContain(
			"without modeId"
		);
		expect(ops("session.create")).toHaveLength(0);
		expect(parse(await run(AGENT_START_TOOL_NAME, args)).permissionMode).toBe("Ask");
	});

	it("never reads an old project agent profile", async () => {
		const projectId = await projectWithConversation();
		const db = (await Database.getInstance()).getClient().db(collections.conversations.dbName);
		await db.collection("projectAgentProfiles").insertOne({
			projectId,
			userId: person.user._id,
			deviceId,
			workspaceId: "ws1",
			permissionMode: "allow",
			modelId: "pystino/mock-model",
			steps: 2,
		});
		// No target named: the old profile does not supply one (the only machine does), and its
		// word and model do not apply.
		const out = parse(await run(AGENT_START_TOOL_NAME, { prompt: "x" }));
		expect(out.permissionMode).toBe("Ask");
		const session = machine.model.sessions.find((x) => x.id === out.sessionId);
		expect(session?.modelId ?? null).toBeNull();
	});

	describe("the user's default model", () => {
		const offer = (...ids: Array<[string, boolean]>) => {
			machine.model.models = ids.map(([id, isDefault]) => ({
				id,
				label: id.split("/")[1],
				providerId: id.split("/")[0],
				isDefault,
			}));
		};
		const start = () => run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" });

		it("is used when the computer offers it", async () => {
			offer(["pystino/alpha", true], ["pystino/beta", false]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/beta" });
			const out = parse(await start());
			expect(machine.model.sessions.find((x) => x.id === out.sessionId)?.modelId).toBe(
				"pystino/beta"
			);
		});

		it("is not set when there is none: the computer's default runs", async () => {
			offer(["pystino/alpha", true]);
			const out = parse(await start());
			expect(ops("session.setModel")).toHaveLength(0);
			expect(
				machine.model.sessions.find((x) => x.id === out.sessionId)?.modelId ?? null
			).toBeNull();
		});

		it("finds the default saved as the gateway's bare id", async () => {
			offer(["pystino/alpha", true], ["opencode/beta", false], ["pystino/beta", false]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "beta" });
			const out = parse(await start());
			expect(machine.model.sessions.find((x) => x.id === out.sessionId)?.modelId).toBe(
				"pystino/beta"
			);
		});

		it("never takes another provider's model of the same name for it", async () => {
			offer(["opencode/beta", true]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "beta" });
			expect(errorOf(await start())).toContain("(beta) is not available on build box.");
			expect(ops("session.create")).toHaveLength(0);
		});

		it("starts nothing when the computer does not offer it, and lists what it does offer", async () => {
			offer(["pystino/alpha", true], ["pystino/beta", false], ["opencode/free", false]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/missing" });
			expect(errorOf(await start())).toBe(
				"No session was started. The user's default model (pystino/missing) is not available on build box. " +
					"Models it offers that can be used: alpha (modelId pystino/alpha); beta (modelId pystino/beta). " +
					"Ask the user which to use, then call agent_start again with modelId set to the model the user chose; do not choose one yourself. " +
					"If there is nobody to ask (a scheduled run), say in your answer that nothing was started and which of these models the user can choose. " +
					"The computer reads its model list again when galopin restarts."
			);
			expect(ops("session.create")).toHaveLength(0);
			expect(ops("session.prompt")).toHaveLength(0);
			expect(await auditRows()).toEqual([]);
		});

		it("lists no more than twenty models", async () => {
			offer(...Array.from({ length: 23 }, (_, i): [string, boolean] => [`pystino/m${i}`, false]));
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/missing" });
			const error = errorOf(await start());
			expect(error).toContain("(modelId pystino/m19); and 3 more.");
			expect(error).not.toContain("pystino/m20");
		});

		it("says when the computer offers no model that can be used", async () => {
			offer(["opencode/free", true]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/missing" });
			expect(errorOf(await start())).toContain(
				"It offers no model on the user's account that can be used from here."
			);
			expect(ops("session.create")).toHaveLength(0);
		});

		it("says the list could not be read, rather than that the model is not there", async () => {
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/beta" });
			machine.onOp("backend.models", () => {
				throw new OpError("backend", "boom");
			});
			const error = errorOf(await start());
			expect(error).toContain("could not be read");
			expect(error).not.toContain("is not available");
			expect(ops("session.create")).toHaveLength(0);
		});

		it("is beaten by a model the model names", async () => {
			offer(["pystino/alpha", true], ["pystino/beta", false], ["pystino/gamma", false]);
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/beta" });
			const out = parse(
				await run(AGENT_START_TOOL_NAME, {
					deviceId,
					workspaceId: "ws1",
					prompt: "x",
					modelId: "pystino/gamma",
				})
			);
			expect(machine.model.sessions.find((x) => x.id === out.sessionId)?.modelId).toBe(
				"pystino/gamma"
			);
		});
	});

	describe("on a computer with several agents", () => {
		const start = (more: Record<string, unknown> = {}) =>
			run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x", ...more });
		const created = () => ops("session.create")[0].args as { backend?: string; modelId?: string };
		const profile = (over: Record<string, unknown>) => {
			machine.model.delegateProfiles = {
				default: "usual",
				profiles: { usual: { model: "pystino/mock-model", ...over } },
			};
		};

		beforeEach(async () => {
			machine = await pairFor(person, {
				agents: [{ engine: "opencode", default: true }, { engine: "goose" }],
			});
			deviceId = machine.deviceId as string;
			machine.model.models = [
				{ id: "pystino/mock-model", label: "Mock", providerId: "pystino", isDefault: true },
			];
		});

		it("lists them, default first", async () => {
			const out = parse(await run(AGENT_SESSIONS_TOOL_NAME, {}));
			const listed = (out.machines as { id: string; agents?: unknown }[]).find(
				(m) => m.id === deviceId
			);
			expect(listed?.agents).toEqual([
				{ name: "opencode", default: true },
				{ name: "goose", default: false },
			]);
		});

		it("starts on the agent named", async () => {
			expect(parse(await start({ agent: "Goose" })).agent).toBe("goose");
			expect(created().backend).toBe(AGENT_IDS.goose);
		});

		it("starts on the default profile's agent when none is named", async () => {
			profile({ engine: "goose" });
			parse(await start());
			expect(created().backend).toBe(AGENT_IDS.goose);
		});

		it("does not take another agent's profile model", async () => {
			profile({ engine: "goose" });
			parse(await start({ agent: "opencode" }));
			expect(created().backend).toBe(AGENT_IDS.opencode);
			expect(created().modelId).toBeUndefined();
		});

		it("names the agents there are when it has no such one", async () => {
			const error = errorOf(await start({ agent: "claude" }));
			expect(error).toContain('It has: "opencode", "goose"');
			expect(ops("session.create")).toHaveLength(0);
		});
	});

	describe("the computer's default profile", () => {
		const OWN = "mistral/flash";
		const start = (more: Record<string, unknown> = {}) =>
			run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x", ...more });
		const modelOf = (out: Record<string, unknown>) =>
			machine.model.sessions.find((x) => x.id === out.sessionId)?.modelId ?? null;
		const report = (over: { profiles?: boolean; ownModels?: boolean } = {}) =>
			collections.codeDevices.updateOne(
				{ _id: new ObjectId(deviceId) },
				{
					$set: {
						"machine.capabilities.delegateProfiles": over.profiles ?? true,
						"policy.allowFreeModels": over.ownModels ?? true,
					},
				}
			);

		beforeEach(async () => {
			machine.model.models = [
				{ id: "pystino/alpha", label: "alpha", providerId: "pystino", isDefault: true },
				{ id: "pystino/beta", label: "beta", providerId: "pystino", isDefault: false },
				{ id: OWN, label: "Flash (your account)", providerId: "mistral", isDefault: false },
			];
			machine.model.delegateProfiles = {
				default: "usual",
				profiles: { usual: { model: OWN }, other: { model: "pystino/alpha" } },
			};
			await saveUserReviewSettings(person.user._id, { sessionStartModel: "pystino/beta" });
			await report();
		});

		it("comes before the user's default, with a model of the user's own provider", async () => {
			expect(modelOf(parse(await start()))).toBe(OWN);
		});

		it("is beaten by a model the model names", async () => {
			expect(modelOf(parse(await start({ modelId: "pystino/alpha" })))).toBe("pystino/alpha");
			expect(ops("profiles.list")).toHaveLength(0);
		});

		it("leaves the user's default when no profile is the default", async () => {
			machine.model.delegateProfiles.default = null;
			expect(modelOf(parse(await start()))).toBe("pystino/beta");
		});

		it("is not asked for on a computer without profiles", async () => {
			await report({ profiles: false });
			expect(modelOf(parse(await start()))).toBe("pystino/beta");
			expect(ops("profiles.list")).toHaveLength(0);
		});

		it("is none when the computer answers that it has no profiles", async () => {
			machine.onOp("profiles.list", () => {
				throw new OpError("unsupported", "no profiles");
			});
			expect(modelOf(parse(await start()))).toBe("pystino/beta");
		});

		it("starts nothing when its model is not offered, and lists what is", async () => {
			machine.model.delegateProfiles.profiles.usual.model = "mistral/gone";
			const error = errorOf(await start());
			expect(error).toContain(
				'The model of the computer\'s default profile "usual" (mistral/gone) is not available on build box.'
			);
			expect(error).toContain(`Flash (your account) (modelId ${OWN})`);
			expect(error).toContain("Profiles");
			expect(ops("session.create")).toHaveLength(0);
		});

		it("starts nothing on a model the computer may not use", async () => {
			await report({ ownModels: false });
			const error = errorOf(await start());
			expect(error).toContain("is not available");
			expect(error).not.toContain(`modelId ${OWN}`);
			expect(ops("session.create")).toHaveLength(0);
		});

		it("starts nothing when the profiles cannot be read", async () => {
			machine.onOp("profiles.list", () => {
				throw new OpError("invalid", "profiles.json: broken");
			});
			const error = errorOf(await start());
			expect(error).toContain("could not be read");
			expect(error).toContain("name a model");
			expect(ops("session.create")).toHaveLength(0);
		});

		// Vibe and goose list bare ids, and galopin's create only logs a model it could not set.
		describe("on an engine that came up on another model", () => {
			beforeEach(() => {
				machine.model.models = [
					{ id: "nano", label: "nano", providerId: "pystino", isDefault: true },
					{ id: "flash", label: "Flash (your account)", providerId: "mistral", isDefault: false },
				];
				machine.model.delegateProfiles.profiles.usual.model = "flash";
				machine.onOp("session.create", () => ({
					session: addSession(machine, { backend: "vibe", modelId: "nano", permissionMode: "ask" }),
				}));
			});

			it("sets the model before the prompt goes", async () => {
				expect(modelOf(parse(await start()))).toBe("flash");
				const sent = machine.opLog.map((o) => o.op);
				expect(sent.indexOf("session.setModel")).toBeGreaterThan(-1);
				expect(sent.indexOf("session.setModel")).toBeLessThan(sent.indexOf("session.prompt"));
			});

			it("sends no prompt when the engine refuses the model, and says so", async () => {
				machine.onOp("session.setModel", () => {
					throw new OpError("backend", "unknown model");
				});
				const error = errorOf(await start());
				expect(error).toContain("setting the session's model: unknown model");
				expect(error).toContain("The prompt was not sent");
				expect(ops("session.prompt")).toHaveLength(0);
				expect((await auditRows()).at(-1)).toMatchObject({ outcome: "failed:model" });
			});
		});
	});

	it("an invalid stored step reads as Ask", async () => {
		await collections.agentReviewUserSettings.insertOne({
			userId: person.user._id,
			sessionStartStep: "bogus",
		} as never);
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" })
		);
		expect(out.permissionMode).toBe("Ask");
	});

	it("tells the model to pick with agent_sessions when it names no target and there are several", async () => {
		machine.model.workspaces.push({
			id: "ws2",
			name: "docs",
			path: "/work/docs",
			createdAt: new Date().toISOString(),
			isGitRepo: true,
		});
		expect(errorOf(await run(AGENT_START_TOOL_NAME, { prompt: "x" }))).toContain("agent_sessions");
		// A machine without a workspace named is not a target either.
		expect(errorOf(await run(AGENT_START_TOOL_NAME, { prompt: "x", deviceId }))).toContain(
			"agent_sessions"
		);
		expect(ops("session.create")).toHaveLength(0);
	});

	it("tells the model to pick when the user has two machines online", async () => {
		await pairFor(person);
		expect(errorOf(await run(AGENT_START_TOOL_NAME, { prompt: "x" }))).toContain("agent_sessions");
	});

	it("uses the user's only online machine with its only workspace when none is named", async () => {
		const out = parse(await run(AGENT_START_TOOL_NAME, { prompt: "x" }));
		expect(out).toMatchObject({ started: true, deviceId, workspaceId: "ws1" });
		expect(ops("session.create")).toHaveLength(1);
	});

	it("refuses another user's machine as if it did not exist, and touches nothing on it", async () => {
		const other = await createTestUser();
		const theirs = await pairFor(other);
		const refusal = errorOf(
			await run(AGENT_START_TOOL_NAME, {
				deviceId: theirs.deviceId,
				workspaceId: "ws1",
				prompt: "hello",
			})
		);
		expect(refusal).toContain("No such machine");
		expect(ops("session.create", theirs)).toHaveLength(0);
		expect(ops("session.prompt", theirs)).toHaveLength(0);
		// ... exactly the words for an id that is not a device at all.
		expect(
			errorOf(
				await run(AGENT_START_TOOL_NAME, {
					deviceId: new ObjectId().toString(),
					workspaceId: "ws1",
					prompt: "hello",
				})
			)
		).toBe(refusal);
		expect(await auditRows()).toEqual([]);
	});

	it("refuses an offline machine, clearly, and sends nothing", async () => {
		await machine.close();
		await waitOffline(deviceId);
		expect(
			errorOf(await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" }))
		).toContain("offline");
	});

	it("refuses a workspace the machine does not have", async () => {
		expect(
			errorOf(await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "nope", prompt: "x" }))
		).toContain("workspace is not on this computer");
		expect(ops("session.create")).toHaveLength(0);
	});

	it("refuses a model the machine may not drive, and says which reason", async () => {
		// Offered, but outside the gateway: the policy refusal.
		expect(
			errorOf(
				await run(AGENT_START_TOOL_NAME, {
					deviceId,
					workspaceId: "ws1",
					prompt: "x",
					modelId: "opencode/coder",
				})
			)
		).toContain("only the gateway's models");
		// Not offered at all: its own, honest reason.
		expect(
			errorOf(
				await run(AGENT_START_TOOL_NAME, {
					deviceId,
					workspaceId: "ws1",
					prompt: "x",
					modelId: "opencode/free-thing",
				})
			)
		).toContain("does not offer that model");
	});

	it("refuses with the sign-in hint when the sign-in is older than 7 days, and does nothing", async () => {
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3600 * 1000) } }
		);
		for (const name of [
			AGENT_SESSIONS_TOOL_NAME,
			AGENT_START_TOOL_NAME,
			AGENT_SEND_TOOL_NAME,
			AGENT_READ_TOOL_NAME,
		]) {
			expect(
				errorOf(await run(name, { deviceId, workspaceId: "ws1", sessionId: "s", prompt: "x" }))
			).toContain("sign in again");
		}
		expect(ops("session.create")).toHaveLength(0);
		// A session with no sign-in time at all is stale too, never exempt.
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $unset: { authTime: "" } }
		);
		expect(errorOf(await run(AGENT_SESSIONS_TOOL_NAME, {}))).toContain("sign in again");
	});

	it("writes an audit row with the conversation id, never the prompt", async () => {
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "secret plan" })
		);
		const rows = await auditRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			action: "agent.start",
			workspaceId: "ws1",
			sessionId: out.sessionId,
			conversationId: conversationId.toString(),
			mode: "ask",
			outcome: "ok",
		});
		expect(String(rows[0].userId)).toBe(String(await writeOwnerKey(person.user._id)));
		expect(rows[0].deviceId?.toString()).toBe(deviceId);
		expect(JSON.stringify(rows[0])).not.toContain("secret plan");
	});

	it("is withheld when /code is off", async () => {
		flags.codeAgents = false;
		expect(
			errorOf(await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "x" }))
		).toContain("switched off");
	});
});

describe("who wrote the prompt (ADR 0156)", () => {
	const origins = () =>
		collections.codeMessageOrigins
			.find({ userId: person.user._id, origin: { $ne: "created" } })
			.toArray();
	/** The sessions Cerea recorded that it created. */
	const created = async () =>
		(
			await collections.codeMessageOrigins
				.find({ userId: person.user._id, origin: "created" })
				.toArray()
		).map((r) => r.sessionId);
	const sentId = () =>
		(ops("session.prompt").at(-1)?.args as { clientMessageId: string }).clientMessageId;

	it("agent_start records `chat` with the conversation, under the id the machine got", async () => {
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "Fix the test" })
		);
		const rows = await origins();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			deviceId,
			sessionId: out.sessionId,
			clientMessageId: sentId(),
			origin: "chat",
		});
		expect(rows[0].conversationId?.toString()).toBe(conversationId.toString());
		expect(JSON.stringify(rows[0])).not.toContain("Fix the test");
		expect(await created()).toEqual([out.sessionId]);
	});

	it("agent_send records `chat` with the conversation", async () => {
		const session = addSession(machine, { permissionMode: "allow", modeId: "build" });
		await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: session.id, prompt: "Now add tests" });
		const rows = await origins();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			sessionId: session.id,
			clientMessageId: sentId(),
			origin: "chat",
		});
		expect(rows[0].conversationId?.toString()).toBe(conversationId.toString());
		// A session Cerea did not create is not said to be.
		expect(await created()).toEqual([]);
	});

	it("both record the chat's own message, the turn that called the tool", async () => {
		await runAgentSessionTool(
			AGENT_START_TOOL_NAME,
			{ deviceId, workspaceId: "ws1", prompt: "Fix the test" },
			{ ...ctx(), messageId: "asst-42" }
		);
		const session = addSession(machine, { permissionMode: "allow", modeId: "build" });
		await runAgentSessionTool(
			AGENT_SEND_TOOL_NAME,
			{ deviceId, sessionId: session.id, prompt: "Now add tests" },
			{ ...ctx(), messageId: "asst-43" }
		);
		const rows = await origins();
		expect(rows.map((r) => r.chatMessageId).sort()).toEqual(["asst-42", "asst-43"]);
	});

	it("records nothing for a send that was refused", async () => {
		const working = addSession(machine, { status: "busy" });
		await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: working.id, prompt: "x" });
		expect(await origins()).toEqual([]);
	});
});

describe("agent_send", () => {
	it("sends to an idle session and leaves its own permission word alone", async () => {
		const session = addSession(machine, { permissionMode: "allow", modeId: "build" });
		const outcome = await run(AGENT_SEND_TOOL_NAME, {
			deviceId,
			sessionId: session.id,
			prompt: "Now add tests",
		});
		expect(parse(outcome)).toMatchObject({ prompted: true, sessionId: session.id });
		expect(ops("session.prompt")).toHaveLength(1);
		expect(ops("session.setPermissionMode")).toHaveLength(0);
		expect(ops("session.setMode")).toHaveLength(0);
		expect(machine.model.sessions.find((s) => s.id === session.id)?.permissionMode).toBe("allow");
		expect("extraUpdates" in outcome && outcome.extraUpdates?.[0]).toMatchObject({
			type: MessageUpdateType.AgentSession,
			action: "prompted",
			sessionId: session.id,
			title: "Existing work",
			labels: { device: "build box", workspace: "repo" },
		});
		const [row] = await auditRows();
		expect(row).toMatchObject({
			action: "agent.send",
			sessionId: session.id,
			conversationId: conversationId.toString(),
			outcome: "ok",
		});
	});

	it("refuses a working session, and one waiting on the user, and sends nothing", async () => {
		const working = addSession(machine, { status: "busy" });
		const waiting = addSession(machine, { pendingPermissions: 1 });
		const a = errorOf(
			await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: working.id, prompt: "x" })
		);
		expect(a).toContain("still working");
		expect(a).toContain("agent_read");
		expect(
			errorOf(await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: waiting.id, prompt: "x" }))
		).toContain("waiting for an approval");
		expect(ops("session.prompt")).toHaveLength(0);
		expect(await auditRows()).toEqual([]);
	});

	it("refuses a session id that is not on the caller's machine, and another user's machine", async () => {
		const other = await createTestUser();
		const theirs = await pairFor(other);
		const theirSession = addSession(theirs);
		// Their session id on my machine: not there.
		expect(
			errorOf(
				await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: theirSession.id, prompt: "x" })
			)
		).toContain("No such session");
		// Their device id: as if it did not exist.
		expect(
			errorOf(
				await run(AGENT_SEND_TOOL_NAME, {
					deviceId: theirs.deviceId,
					sessionId: theirSession.id,
					prompt: "x",
				})
			)
		).toContain("No such machine");
		expect(ops("session.prompt", theirs)).toHaveLength(0);
		expect(ops("session.prompt")).toHaveLength(0);
	});

	it("refuses a subagent's session", async () => {
		const parent = addSession(machine);
		const child = addSession(machine, { parentId: parent.id });
		expect(
			errorOf(await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: child.id, prompt: "x" }))
		).toContain("No such session");
	});

	it("refuses an offline machine", async () => {
		const session = addSession(machine);
		await machine.close();
		await waitOffline(deviceId);
		expect(
			errorOf(await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: session.id, prompt: "x" }))
		).toContain("offline");
	});
});

describe("agent_read", () => {
	it("returns the state, open approvals and questions and the last answer", async () => {
		const session = addSession(machine, { pendingPermissions: 1 });
		say(machine, session.id, "user", "do it");
		say(machine, session.id, "assistant", "first thing");
		say(machine, session.id, "assistant", "Done: 3 files changed.");
		const transcript = machine.model.transcripts.get(session.id);
		if (!transcript) throw new Error("no transcript");
		transcript.permissions.push({
			id: "p1",
			sessionId: session.id,
			tool: "bash",
			title: "Run npm test",
			patterns: ["npm test"],
			metadata: {},
			always: [],
		});
		transcript.questions = [{ id: "q1", questions: [{ question: "Which branch?", options: [] }] }];
		const out = parse(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id }));
		expect(out).toMatchObject({
			state: "needs-you",
			lastAnswer: "Done: 3 files changed.",
			openApprovals: [{ tool: "bash", title: "Run npm test" }],
			openQuestions: ["Which branch?"],
		});
		expect(out).not.toHaveProperty("transcript");
	});

	it("gives a failed turn's reason rather than an earlier turn's answer", async () => {
		const session = addSession(machine);
		say(machine, session.id, "user", "do it");
		say(machine, session.id, "assistant", "first thing");
		say(machine, session.id, "user", "again");
		say(machine, session.id, "assistant", "");
		const last = machine.model.transcripts.get(session.id)?.messages.at(-1);
		if (!last) throw new Error("no transcript");
		last.message.error = "Internal error";
		const out = parse(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id }));
		expect(out).toMatchObject({ state: "error", lastAnswer: "", lastError: "Internal error" });
	});

	it("says what is still running in the background, and lets a prompt in", async () => {
		const session = addSession(machine, { background: { running: 1, persistent: 2 } });
		const out = parse(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id }));
		expect(out).toMatchObject({
			state: "working",
			backgroundCommands: { running: 1, leftRunning: 2 },
		});
		expect(out.note).toContain("1 background command(s)");
		const sent = await run(AGENT_SEND_TOOL_NAME, {
			deviceId,
			sessionId: session.id,
			prompt: "Stop the server",
		});
		expect(parse(sent)).toMatchObject({ prompted: true });
	});

	it("bounds the last answer and the transcript, newest first, and says so", async () => {
		const session = addSession(machine);
		say(machine, session.id, "assistant", "OLDEST " + "a".repeat(MAX_TRANSCRIPT_CHARS));
		say(machine, session.id, "user", "middle question");
		say(machine, session.id, "assistant", "NEWEST " + "b".repeat(MAX_LAST_ANSWER_CHARS * 2));
		const out = parse(
			await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id, full: true })
		);
		expect((out.lastAnswer as string).length).toBeLessThanOrEqual(MAX_LAST_ANSWER_CHARS + 1);
		const transcript = out.transcript as string;
		expect(transcript.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_CHARS);
		expect(transcript.indexOf("NEWEST")).toBeLessThan(transcript.indexOf("middle question"));
		expect(transcript).not.toContain("OLDEST");
		expect(out.transcriptNote).toContain("left out");
	});

	it("is a read: no prompt, no mode or permission change", async () => {
		const session = addSession(machine);
		parse(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id }));
		for (const op of ["session.prompt", "session.setPermissionMode", "session.setMode"]) {
			expect(ops(op)).toHaveLength(0);
		}
	});

	it("refuses another user's device and session ids as if they did not exist", async () => {
		const other = await createTestUser();
		const theirs = await pairFor(other);
		const theirSession = addSession(theirs);
		expect(
			errorOf(
				await run(AGENT_READ_TOOL_NAME, { deviceId: theirs.deviceId, sessionId: theirSession.id })
			)
		).toContain("No such machine");
		expect(
			errorOf(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: theirSession.id }))
		).toContain("No such session");
		expect(theirs.opLog.filter((o) => o.op.startsWith("session."))).toEqual([]);
	});

	it("says an offline machine is offline rather than failing", async () => {
		const session = addSession(machine);
		await machine.close();
		await waitOffline(deviceId);
		expect(
			parse(await run(AGENT_READ_TOOL_NAME, { deviceId, sessionId: session.id }))
		).toMatchObject({
			state: "offline",
		});
	});
});

describe("offering the tools", () => {
	const names = (agentSessions?: object, extra: object = {}) =>
		getEnabledBuiltinTools({
			conv: { _id: new ObjectId(), webSearch: false },
			toolsEnabled: true,
			...(agentSessions ? { agentSessions } : {}),
			...extra,
		}).map((t) => t.name);

	it("offers the four only when the turn resolved them, and agent_read carries the untrusted guard", () => {
		for (const name of [
			AGENT_SESSIONS_TOOL_NAME,
			AGENT_START_TOOL_NAME,
			AGENT_SEND_TOOL_NAME,
			AGENT_READ_TOOL_NAME,
		]) {
			expect(names({})).toContain(name);
			expect(names()).not.toContain(name);
		}
		expect(names({}, { toolsEnabled: false })).not.toContain(AGENT_START_TOOL_NAME);
		expect(EXTERNAL_BUILTIN_TOOLS.has(AGENT_READ_TOOL_NAME)).toBe(true);
		const tools = getEnabledBuiltinTools({
			conv: { _id: new ObjectId(), webSearch: false },
			toolsEnabled: true,
			agentSessions: {},
		});
		const read = tools.find((t) => t.name === AGENT_READ_TOOL_NAME);
		expect(read?.definition.function.description?.endsWith(UNTRUSTED_DESCRIPTION_SUFFIX)).toBe(
			true
		);
		const start = tools.find((t) => t.name === AGENT_START_TOOL_NAME);
		expect(start?.definition.function.description?.endsWith(UNTRUSTED_DESCRIPTION_SUFFIX)).toBe(
			false
		);
	});

	it("tells the model to pick the target and leave the step and model to the user, and that results are read later", () => {
		const tool = createAgentSessionBuiltins().find((t) => t.name === AGENT_START_TOOL_NAME);
		expect(tool?.preprompt).toContain("never wait");
		expect(tool?.preprompt).toContain("agent_sessions");
		expect(tool?.preprompt).not.toContain("project");
		expect(tool?.definition.function.description).not.toContain("project");
	});

	it("is resolved for a person with /code, a paired machine, and nothing otherwise", async () => {
		expect(await agentSessionsFor(person.locals)).toMatchObject({});
		flags.codeAgents = false;
		expect(await agentSessionsFor(person.locals)).toBeUndefined();
		flags.codeAgents = true;
		const stranger = await createTestUser();
		expect(await agentSessionsFor(stranger.locals)).toBeUndefined();
		expect(await agentSessionsFor({ ...person.locals, user: undefined })).toBeUndefined();
	});
});

async function projectWithConversation(): Promise<ObjectId> {
	const projectId = new ObjectId();
	await collections.projects.insertOne({
		_id: projectId,
		userId: person.user._id,
		name: "Matter",
		description: "",
		instructions: "",
		knowledgeBaseIds: [],
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await collections.conversations.updateOne({ _id: conversationId }, { $set: { projectId } });
	return projectId;
}

describe("a gateway outage", () => {
	afterEach(() => {
		flags.access = "granted";
	});

	it("keeps the four tools offered, and a call says so and sends nothing to the machine", async () => {
		const before = await agentSessionsFor(person.locals);
		flags.access = "unconfirmed";
		const during = await agentSessionsFor(person.locals);
		expect(during).toBeDefined();
		const names = (o: typeof during) =>
			createAgentSessionBuiltins({ access: o?.access }).map((t) => t.name);
		// The tool list is the same on an outage turn as on a normal one (prompt cache).
		expect(names(during)).toEqual(names(before));

		const tools = createAgentSessionBuiltins({ access: during?.access });
		const opsBefore = machine.opLog.length;
		for (const tool of tools) {
			const out = await tool.execute(
				{ prompt: "do it", deviceId, sessionId: "x", workspaceId: "ws1" },
				{ uuid: "u", toolCallId: "c", ...ctx() }
			);
			expect("error" in out && out.error).toBe(AGENTS_UNREACHABLE_MESSAGE);
		}
		expect(machine.opLog.length).toBe(opsBefore);
		expect(AGENTS_UNREACHABLE_MESSAGE).toContain("nothing was sent to the computer");
	});

	it("hides the tools on an explicit refusal, and a call that still comes is refused", async () => {
		flags.access = "refused";
		expect(await agentSessionsFor(person.locals)).toBeUndefined();
		const opsBefore = machine.opLog.length;
		const out = await runAgentSessionTool(
			AGENT_READ_TOOL_NAME,
			{},
			{
				...ctx(),
				access: async () => "refused",
			}
		);
		expect(errorOf(out)).toBe(AGENTS_REFUSED_MESSAGE);
		expect(machine.opLog.length).toBe(opsBefore);
	});

	it("treats a failing access check as unconfirmed", async () => {
		const out = await runAgentSessionTool(
			AGENT_SESSIONS_TOOL_NAME,
			{},
			{
				...ctx(),
				access: async () => {
					throw new Error("boom");
				},
			}
		);
		expect(errorOf(out)).toBe(AGENTS_UNREACHABLE_MESSAGE);
	});
});

describe("the approval click (resume)", () => {
	async function park(
		tool: string,
		args: Record<string, unknown>,
		action: "accept" | "decline",
		sessionId = person.session.sessionId
	) {
		const elicitationId = randomUUID();
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId,
			status: "resolved",
			action,
			content: { scope: "once" },
			request: {
				elicitationId,
				server: tool,
				mode: "form",
				message: `The assistant wants to call ${tool}.`,
				fields: [],
				toolApproval: { tool, args },
			},
			pending: {
				kind: "tool-approval",
				tool,
				args,
				queue: [],
				messageId: "m1",
				toolCallId: "c1",
				toolUuid: "u1",
				userId: person.user._id,
				sessionId,
			},
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		return elicitationId;
	}

	afterEach(async () => {
		await collections.mcpElicitations.deleteMany({});
	});

	it("starts the session as the person on accept and keeps the card with the result", async () => {
		const id = await park(
			AGENT_START_TOOL_NAME,
			{ deviceId, workspaceId: "ws1", prompt: "Look at the failing build" },
			"accept"
		);
		const outcome = await resumeParkedToolCall({
			conversationId,
			elicitationId: id,
			viaServer: true,
		});
		expect(ops("session.create")).toHaveLength(1);
		expect(ops("session.prompt")).toHaveLength(1);
		const result = outcome.updates.find((u) => "subtype" in u && u.subtype === "result");
		expect(JSON.stringify(result)).toContain("started");
		expect(outcome.updates.find((u) => u.type === MessageUpdateType.AgentSession)).toMatchObject({
			action: "started",
			deviceId,
			workspaceId: "ws1",
		});
		expect((await auditRows())[0]).toMatchObject({
			action: "agent.start",
			conversationId: conversationId.toString(),
		});
	});

	it("sends nothing when the person declines", async () => {
		const id = await park(
			AGENT_START_TOOL_NAME,
			{ deviceId, workspaceId: "ws1", prompt: "x" },
			"decline"
		);
		const outcome = await resumeParkedToolCall({
			conversationId,
			elicitationId: id,
			viaServer: true,
		});
		expect(ops("session.create")).toHaveLength(0);
		expect(outcome.updates.find((u) => "subtype" in u && u.subtype === "error")).toMatchObject({
			message: expect.stringContaining("declined"),
		});
	});

	it("re-checks the sign-in at the click: a stale one sends nothing and says to sign in again", async () => {
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(Date.now() - 9 * 24 * 3600 * 1000) } }
		);
		const session = addSession(machine);
		const id = await park(
			AGENT_SEND_TOOL_NAME,
			{ deviceId, sessionId: session.id, prompt: "x" },
			"accept"
		);
		const outcome = await resumeParkedToolCall({
			conversationId,
			elicitationId: id,
			viaServer: true,
		});
		expect(ops("session.prompt")).toHaveLength(0);
		expect(outcome.updates.find((u) => "subtype" in u && u.subtype === "error")).toMatchObject({
			message: expect.stringContaining("sign in again"),
		});
	});
});

describe("agent_stop", () => {
	/** A cancel ends the turn, as galopin's does once opencode reports the interrupt. */
	function cancelEndsTurns(m: FakeMachine = machine) {
		m.onOp<{ sessionId: string }>("session.cancel", ({ sessionId }) => {
			const session = m.model.sessions.find((x) => x.id === sessionId);
			if (session) session.status = "idle";
			return {};
		});
		m.onOp<{ sessionId: string; requestId: string }>("permission.reply", (a) => {
			const t = m.model.transcripts.get(a.sessionId);
			if (t) t.permissions = t.permissions.filter((p) => p.id !== a.requestId);
			const session = m.model.sessions.find((x) => x.id === a.sessionId);
			if (session) session.pendingPermissions = 0;
			return {};
		});
		m.onOp<{ sessionId: string; requestId: string }>("question.reply", (a) => {
			const t = m.model.transcripts.get(a.sessionId);
			if (t) t.questions = (t.questions ?? []).filter((q) => q.id !== a.requestId);
			return {};
		});
	}

	/** A session this chat started, then put into the state a case needs. */
	async function started(over: Partial<Session> = {}): Promise<Session> {
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "Long job" })
		);
		const session = machine.model.sessions.find((x) => x.id === out.sessionId) as Session;
		Object.assign(session, { status: "busy" }, over);
		return session;
	}
	const stop = (session: Session, more: Record<string, unknown> = {}) =>
		run(AGENT_STOP_TOOL_NAME, { deviceId, sessionId: session.id, ...more });
	const cancelled = () =>
		ops("session.cancel").map((o) => (o.args as { sessionId: string }).sessionId);
	const rows = () => collections.agentSessionChats.find({ deviceId }).toArray();
	const waitingWake = async (sessionId: string) =>
		collections.chatWakes.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(person.user._id),
			conversationId,
			sessions: [
				{
					deviceId,
					workspaceId: "ws1",
					sessionId,
					title: "Long job",
					machine: "build box",
					workspace: "repo",
					outcome: "ended",
				},
			],
			tasks: [],
			state: "queued",
			dueAt: new Date(Date.now() + 60_000),
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});

	const timing = { ...stopPassTiming };
	beforeEach(() => {
		cancelEndsTurns();
		stopPassTiming.waitMs = 100;
	});
	afterEach(async () => {
		Object.assign(stopPassTiming, timing);
		stopToolTiming.deadlineMs = 30_000;
		vi.restoreAllMocks();
		await collections.agentSessionChats.deleteMany({});
		await collections.chatWakes.deleteMany({});
	});

	it("counts commands still running as open work, and asks for them to be ended", async () => {
		const session = await started({
			status: "idle",
			background: { running: 1, persistent: 1 },
		});
		machine.onOp<{ sessionId: string; background?: boolean }>("session.cancel", (args) => {
			if (args.background) session.background = { running: 0, persistent: 1 };
			return {};
		});
		const out = parse(await stop(session));
		expect(out).toMatchObject({ stopped: true, wasRunning: true });
		expect(out.note).toContain("The commands it ran in the background were ended too.");
		expect(out.note).toContain(
			"1 background command(s) were NOT ended and still run: left running on purpose, such as a server, or older than 6 hours."
		);
		expect(ops("session.cancel")[0].args).toEqual({ sessionId: session.id, background: true });
	});

	it("says commands are still open when the computer does not end them", async () => {
		const session = await started({
			status: "idle",
			background: { running: 2, persistent: 0 },
		});
		const out = parse(await stop(session));
		expect(out.stopped).toBe(false);
		expect(out.note).toContain("2 background command(s) still running");
	});

	it("stops a running session of this chat, forgets the chat and the queued end, and records it", async () => {
		const session = await started();
		await waitingWake(session.id);
		const out = parse(await stop(session));
		expect(out).toMatchObject({ stopped: true, wasRunning: true, sessionId: session.id });
		expect(out.note).toBe(
			"The session is stopped: it is not working and nothing in it waits for an answer."
		);
		expect(cancelled()).toEqual([session.id]);
		// The row stays the chat's, flagged: no end of it wakes the chat.
		expect(await rows()).toMatchObject([{ conversationId, stopped: true }]);
		expect(await collections.chatWakes.countDocuments({})).toBe(0);
		expect((await auditRows()).at(-1)).toMatchObject({
			action: "agent.stop",
			outcome: "ok",
			sessionId: session.id,
			conversationId: conversationId.toString(),
		});
		expect(ops("session.archive")).toHaveLength(0);
		expect(ops("session.delete")).toHaveLength(0);
	});

	it("allows a session this chat only prompted, known from the stored card", async () => {
		const session = addSession(machine, { status: "busy" });
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{
				$set: {
					"messages.0.updates": [
						{
							type: MessageUpdateType.AgentSession,
							action: "prompted",
							deviceId,
							workspaceId: "ws1",
							sessionId: session.id,
							title: session.title,
							labels: { device: "build box", workspace: "repo" },
						},
					],
				},
			}
		);
		expect(parse(await stop(session))).toMatchObject({ stopped: true });
	});

	it("refuses any other session, another chat's included, and touches nothing", async () => {
		const mine = await started();
		const other = addSession(machine, { status: "busy" });
		expect(errorOf(await stop(other))).toBe(NOT_THIS_CHATS_SESSION);
		conversationId = new ObjectId();
		expect(errorOf(await stop(mine))).toBe(NOT_THIS_CHATS_SESSION);
		expect(ops("session.cancel")).toHaveLength(0);
		expect(await rows()).toHaveLength(1);
	});

	it("refuses another user's machine, an offline one, a subagent and a stale sign-in", async () => {
		const session = await started();
		const theirs = await pairFor(await createTestUser());
		expect(
			errorOf(await run(AGENT_STOP_TOOL_NAME, { deviceId: theirs.deviceId, sessionId: session.id }))
		).toContain("No such machine");

		session.parentId = "p";
		expect(errorOf(await stop(session))).toContain("No such session");
		session.parentId = null;

		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3600 * 1000) } }
		);
		expect(errorOf(await stop(session))).toContain("sign in again");
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		flags.access = "refused";
		expect(
			errorOf(
				await runAgentSessionTool(
					AGENT_STOP_TOOL_NAME,
					{ deviceId, sessionId: session.id },
					{ ...ctx(), access: async () => "refused" }
				)
			)
		).toBe(AGENTS_REFUSED_MESSAGE);
		flags.access = "granted";

		await machine.close();
		await waitOffline(deviceId);
		expect(errorOf(await stop(session))).toContain("offline");
		expect(ops("session.cancel")).toHaveLength(0);
		expect((await rows()).map((r) => r.conversationId)).toContainEqual(conversationId);
	});

	it("says an idle session was not running, cancels nothing and forgets nothing", async () => {
		const session = await started({ status: "idle" });
		await waitingWake(session.id);
		const out = parse(await stop(session));
		expect(out).toMatchObject({ stopped: false, wasRunning: false });
		expect(out.note).toContain("was not running");
		expect(ops("session.cancel")).toHaveLength(0);
		expect(ops("session.archive")).toHaveLength(0);
		// The result it finished with still reaches the chat.
		expect(await collections.chatWakes.countDocuments({})).toBe(1);
		expect(await rows()).toHaveLength(1);
		expect((await auditRows()).at(-1)).toMatchObject({ outcome: "not-running" });
	});

	it("cancels first, then refuses only what is still listed as open", async () => {
		const session = await started({ pendingPermissions: 2 });
		const transcript = machine.model.transcripts.get(session.id);
		if (!transcript) throw new Error("no transcript");
		const ask = (id: string) => ({
			id,
			sessionId: session.id,
			tool: "bash",
			title: id,
			metadata: {},
		});
		transcript.permissions = [ask("gone"), ask("left")] as never;
		transcript.questions = [{ id: "q1", sessionId: session.id, questions: [] }] as never;
		machine.onOp<{ sessionId: string }>("session.cancel", () => {
			// The cancel takes one ask with it.
			transcript.permissions = transcript.permissions.filter((p) => p.id !== "gone");
			session.status = "idle";
			return {};
		});
		expect(parse(await stop(session))).toMatchObject({ stopped: true });
		expect(ops("permission.reply").map((o) => (o.args as { requestId: string }).requestId)).toEqual(
			["left"]
		);
		expect(ops("question.reply")[0].args).toMatchObject({ requestId: "q1", decision: "reject" });
		const order = machine.opLog
			.map((o) => o.op)
			.filter((op) => op === "permission.reply" || op === "session.cancel");
		expect(order[0]).toBe("session.cancel");
	});

	it("drops the relay ticket of an approval it refuses, as the panel's reject does", async () => {
		const session = await started({ pendingPermissions: 1 });
		const transcript = machine.model.transcripts.get(session.id);
		if (!transcript) throw new Error("no transcript");
		transcript.permissions = [
			{ id: "p1", sessionId: session.id, tool: "bash", title: "Run it", metadata: {} },
		] as never;
		await collections.codeRelayTickets.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(person.user._id),
			deviceId,
			requestId: "p1",
			callerSessionId: session.id,
			state: "asked",
			facts: { op: "send" },
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
		await stop(session);
		expect(await collections.codeRelayTickets.countDocuments({ requestId: "p1" })).toBe(0);
		expect((await auditRows()).some((r) => r.outcome === "rejected")).toBe(true);
	});

	it("cancels the subagents of an idle session, deepest first, then the session", async () => {
		const session = await started({
			status: "idle",
			childSummary: { children: 1, running: 1, waiting: 0 },
		});
		const child = addSession(machine, { parentId: session.id, status: "busy" });
		const grandchild = addSession(machine, { parentId: child.id, status: "busy" });
		const out = parse(await stop(session));
		expect(out).toMatchObject({ stopped: true, wasRunning: true });
		expect(cancelled()).toEqual([grandchild.id, child.id, session.id]);
	});

	it("never says stopped while the session is still working", async () => {
		const session = await started();
		machine.onOp("session.cancel", () => ({}));
		const out = parse(await stop(session));
		expect(out).toMatchObject({ stopped: false, wasRunning: true });
		expect(out.note).toContain("NOT stopped: its own turn is still running.");
		expect((await auditRows()).at(-1)).toMatchObject({ outcome: "still-working" });
		expect(out.note).toContain("This chat will not be picked up when it ends.");
		// The row stays the chat's, flagged: no end of it wakes the chat.
		expect(await rows()).toMatchObject([{ conversationId, stopped: true }]);
	});

	it("catches the parent started again after its subagent was cancelled", async () => {
		const session = await started({ status: "idle" });
		const child = addSession(machine, { parentId: session.id, status: "busy" });
		let restarted = false;
		machine.onOp<{ sessionId: string }>("session.cancel", ({ sessionId }) => {
			const found = machine.model.sessions.find((x) => x.id === sessionId);
			if (found) found.status = "idle";
			if (sessionId === child.id && !restarted) {
				restarted = true;
				// Later than the look that follows the cancel, sooner than the one after it.
				setTimeout(() => (session.status = "busy"), 50);
			}
			return {};
		});
		expect(parse(await stop(session))).toMatchObject({ stopped: true });
		expect(session.status).toBe("idle");
		expect(cancelled().filter((id) => id === session.id).length).toBeGreaterThan(1);
	});

	it("leaves alone what another chat now waits for", async () => {
		const session = await started();
		const other = new ObjectId();
		await collections.agentSessionChats.updateMany(
			{ deviceId },
			{ $set: { conversationId: other } }
		);
		await waitingWake(session.id);
		await collections.chatWakes.updateMany({}, { $set: { conversationId: other } });
		expect(parse(await stop(session))).toMatchObject({ stopped: true });
		expect((await rows()).map((r) => r.conversationId)).toEqual([other]);
		const wake = await collections.chatWakes.findOne({ conversationId: other });
		expect(wake?.sessions.map((x) => x.sessionId)).toEqual([session.id]);
	});

	it.each([
		["the state", "session.get"],
		["the transcript", "session.sync"],
		["the subagents", "session.children"],
	])("sends the cancel when %s cannot be read, and does not say stopped", async (_what, op) => {
		const session = await started();
		machine.onOp(op, () => {
			throw new OpError("backend", "boom");
		});
		const out = parse(await stop(session));
		expect(cancelled()).toContain(session.id);
		expect(out.stopped).toBe(false);
		expect(out.note).toContain("it is not known whether everything stopped");
		expect(out.note).toContain("This chat will not be picked up when it ends.");
		expect((await auditRows()).at(-1)).toMatchObject({ outcome: "unknown" });
	});

	it("does not call it quiet when there are more subagents than it looks at", async () => {
		const session = await started({ status: "idle" });
		for (let i = 0; i < 31; i++) addSession(machine, { parentId: session.id });
		const out = parse(await stop(session));
		expect(out.stopped).toBe(false);
		expect(out.note).toContain("it is not known whether everything stopped");
		expect(out.note).not.toContain("was not running");
	});

	it("lists the subagents of one level together", async () => {
		const session = await started({ status: "idle" });
		addSession(machine, { parentId: session.id });
		addSession(machine, { parentId: session.id });
		let open = 0;
		let most = 0;
		machine.onOp<{ sessionId: string }>("session.children", async ({ sessionId }) => {
			most = Math.max(most, ++open);
			await new Promise((r) => setTimeout(r, 30));
			open--;
			return { sessions: machine.model.sessions.filter((x) => x.parentId === sessionId) };
		});
		await stop(session);
		expect(most).toBe(2);
	});

	it("keeps to one deadline when the computer does not answer, and still sends the cancel", async () => {
		const session = await started();
		stopToolTiming.deadlineMs = 300;
		machine.onOp("session.children", () => new Promise(() => {}));
		const out = parse(await stop(session));
		expect(out.stopped).toBe(false);
		await vi.waitFor(() => expect(cancelled()).toContain(session.id));
	}, 5_000);

	it("stops waiting when the turn is aborted", async () => {
		const session = await started();
		machine.onOp("session.children", () => new Promise(() => {}));
		const turn = new AbortController();
		setTimeout(() => turn.abort(), 100);
		const out = parse(
			await runAgentSessionTool(
				AGENT_STOP_TOOL_NAME,
				{ deviceId, sessionId: session.id },
				{ ...ctx(), signal: turn.signal }
			)
		);
		expect(out.stopped).toBe(false);
	}, 5_000);

	it("can stop a session whose start failed at the prompt", async () => {
		machine.onOp("session.prompt", () => {
			throw new OpError("unavailable", "Timed out waiting for session.prompt to answer.", {
				linkLost: true,
			});
		});
		const error = errorOf(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "Long job" })
		);
		const session = machine.model.sessions.at(-1) as Session;
		expect(error).toContain(`sessionId ${session.id}`);
		expect(error).not.toContain("Nothing more was done");
		session.status = "busy";
		expect(parse(await stop(session))).toMatchObject({ stopped: true });
	});

	it("can stop a session whose prompt got no answer, not one that refused it", async () => {
		const lost = addSession(machine);
		const refused = addSession(machine);
		machine.onOp<{ sessionId: string }>("session.prompt", ({ sessionId }) => {
			if (sessionId === lost.id) {
				throw new OpError("unavailable", "Timed out.", { linkLost: true });
			}
			throw new OpError("forbidden", "no");
		});
		const send = (s: Session) =>
			run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: s.id, prompt: "go" });
		expect(errorOf(await send(lost))).toContain("not known whether the prompt arrived");
		expect(errorOf(await send(refused))).toContain("Nothing was sent.");
		lost.status = "busy";
		refused.status = "busy";
		expect(parse(await stop(lost))).toMatchObject({ stopped: true });
		expect(errorOf(await stop(refused))).toBe(NOT_THIS_CHATS_SESSION);
	});

	it("does not queue again an end a running wake is handling", async () => {
		const session = await started();
		await waitingWake(session.id);
		await collections.chatWakes.updateMany({}, { $set: { state: "running", ranAt: new Date() } });
		const restore = await forgetSession(person.user._id, deviceId, session.id, conversationId);
		await restore();
		const wakes = await collections.chatWakes.find({}).toArray();
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toMatchObject({ state: "running" });
		expect(wakes[0].sessions).toHaveLength(1);
	});

	it("puts an end back in the wake that had not started yet", async () => {
		const session = await started();
		await waitingWake(session.id);
		await collections.chatWakes.updateMany({}, { $set: { state: "running" } });
		const restore = await forgetSession(person.user._id, deviceId, session.id, conversationId);
		await restore();
		const wakes = await collections.chatWakes.find({}).toArray();
		expect(wakes).toHaveLength(1);
		expect(wakes[0].sessions.map((x) => x.sessionId)).toEqual([session.id]);
	});

	it("leaves things as they were when forgetting fails partway", async () => {
		const session = await started();
		await waitingWake(session.id);
		vi.spyOn(collections.chatWakes, "deleteOne").mockRejectedValueOnce(new Error("db down"));
		await expect(
			forgetSession(person.user._id, deviceId, session.id, conversationId)
		).rejects.toThrow("db down");
		expect(await rows()).toHaveLength(1);
		const wake = await collections.chatWakes.findOne({ conversationId });
		expect(wake?.sessions.map((x) => x.sessionId)).toEqual([session.id]);
	});

	it("puts the chat's memory and the queued end back when the cancel fails", async () => {
		const session = await started();
		await waitingWake(session.id);
		machine.onOp("session.cancel", () => {
			throw new OpError("backend", "cannot interrupt");
		});
		const error = errorOf(await stop(session));
		expect(error).toContain("cannot interrupt");
		expect(error).toContain("NOT stopped");
		expect(error).not.toContain("declined");
		expect((await rows()).map((r) => r.conversationId)).toContainEqual(conversationId);
		const wake = await collections.chatWakes.findOne({ conversationId });
		expect(wake?.sessions.map((x) => x.sessionId)).toEqual([session.id]);
		expect((await auditRows()).at(-1)).toMatchObject({ outcome: "failed:cancel" });
	});

	it("says when sessions it started on its own are still at work", async () => {
		const session = await started();
		addSession(machine, {
			status: "busy",
			spawnedBy: { sessionId: session.id, title: "Long job" },
		});
		expect(parse(await stop(session)).note).toContain("1 other session(s) it started");
	});
});

describe("agent_delete", () => {
	const del = (sessionId: string) => run(AGENT_DELETE_TOOL_NAME, { deviceId, sessionId });
	const deletes = () =>
		ops("session.delete").map((o) => (o.args as { sessionId: string }).sessionId);
	const rows = () => collections.agentSessionChats.find({ deviceId }).toArray();
	const lastAudit = async () =>
		(await collections.codeAudit.find({ action: "agent.delete" }).sort({ at: 1 }).toArray()).at(-1);
	/** A cancel ends the turn, as galopin's does. */
	const cancelEndsTurns = () =>
		machine.onOp<{ sessionId: string }>("session.cancel", ({ sessionId }) => {
			const session = machine.model.sessions.find((x) => x.id === sessionId);
			if (session) session.status = "idle";
			return {};
		});

	async function started(over: Partial<Session> = {}): Promise<Session> {
		const out = parse(
			await run(AGENT_START_TOOL_NAME, { deviceId, workspaceId: "ws1", prompt: "Long job" })
		);
		const session = machine.model.sessions.find((x) => x.id === out.sessionId) as Session;
		Object.assign(session, { status: "idle" }, over);
		return session;
	}
	const card = (action: "started" | "prompted", sessionId: string) => ({
		type: MessageUpdateType.AgentSession,
		action,
		deviceId,
		workspaceId: "ws1",
		sessionId,
		title: "Carded",
		labels: { device: "build box", workspace: "repo" },
	});
	const conversationWith = async (id: ObjectId, update: ReturnType<typeof card>) => {
		const now = new Date();
		if (id !== conversationId) {
			await collections.conversations.insertOne({
				_id: id,
				userId: person.user._id,
				model: "test-model",
				title: "Another chat",
				messages: [{ id: randomUUID(), from: "assistant", content: "" }],
				createdAt: now,
				updatedAt: now,
			} as never);
		}
		await collections.conversations.updateOne(
			{ _id: id },
			{ $set: { "messages.0.updates": [update] } }
		);
	};

	const timing = { ...stopPassTiming };
	beforeEach(() => {
		cancelEndsTurns();
		stopPassTiming.waitMs = 100;
	});
	afterEach(async () => {
		Object.assign(stopPassTiming, timing);
		stopToolTiming.deadlineMs = 30_000;
		vi.restoreAllMocks();
		await collections.agentSessionChats.deleteMany({});
		await collections.chatWakes.deleteMany({});
		await collections.codeReviewMarks.deleteMany({});
	});

	it("deletes an idle session it started, with what Cerea kept for it, and records it", async () => {
		const session = await started();
		await collections.codeReviewMarks.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(person.user._id),
			deviceId,
			sessionId: session.id,
		} as never);
		expect(await rows()).toHaveLength(1);
		const out = await del(session.id);
		expect(parse(out)).toMatchObject({ deleted: true, sessionId: session.id });
		expect("extraUpdates" in out && out.extraUpdates).toEqual([
			expect.objectContaining({
				type: MessageUpdateType.AgentSession,
				action: "deleted",
				sessionId: session.id,
				labels: { device: "build box", workspace: "repo" },
			}),
		]);
		expect(deletes()).toEqual([session.id]);
		expect(ops("session.cancel")).toHaveLength(0);
		expect(await rows()).toEqual([]);
		expect(await collections.codeReviewMarks.countDocuments({ sessionId: session.id })).toBe(0);
		expect(await lastAudit()).toMatchObject({
			outcome: "ok",
			sessionId: session.id,
			conversationId: conversationId.toString(),
		});
	});

	it("keeps what the deleted session had started as the chat's", async () => {
		const session = await started();
		const spawnedBy = (id: string) => ({ spawnedBy: { sessionId: id, title: "t" } });
		const child = addSession(machine, spawnedBy(session.id));
		const grandchild = addSession(machine, spawnedBy(child.id));
		addSession(machine, { parentId: session.id });
		expect(parse(await del(session.id))).toMatchObject({ deleted: true });
		expect(deletes()).toEqual([session.id]);
		expect((await rows()).map((row) => [row.sessionId, String(row.startedIn)]).sort()).toEqual(
			[child.id, grandchild.id].map((id) => [id, conversationId.toString()]).sort()
		);
		expect((await rows()).every((row) => row.expiresAt === undefined)).toBe(true);
	});

	it("refuses in a turn nobody sent, before anything reaches the computer, and stops nothing", async () => {
		const session = await started({ status: "busy" });
		const audited = (await auditRows()).length;
		const asked = machine.opLog.length;
		const out = await runAgentSessionTool(
			AGENT_DELETE_TOOL_NAME,
			{ deviceId, sessionId: session.id },
			{ ...ctx(), unattended: true }
		);
		expect(errorOf(out)).toContain("only when the user is there to ask");
		expect(errorOf(out)).toContain("Nothing was stopped or deleted");
		expect(errorOf(out)).toContain("under Computers");
		expect(machine.opLog).toHaveLength(asked);
		expect(await auditRows()).toHaveLength(audited);
		expect(await rows()).toHaveLength(1);
		// The same call in a turn the user sent stops it and deletes it.
		expect(parse(await del(session.id))).toMatchObject({ deleted: true });
		expect(deletes()).toEqual([session.id]);
	});

	it.each([["unattended"], ["noDeletes"]] as const)(
		"is built to refuse when the turn is %s, and so is the helpers delete",
		async (flag) => {
			const session = await started();
			const tools = getEnabledBuiltinTools({
				conv: { _id: conversationId },
				toolsEnabled: true,
				agentSessions: {},
				delegation: { models: [] },
				[flag]: true,
			});
			const call = async (name: string, args: Record<string, unknown>) => {
				const tool = tools.find((t) => t.name === name);
				if (!tool) throw new Error(`${name} is not offered`);
				const out = await tool.execute(args, {
					...ctx(),
					uuid: "u",
					toolCallId: "c",
				});
				return "error" in out ? out.error : "resultText" in out ? out.resultText : "";
			};
			expect(await call(AGENT_DELETE_TOOL_NAME, { deviceId, sessionId: session.id })).toContain(
				"only when the user is there to ask"
			);
			expect(await call("helpers", { action: "delete", ids: ["x"] })).toContain(
				"only when the user is there to ask"
			);
			expect(deletes()).toEqual([]);
		}
	);

	it("knows a start from the stored card alone", async () => {
		const session = addSession(machine);
		await conversationWith(conversationId, card("started", session.id));
		expect(parse(await del(session.id))).toMatchObject({ deleted: true });
	});

	it("takes no card of an earlier session for a new one under the same id", async () => {
		const session = addSession(machine);
		await conversationWith(conversationId, card("started", session.id));
		await recordSessionCreated({ userId: person.user._id, deviceId, sessionId: session.id });
		expect(errorOf(await del(session.id))).toBe(NOT_STARTED_BY_THIS_CHAT);
		expect(deletes()).toEqual([]);
	});

	it("refuses a session it only prompted, or has nothing to do with", async () => {
		const prompted = addSession(machine);
		parse(await run(AGENT_SEND_TOOL_NAME, { deviceId, sessionId: prompted.id, prompt: "go on" }));
		const carded = addSession(machine);
		await conversationWith(conversationId, card("prompted", carded.id));
		const other = addSession(machine);
		for (const s of [prompted, carded, other]) {
			expect(errorOf(await del(s.id))).toBe(NOT_STARTED_BY_THIS_CHAT);
		}
		const mine = await started();
		conversationId = new ObjectId();
		expect(errorOf(await del(mine.id))).toBe(NOT_STARTED_BY_THIS_CHAT);
		expect(deletes()).toEqual([]);
	});

	it("does not count what another conversation sent to an earlier session of this id", async () => {
		const session = await started();
		const elsewhere = new ObjectId();
		await conversationWith(elsewhere, card("prompted", session.id));
		await collections.codeAudit.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(person.user._id),
			deviceId: new ObjectId(deviceId),
			sessionId: session.id,
			conversationId: elsewhere.toString(),
			action: "agent.send",
			outcome: "ok",
			at: new Date(Date.now() - 60_000),
		} as never);
		expect(parse(await del(session.id))).toMatchObject({ deleted: true });
	});

	it.each(["audit row", "stored card"])(
		"refuses one another conversation prompted since (%s)",
		async (from) => {
			const session = await started({ status: "busy" });
			const elsewhere = new ObjectId();
			if (from === "stored card") {
				// Cards count only for a session Cerea has no record of creating.
				await collections.codeMessageOrigins.deleteMany({ sessionId: session.id });
				await conversationWith(elsewhere, card("prompted", session.id));
			} else {
				session.status = "idle";
				parse(
					await runAgentSessionTool(
						AGENT_SEND_TOOL_NAME,
						{ deviceId, sessionId: session.id, prompt: "also this" },
						{ ...ctx(), conversationId: elsewhere }
					)
				);
			}
			session.status = "busy";
			expect(errorOf(await del(session.id))).toBe(PROMPTED_BY_ANOTHER_CHAT);
			expect(ops("session.cancel")).toHaveLength(0);
			expect(deletes()).toEqual([]);
		}
	);

	it("refuses another user's machine, a subagent, a stale sign-in and an offline computer", async () => {
		const session = await started();
		const theirs = await pairFor(await createTestUser());
		expect(
			errorOf(
				await run(AGENT_DELETE_TOOL_NAME, { deviceId: theirs.deviceId, sessionId: session.id })
			)
		).toContain("No such machine");
		session.parentId = "p";
		expect(errorOf(await del(session.id))).toContain("No such session");
		session.parentId = null;
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(0) } }
		);
		expect(errorOf(await del(session.id))).toBe(SIGN_IN_REFUSAL);
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		machine.close();
		await waitOffline(deviceId);
		expect(errorOf(await del(session.id))).toContain("is offline");
		expect(deletes()).toEqual([]);
		expect(await rows()).toHaveLength(1);
	});

	it("stops a working session first, then deletes it", async () => {
		const session = await started({ status: "busy" });
		expect(parse(await del(session.id))).toMatchObject({ deleted: true, stoppedFirst: true });
		const order = machine.opLog
			.map((o) => o.op)
			.filter((o) => o === "session.cancel" || o === "session.delete");
		expect(order).toEqual(["session.cancel", "session.delete"]);
		expect(await rows()).toEqual([]);
	});

	it("does not delete what it cannot stop", async () => {
		const session = await started({ status: "busy" });
		machine.onOp("session.cancel", () => ({}));
		const error = errorOf(await del(session.id));
		expect(error).toContain("NOT deleted");
		expect(error).toContain("its own turn is still running");
		expect(deletes()).toEqual([]);
	}, 20_000);

	it("does not delete when the computer refuses the cancel", async () => {
		const session = await started({ status: "busy" });
		machine.onOp("session.cancel", () => {
			throw new OpError("backend", "cannot interrupt");
		});
		const error = errorOf(await del(session.id));
		expect(error).toContain("cannot interrupt");
		expect(error).toContain("NOT deleted");
		expect(deletes()).toEqual([]);
		expect(await rows()).toHaveLength(1);
	});

	it("does not delete when it cannot tell whether the session is working", async () => {
		const session = await started();
		machine.onOp("session.children", () => {
			throw new OpError("backend", "no");
		});
		expect(errorOf(await del(session.id))).toContain("NOT deleted");
		expect(deletes()).toEqual([]);
	}, 20_000);

	it("does not delete a session it cannot read", async () => {
		const session = await started();
		machine.onOp("session.get", () => {
			throw new OpError("backend", "broken");
		});
		expect(errorOf(await del(session.id))).toContain("NOT deleted");
		expect(deletes()).toEqual([]);
	});

	it("never says deleted when the computer refuses, and keeps what it had", async () => {
		const session = await started();
		machine.onOp("session.delete", () => {
			throw new OpError("backend", "disk is read-only");
		});
		const out = await del(session.id);
		expect(errorOf(out)).toContain("The session was NOT deleted");
		expect(await rows()).toHaveLength(1);
		expect(await lastAudit()).toMatchObject({ outcome: "failed" });
	});

	it("says it is not known when the delete got no answer", async () => {
		const session = await started();
		machine.onOp("session.delete", () => {
			throw new OpError("unavailable", "Timed out.", { linkLost: true });
		});
		expect(errorOf(await del(session.id))).toContain("not known whether the session was deleted");
		expect(await rows()).toHaveLength(1);
		expect(await lastAudit()).toMatchObject({ outcome: "unknown" });
	});

	it("counts a session already gone as gone, with the card from what the chat knew", async () => {
		const session = await started();
		machine.model.sessions.splice(machine.model.sessions.indexOf(session), 1);
		machine.onOp("session.delete", () => {
			throw new OpError("not_found", "no such session");
		});
		const out = await del(session.id);
		expect(parse(out)).toMatchObject({ deleted: false, alreadyGone: true });
		expect("extraUpdates" in out && out.extraUpdates).toEqual([
			expect.objectContaining({ action: "deleted", title: session.title, workspaceId: "ws1" }),
		]);
		expect(await rows()).toEqual([]);
		expect(await lastAudit()).toMatchObject({ outcome: "already-gone" });
	});

	/** As the real engines answer for a session deleted elsewhere, which galopin still tracks. */
	const realGone = {
		opencode: (op: "GET" | "DELETE" | "POST", id: string) =>
			new OpError(
				"backend",
				`opencode ${op} /api/session/${id}: status 404: {"_tag":"SessionNotFoundError","sessionID":"${id}"}`
			),
		acp: (_op: string, id: string) => new OpError("backend", `acp: unknown session "${id}"`),
	};

	it.each(["opencode", "acp"] as const)(
		"counts a session %s no longer has as gone, for delete and stop",
		async (engine) => {
			const session = await started();
			machine.onOp("session.get", () => {
				throw realGone[engine]("GET", session.id);
			});
			expect(errorOf(await run(AGENT_STOP_TOOL_NAME, { deviceId, sessionId: session.id }))).toBe(
				"No such session on that machine."
			);
			// ACP answers a delete of a session it does not have as done.
			machine.onOp("session.delete", () => {
				if (engine === "acp") return {};
				throw realGone.opencode("DELETE", session.id);
			});
			expect(parse(await del(session.id))).toMatchObject({ deleted: false, alreadyGone: true });
			expect(await rows()).toEqual([]);
		}
	);

	it.each(["opencode", "acp"] as const)(
		"says there was nothing to stop when the cancel is refused because %s no longer has it",
		async (engine) => {
			const session = await started({ status: "busy" });
			machine.onOp("session.get", () => {
				throw new OpError("backend", "broken");
			});
			machine.onOp("session.cancel", () => {
				throw realGone[engine]("POST", session.id);
			});
			const out = parse(await run(AGENT_STOP_TOOL_NAME, { deviceId, sessionId: session.id }));
			expect(out).toMatchObject({ stopped: false, alreadyGone: true });
		}
	);

	/** galopin after a start where listing a workspace failed: live sessions it does not track. */
	function untracked(listing: "works" | "fails") {
		let tracked = false;
		const need = (id: string) => {
			const session = machine.model.sessions.find((x) => x.id === id);
			if (!tracked || !session) throw new OpError("not_found", "session not found");
			return session;
		};
		machine.onOp<{ sessionId: string }>("session.get", ({ sessionId }) => ({
			session: { ...need(sessionId) },
		}));
		machine.onOp<{ sessionId: string }>("session.delete", ({ sessionId }) => {
			need(sessionId);
			return {};
		});
		machine.onOp("session.list", () => {
			if (listing === "fails") throw new OpError("backend", "opencode is not answering");
			tracked = true;
			return { sessions: machine.model.sessions };
		});
	}

	it("lists again before taking not_found for gone, then deletes the session that is there", async () => {
		const session = await started();
		untracked("works");
		const out = parse(await del(session.id));
		expect(out).toMatchObject({ deleted: true });
		expect(out.alreadyGone).toBeUndefined();
		expect(deletes()).toEqual([session.id]);
	});

	it("deletes and stops nothing when the listing fails: it is not known", async () => {
		const session = await started();
		untracked("fails");
		for (const tool of [AGENT_DELETE_TOOL_NAME, AGENT_STOP_TOOL_NAME]) {
			expect(errorOf(await run(tool, { deviceId, sessionId: session.id }))).toContain("not known");
		}
		expect(deletes()).toEqual([]);
		expect(ops("session.cancel")).toHaveLength(0);
		expect(await rows()).toHaveLength(1);
	});

	it("says the session was stopped when another chat's prompt then keeps it", async () => {
		const session = await started({ status: "busy" });
		const elsewhere = new ObjectId();
		machine.onOp<{ sessionId: string }>("session.cancel", async () => {
			session.status = "idle";
			await collections.codeAudit.insertOne({
				_id: new ObjectId(),
				userId: await writeOwnerKey(person.user._id),
				deviceId: new ObjectId(deviceId),
				sessionId: session.id,
				conversationId: elsewhere.toString(),
				action: "agent.send",
				outcome: "ok",
				at: new Date(),
			} as never);
			return {};
		});
		expect(errorOf(await del(session.id))).toBe(PROMPTED_AFTER_STOP);
		expect(deletes()).toEqual([]);
	});

	it("says when sessions the deleted one started are still at work", async () => {
		const session = await started();
		addSession(machine, { status: "busy", spawnedBy: { sessionId: session.id } as never });
		const out = parse(await del(session.id));
		expect(out).toMatchObject({ deleted: true });
		expect(out.note).toContain("1 other session(s) it started are still at work");
	});

	it("sends no delete when the deadline passes while naming the workspace", async () => {
		const session = await started();
		stopToolTiming.deadlineMs = 500;
		machine.onOp("workspace.list", () => new Promise(() => {}));
		expect(errorOf(await del(session.id))).toContain("NOT deleted");
		expect(deletes()).toEqual([]);
	}, 30_000);

	it("keeps the delete inside the one deadline, and says its outcome is not known", async () => {
		const session = await started();
		stopToolTiming.deadlineMs = 1_500;
		const later = <T>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 1_000));
		machine.onOp("session.list", () => later({ sessions: [] }));
		machine.onOp("session.delete", () => later({}));
		expect(errorOf(await del(session.id))).toContain("not known whether the session was deleted");
		expect(deletes()).toEqual([session.id]);
	});

	/** A computer running another engine than opencode, whose older galopin answers `{}` to anything. */
	const onAcp = () =>
		collections.codeDevices.updateOne(
			{ _id: new ObjectId(deviceId) },
			{ $set: { backends: [{ id: "acp:goose" }] as never } }
		);

	it("does not take an older galopin's empty answer for a delete", async () => {
		const session = await started();
		await onAcp();
		machine.onOp("session.delete", () => ({}));
		const out = await del(session.id);
		expect(errorOf(out)).toContain("could not confirm that the session was deleted");
		expect(errorOf(out)).toContain("may come back");
		expect(await rows()).toHaveLength(1);
		expect(await lastAudit()).toMatchObject({ outcome: "unconfirmed" });
	});

	it("says deleted on another engine once the computer confirms", async () => {
		const session = await started();
		await onAcp();
		machine.onOp("session.delete", () => ({ confirmed: true }));
		expect(parse(await del(session.id))).toMatchObject({ deleted: true });
		expect(await rows()).toEqual([]);
	});

	it("says an engine that cannot delete did not delete", async () => {
		const session = await started();
		machine.onOp("session.delete", () => {
			throw new OpError("unsupported", "no delete here");
		});
		const error = errorOf(await del(session.id));
		expect(error).toContain("NOT deleted");
		expect(error).toContain("cannot delete sessions");
		expect(await rows()).toHaveLength(1);
	});

	it("says it is not known when galopin says the engine did not answer", async () => {
		const session = await started();
		machine.onOp("session.delete", () => {
			throw new OpError("unavailable", "the engine did not answer");
		});
		const error = errorOf(await del(session.id));
		expect(error).toContain("not known whether the session was deleted");
		expect(error).toContain("the engine did not answer");
		expect(error).not.toContain("offline");
		expect(await lastAudit()).toMatchObject({ outcome: "unknown" });
	});

	it("says NOT deleted when galopin could not look the session up to delete it", async () => {
		const session = await started();
		machine.onOp("session.delete", () => {
			throw new OpError("unavailable", "not all listed", { reason: "listing_incomplete" });
		});
		const error = errorOf(await del(session.id));
		expect(error).toContain("NOT deleted");
		expect(error).toContain("could not be checked");
		expect(error).not.toContain("offline");
		expect(await rows()).toHaveLength(1);
		expect(await lastAudit()).toMatchObject({ outcome: "failed" });
	});

	it("looks once more that it is idle, just before the delete", async () => {
		const session = await started();
		machine.onOp("workspace.list", () => {
			session.status = "busy"; // set going again while the card's names are read
			return { workspaces: machine.model.workspaces };
		});
		const error = errorOf(await del(session.id));
		expect(error).toContain("NOT deleted");
		expect(error).toContain("at work again");
		expect(deletes()).toEqual([]);
	});

	it.each(["fails", "is not whole"] as const)(
		"says the sessions it started could not be checked when the listing %s",
		async (how) => {
			const session = await started();
			machine.onOp("session.list", () => {
				if (how === "fails") throw new OpError("backend", "no");
				return { sessions: [], complete: false };
			});
			expect(parse(await del(session.id)).note).toContain("could not all be checked");
		}
	);

	it("takes galopin not being able to list its sessions for not known, not gone", async () => {
		const session = await started();
		machine.onOp("session.get", () => {
			throw new OpError("unavailable", "not all listed", { reason: "listing_incomplete" });
		});
		expect(errorOf(await del(session.id))).toContain("not known");
		expect(deletes()).toEqual([]);
		expect(await rows()).toHaveLength(1);
	});

	it("is offered with the others and is not an acting tool", () => {
		expect(createAgentSessionBuiltins().map((t) => t.name)).toContain(AGENT_DELETE_TOOL_NAME);
		expect(AGENT_ACTING_TOOLS.has(AGENT_DELETE_TOOL_NAME)).toBe(false);
	});
});
