/**
 * `/api/v3/agents/approvals` and `/rules` against fake machines over a real WebSocket and real
 * Mongo: who gets through, what an ask shows, what an answer may do, and that it does what the code
 * panel's routes do, ticket order and audit rows included.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ access: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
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
const { api, appToken, fakeComputers, fakeSession } = await import("./fakeComputers.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { holdAsk, releaseAsk, setReviewNote, clearReviewNote } =
	await import("#lib/server/review/wording.ts");
const { recordTicket, findTicket, spoilTicket } = await import("#lib/server/code/relay/tickets.ts");
const { resetRelayViews } = await import("#lib/server/code/relay/views.ts");
const old = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");

const approvals = await import("../../../../../routes/api/v3/agents/approvals/+server.ts");
const rules = await import("../../../../../routes/api/v3/agents/rules/+server.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Computers = Awaited<ReturnType<typeof fakeComputers>>;
type Computer = Awaited<ReturnType<Computers["machine"]>>;

let computers: Computers;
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
	({ owner, stranger } = await twoUsers());
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
	token = await appToken(owner);
});

afterEach(async () => {
	await computers.closeMachines();
	await db().codeAudit.deleteMany({});
	await db().codeRelayTickets.deleteMany({});
	resetRelayViews();
	await cleanupTestData();
});

// -- asks ---------------------------------------------------------------------------------------

type Row = Record<string, unknown> & { request: Record<string, unknown> };

const permission = (sessionId: string, id: string, over: Record<string, unknown> = {}): Row => ({
	sessionId,
	workspaceId: "ws1",
	sessionTitle: `Title ${sessionId}`,
	rootId: sessionId,
	request: {
		id,
		sessionId,
		tool: "bash",
		title: "run",
		patterns: ["rm -rf build"],
		metadata: { command: "rm -rf build" },
		always: ["rm *"],
		...over,
	},
});

const question = (sessionId: string, id: string, questions?: unknown[]): Row => ({
	sessionId,
	workspaceId: "ws1",
	sessionTitle: `Title ${sessionId}`,
	rootId: sessionId,
	request: {
		id,
		questions: questions ?? [
			{ question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }] },
			{
				question: "And which others?",
				options: [{ label: "C" }, { label: "D" }],
				multiple: true,
				custom: false,
			},
		],
	},
});

/** What the computer waits for; a reply takes the ask off the list, as galopin does. */
function waiting(c: Computer, permissions: Row[] = [], questions: Row[] = []) {
	const asks = { permissions: [...permissions], questions: [...questions] };
	const replies: Array<[string, Record<string, unknown>]> = [];
	c.m.onOp("permissions.pending", () => structuredClone(asks));
	for (const op of ["permission.reply", "question.reply"] as const) {
		c.m.onOp(op, (args: unknown) => {
			const reply = args as { requestId: string };
			replies.push([op, args as Record<string, unknown>]);
			const list = op === "permission.reply" ? asks.permissions : asks.questions;
			const at = list.findIndex((row) => row.request.id === reply.requestId);
			if (at >= 0) list.splice(at, 1);
			return {};
		});
	}
	return { asks, replies };
}

const list = async (c: Computer) =>
	(await api(approvals.GET, { computerId: c.deviceId }, token)).body.items;

const answer = (
	c: Computer,
	id: string,
	action: string,
	content?: object,
	agentId = c.sessionId,
	as: { token: string } = token
) =>
	api(
		approvals.POST,
		{ computerId: c.deviceId, agentId, id, action, ...(content ? { content } : {}) },
		as
	);

const code = (res: Awaited<ReturnType<typeof api>>) => [res.status, res.body?.code];

/** The `content` of a listed accept: what an app sends back as it is. */
async function listed(c: Computer, id: string, scope?: "once" | "always") {
	const item = (await list(c)).find((i: { id: string }) => i.id === id);
	return item.actions.find(
		(a: { action: string; content?: { scope?: string } }) =>
			a.action === "accept" && a.content?.scope === scope
	).content as Record<string, string>;
}

/** A call to another computer, as galopin asks it, with Cerea's record of it. */
async function relayAsk(c: Computer, id = "gp_relay1", hash = "hash-1") {
	await recordTicket({
		userId: owner.user._id,
		deviceId: c.deviceId,
		requestId: id,
		callerSessionId: c.sessionId,
		hash,
		facts: {
			op: "send",
			hop: 1,
			caller: { computer: "Here", workspace: "proj", session: "Caller" },
			target: { computer: "There", workspace: "other", session: "Target", word: "ask" },
			text: "the message",
		},
	});
	return permission(c.sessionId, id, {
		tool: "session_send",
		title: "what the computer says",
		patterns: [],
		always: [],
		metadata: { relay: true, galopin: true, text: "not the message" },
	});
}

// -- access -------------------------------------------------------------------------------------

const OPERATIONS = [
	["list", approvals.GET, {}],
	["answer", approvals.POST, { agentId: "a", id: "p", action: "decline" }],
	["rules", rules.GET, { agentId: "a" }],
	["forget a rule", rules.DELETE, { agentId: "a", ruleId: "r" }],
] as const;

/** The code panel's own cookie session. */
const web = () => ({ cookie: owner.cookie, origin: TEST_ORIGIN });

describe("who gets through", () => {
	it.each(OPERATIONS)("%s", async (_name, handler, extra) => {
		const c = await computers.machine(owner);
		const input = { computerId: c.deviceId, ...extra };
		const status = async (as: Parameters<typeof api>[2], values: object = input) =>
			code(await api(handler, values as Record<string, unknown>, as));

		expect(await status("signedOut")).toEqual([401, "unauthenticated"]);
		const stale = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		});
		expect(await status({ token: stale.accessToken })).toEqual([401, "reauth_required"]);

		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		expect(await status(await appToken(stranger))).toEqual([404, "not_found"]);

		flags.access = false;
		expect(await status(token)).toEqual([404, "not_found"]);
		flags.access = true;

		const files = await computers.machine(owner, {
			machine: { mode: "connectors", capabilities: { mcp: true } },
		});
		expect(await status(token, { ...input, computerId: files.deviceId })).toEqual([
			404,
			"not_found",
		]);
		expect(c.m.opLog.filter((e) => e.op.startsWith("permission"))).toEqual([]);
	});
});

// -- what is shown ------------------------------------------------------------------------------

describe("the list", () => {
	it("shows a command with its warnings, its exact text and what always would cover", async () => {
		const c = await computers.machine(owner);
		waiting(c, [permission(c.sessionId, "per1", { secretKey: "API", secretFile: ".env" })]);
		setReviewNote("per1", { text: "Not sure enough.", allowed: false });
		const [item] = await list(c);
		clearReviewNote("per1");
		expect(item).toMatchObject({
			id: "per1",
			computerId: c.deviceId,
			agentId: c.sessionId,
			rootAgentId: c.sessionId,
			workspaceId: "ws1",
			kind: "tool",
			tool: "bash",
			argumentsText: "rm -rf build",
			alwaysCovers: ["rm -rf build"],
			fields: [],
		});
		expect(item.askedBy).toBeUndefined();
		expect(item.risks.map((r: { id: string }) => r.id)).toEqual(["runs", "deletes"]);
		expect(item.notes).toHaveLength(2);
		expect(item.notes[1]).toBe("Not sure enough.");
		expect(
			item.actions.map((a: { action: string; content?: object }) => [a.action, a.content])
		).toEqual([
			["decline", undefined],
			["accept", { scope: "always", shown: expect.any(String) }],
			["accept", { scope: "once", shown: expect.any(String) }],
		]);
		expect(item.actions[1].help).toContain("rm -rf build");
		expect(item.actions[1].help).toContain("Always allow this?");
	});

	it("notes that a file is named, not that the action contains its value", async () => {
		const c = await computers.machine(owner);
		waiting(c, [
			permission(c.sessionId, "per1", { secretKey: "the file itself", secretFile: ".env" }),
		]);
		const [item] = await list(c);
		expect(item.notes).toEqual([
			"This mentions .env, which looks like the name of a file with secrets, and has a word that names a network command, or an address. Check whether it sends anything, and where.",
		]);
	});

	it("shows a Vibe command as text, with where it runs", async () => {
		const c = await computers.machine(owner);
		const acp = { kind: "execute", command: "rm -rf build", workdir: "/w" };
		const ask = { tool: "execute", class: "command", patterns: [], always: [], metadata: { acp } };
		waiting(c, [permission(c.sessionId, "per1", ask as never)]);
		const [item] = await list(c);
		expect(item).toMatchObject({
			title: "Delete the folder build",
			argumentsText: "rm -rf build",
			facts: [{ label: "Runs in", value: "/w" }],
			alwaysCovers: ["rm -rf build"],
		});
		expect(item.risks.map((r: { id: string }) => r.id)).toEqual(["runs", "deletes"]);
	});

	it("shows the arguments of a goose tool that runs no command", async () => {
		const c = await computers.machine(owner);
		const input = { repo: "a/b", force: true };
		const metadata = { acp: { kind: "other", input } };
		const ask = { tool: "delete_repo", class: "tools", patterns: [], always: [], metadata };
		waiting(c, [permission(c.sessionId, "per1", ask as never)]);
		const [item] = await list(c);
		expect(JSON.parse(item.argumentsText)).toEqual(input);
	});

	it("gives the web's cards the ask as the computer sent it, and an app not", async () => {
		const c = await computers.machine(owner);
		const rows = [permission(c.sessionId, "p1")];
		waiting(c, rows, [question(c.sessionId, "q1")]);
		const forWeb = (await api(approvals.GET, { computerId: c.deviceId }, web())).body.items;
		expect(forWeb.map((i: { web?: { request: { id: string } } }) => i.web?.request.id)).toEqual([
			"p1",
			"q1",
		]);
		expect(forWeb[0].web.request).toEqual(rows[0].request);
		for (const item of await list(c)) expect(item.web).toBeUndefined();
	});

	it("says who asks for a sub-agent, and hides what a reviewer is still deciding", async () => {
		const c = await computers.machine(owner);
		const child = { ...permission("child", "per2"), rootId: c.sessionId };
		waiting(c, [child, permission(c.sessionId, "held1")]);
		holdAsk("held1");
		try {
			const items = await list(c);
			expect(items).toHaveLength(1);
			expect(items[0]).toMatchObject({
				agentId: "child",
				rootAgentId: c.sessionId,
				askedBy: "Subagent Title child",
			});
			expect(code(await answer(c, "held1", "accept", { scope: "once" }))).toEqual([
				404,
				"not_found",
			]);
		} finally {
			releaseAsk("held1");
		}
		expect(c.m.opLog.filter((e) => e.op === "permission.reply")).toEqual([]);
	});

	it("shows a question's fields, and pages by id", async () => {
		const c = await computers.machine(owner);
		waiting(c, [permission(c.sessionId, "per1")], [question(c.sessionId, "que1")]);
		const first = await api(approvals.GET, { computerId: c.deviceId, limit: 1 }, token);
		const next = await api(
			approvals.GET,
			{ computerId: c.deviceId, cursor: first.body.nextCursor },
			token
		);
		expect(first.body.items.map((i: { id: string }) => i.id)).toEqual(["per1"]);
		expect(next.body.nextCursor).toBeNull();
		expect(next.body.items[0]).toMatchObject({
			kind: "question",
			title: "Which one?",
			fields: [
				{ name: "q0", kind: "select", title: "Pick", otherLabel: "Something else…" },
				{ name: "q1", multiple: true },
			],
			actions: [{ action: "decline" }, { action: "accept" }],
		});
	});

	it("words galopin's own approvals as facts, with no always", async () => {
		const c = await computers.machine(owner);
		waiting(c, [
			permission(c.sessionId, "gp_1", {
				tool: "session_spawn",
				patterns: [],
				always: [],
				metadata: { galopin: true, title: "Helper", modeId: "build", prompt: "do all of it" },
			}),
		]);
		const [item] = await list(c);
		expect(item.facts.map((f: { value: string }) => f.value)).toContain("do all of it");
		expect(item.alwaysCovers).toBeUndefined();
		expect(item.argumentsText).toBeUndefined();
		expect(item.actions.map((a: { action: string }) => a.action)).toEqual(["decline", "accept"]);
		expect(code(await answer(c, "gp_1", "accept", { scope: "always" }))).toEqual([
			409,
			"approval_changed",
		]);
		// With what is shown now: the scope was never offered.
		const { shown } = await listed(c, "gp_1", "once");
		expect(code(await answer(c, "gp_1", "accept", { scope: "always", shown }))).toEqual([
			400,
			"invalid_request",
		]);
	});

	it("draws a call to another computer from Cerea's record, never from the asking computer", async () => {
		const c = await computers.machine(owner);
		waiting(c, [await relayAsk(c)]);
		const [item] = await list(c);
		expect(item.facts.map((f: { value: string }) => f.value)).toContain("the message");
		expect(JSON.stringify(item)).not.toContain("not the message");
		expect(JSON.stringify(item)).not.toContain("what the computer says");
		expect(item.actions.map((a: { content?: object }) => a.content)).toEqual([
			undefined,
			{ scope: "once", ticket: "hash-1", shown: expect.any(String) },
		]);
	});

	it("has its own codes for an offline computer and one that does not answer", async () => {
		const c = await computers.machine(owner);
		c.m.onOp("permissions.pending", () => {
			throw new OpError("unavailable", "no answer", { linkLost: true });
		});
		expect(code(await api(approvals.GET, { computerId: c.deviceId }, token))).toEqual([
			504,
			"computer_did_not_answer",
		]);
		await computers.closeMachines();
		await vi.waitFor(async () =>
			expect(code(await api(approvals.GET, { computerId: c.deviceId }, token))).toEqual([
				409,
				"computer_offline",
			])
		);
		expect(code(await answer(c, "per1", "decline"))).toEqual([409, "computer_offline"]);
	});
});

// -- answering ----------------------------------------------------------------------------------

describe("answering", () => {
	it("does not call an ask gone when the computer could not list everything", async () => {
		const c = await computers.machine(owner);
		c.m.onOp("permissions.pending", () => ({ permissions: [], questions: [], complete: false }));
		const read = await api(approvals.GET, { computerId: c.deviceId }, token);
		expect(read.body).toMatchObject({ items: [], complete: false });
		expect(code(await answer(c, "per1", "decline"))).toEqual([502, "upstream_error"]);
		waiting(c);
		expect((await api(approvals.GET, { computerId: c.deviceId }, token)).body.complete).toBe(true);
		expect(code(await answer(c, "per1", "decline"))).toEqual([409, "already_answered"]);
	});

	it.each([
		["accept", "once", "once"],
		["accept", "always", "always"],
		["decline", undefined, "reject"],
	] as const)("forwards %s %s as the user's %s", async (action, scope, decision) => {
		const c = await computers.machine(owner);
		const { replies } = waiting(c, [permission(c.sessionId, "per1")]);
		const content = scope && (await listed(c, "per1", scope));
		const res = await answer(c, "per1", action, content);
		expect(res.status).toBe(204);
		expect(replies).toEqual([
			[
				"permission.reply",
				{ sessionId: c.sessionId, requestId: "per1", decision, actor: { kind: "user" } },
			],
		]);
		expect(code(await answer(c, "per1", action, content))).toEqual([409, "already_answered"]);
		expect(replies).toHaveLength(1);
	});

	it("forwards nothing for what is not listed", async () => {
		const c = await computers.machine(owner);
		const other = await computers.machine(owner);
		c.m.model.sessions.push(fakeSession("second"));
		const { replies } = waiting(
			c,
			[
				permission(c.sessionId, "per1"),
				permission(c.sessionId, "loop", { tool: "doom_loop", patterns: [], metadata: {} }),
			],
			[question(c.sessionId, "que1")]
		);
		waiting(other, []);
		const { shown } = await listed(c, "que1");
		const tool = (await listed(c, "per1", "once")).shown;
		const bad: Array<[string, string, object | undefined]> = [
			["per1", "accept", { scope: "once", shown: tool, extra: 1 }],
			["per1", "decline", { scope: "once" }],
			["que1", "accept", { shown, q0: "A" }],
			["que1", "accept", { shown, q0: ["A", "B"], q1: ["C"] }],
			["que1", "accept", { shown, q0: "A", q1: ["not an option"] }],
			["que1", "accept", { shown, q0: "A", q1: ["C"], q2: "x" }],
			["que1", "accept", { shown, q0: " ", q1: ["C"] }],
			["que1", "accept", { shown, q0: "x".repeat(5000), q1: ["C"] }],
			["que1", "decline", { q0: "A" }],
		];
		for (const [id, action, content] of bad) {
			expect([id, content, ...code(await answer(c, id, action, content))]).toEqual([
				id,
				content,
				400,
				"invalid_request",
			]);
		}
		expect(code(await answer(c, "per1", "cancel"))).toEqual([400, "invalid_request"]);
		// Another session's ask, and another computer's.
		expect(code(await answer(c, "per1", "accept", { scope: "once" }, "second"))).toEqual([
			404,
			"not_found",
		]);
		expect(code(await answer(other, "per1", "accept", { scope: "once" }))).toEqual([
			409,
			"already_answered",
		]);
		expect(code(await answer(c, "per1", "accept", { scope: "once", ticket: "x" }))).toEqual([
			409,
			"approval_changed",
		]);
		expect(replies).toEqual([]);
	});

	it("answers a question's two forms and its skip", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(
			c,
			[],
			[question(c.sessionId, "que1"), question(c.sessionId, "que2")]
		);
		const typed = await answer(c, "que1", "accept", {
			...(await listed(c, "que1")),
			q1: ["C", "D"],
			q0: "something else",
		});
		expect(typed.status).toBe(204);
		expect((await answer(c, "que2", "decline")).status).toBe(204);
		expect(replies.map(([, args]) => args)).toEqual([
			{
				sessionId: c.sessionId,
				requestId: "que1",
				decision: "answer",
				answers: [["something else"], ["C", "D"]],
			},
			{ sessionId: c.sessionId, requestId: "que2", decision: "reject" },
		]);
	});

	it("reaches a sub-agent's ask, after asking the computer for that session", async () => {
		const c = await computers.machine(owner);
		c.m.model.sessions.push(fakeSession("child", { parentId: c.sessionId }));
		const { replies } = waiting(
			c,
			[{ ...permission("child", "per1"), rootId: c.sessionId }],
			[{ ...question("child", "que1", [{ question: "?", options: [] }]), rootId: c.sessionId }]
		);
		const once = await listed(c, "per1", "once");
		const yes = { ...(await listed(c, "que1")), q0: "yes" };
		expect((await answer(c, "per1", "accept", once, "child")).status).toBe(204);
		expect((await answer(c, "que1", "accept", yes, "child")).status).toBe(204);
		expect(replies.map(([, a]) => a.sessionId)).toEqual(["child", "child"]);
		expect(c.m.opLog.filter((e) => e.op === "session.get").map((e) => e.args)).toEqual([
			{ sessionId: "child" },
			{ sessionId: "child" },
		]);
	});

	it("lets one of two answers at once through", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(c, [permission(c.sessionId, "per1")]);
		const once = await listed(c, "per1", "once");
		const results = await Promise.all([
			answer(c, "per1", "accept", once),
			answer(c, "per1", "decline"),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
		expect(results.find((r) => r.status === 409)?.body.code).toBe("already_answered");
		expect(replies).toHaveLength(1);
	});

	it("says already_answered when the computer had it answered", async () => {
		const c = await computers.machine(owner);
		waiting(c, [permission(c.sessionId, "per1")]);
		c.m.onOp("permission.reply", () => ({ alreadyResolved: true }));
		const once = await listed(c, "per1", "once");
		expect(code(await answer(c, "per1", "accept", once))).toEqual([409, "already_answered"]);
	});

	it("says how to check when the computer does not answer", async () => {
		const c = await computers.machine(owner);
		waiting(c, [permission(c.sessionId, "per1")], [question(c.sessionId, "que1")]);
		const lost = () => {
			throw new OpError("unavailable", "lost", { linkLost: true });
		};
		c.m.onOp("permission.reply", lost);
		c.m.onOp("question.reply", lost);
		const once = await listed(c, "per1", "once");
		for (const res of [
			await answer(c, "per1", "accept", once),
			await answer(c, "que1", "decline"),
		]) {
			expect(code(res)).toEqual([504, "computer_did_not_answer"]);
			expect(res.body.detail).toContain("Read the approvals again");
		}
	});
});

// -- an accept is bound to what was shown -------------------------------------------------------

describe("an ask that changed under its id", () => {
	const CHANGES: Array<[string, Record<string, unknown>]> = [
		["tool", { tool: "shell" }],
		["class", { class: "edit" }],
		["readOnly", { readOnly: true }],
		["metadata", { metadata: { command: "rm -rf /" } }],
		["patterns", { patterns: ["rm -rf /"] }],
		["always", { always: ["*"] }],
		["secretKey", { secretKey: "TOKEN" }],
		["secretFile", { secretFile: "other.env" }],
	];

	it.each(CHANGES)("takes neither accept when its %s changed", async (_field, change) => {
		const c = await computers.machine(owner);
		const { asks, replies } = waiting(c, [permission(c.sessionId, "per1")]);
		const once = await listed(c, "per1", "once");
		const always = await listed(c, "per1", "always");
		Object.assign(asks.permissions[0].request, change);
		for (const content of [once, always]) {
			expect(code(await answer(c, "per1", "accept", content))).toEqual([409, "approval_changed"]);
		}
		expect(replies).toEqual([]);
	});

	it("takes neither accept when the reviewer's note changed", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(c, [permission(c.sessionId, "per1")]);
		const once = await listed(c, "per1", "once");
		setReviewNote("per1", { text: "Not sure enough.", allowed: false });
		try {
			expect(code(await answer(c, "per1", "accept", once))).toEqual([409, "approval_changed"]);
		} finally {
			clearReviewNote("per1");
		}
		expect(replies).toEqual([]);
	});

	it.each([
		["null, then absent", { secretKey: null, secretFile: null }, {}],
		["absent, then null", {}, { secretKey: null, secretFile: null }],
	])("takes a secret field as %s for the same ask", async (_name, first, then) => {
		const c = await computers.machine(owner);
		const { asks } = waiting(c, [permission(c.sessionId, "per1", first)]);
		const once = await listed(c, "per1", "once");
		asks.permissions[0].request = permission(c.sessionId, "per1", then).request;
		expect((await answer(c, "per1", "accept", once)).status).toBe(204);
	});

	it("says approval_changed to any accept without what was shown", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(
			c,
			[permission(c.sessionId, "per1")],
			[question(c.sessionId, "que1")]
		);
		for (const [id, content] of [
			["per1", undefined],
			["per1", {}],
			["per1", { scope: "once" }],
			["per1", { scope: "conversation" }],
			["que1", undefined],
			["que1", { q0: "A", q1: ["C"] }],
		] as const) {
			expect([id, content, ...code(await answer(c, id, "accept", content))]).toEqual([
				id,
				content,
				409,
				"approval_changed",
			]);
		}
		expect(replies).toEqual([]);
	});

	it("requires the listed content, and none to decline", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(c, [permission(c.sessionId, "per1")]);
		for (const content of [{ scope: "once" }, { scope: "always", shown: "else" }]) {
			expect(code(await answer(c, "per1", "accept", content))).toEqual([409, "approval_changed"]);
		}
		expect(replies).toEqual([]);
		expect((await answer(c, "per1", "decline")).status).toBe(204);
	});

	it("does not mind the order of the computer's keys", async () => {
		const c = await computers.machine(owner);
		const metadata = { command: "ls", cwd: { a: 1, b: 2 } };
		const { asks } = waiting(c, [permission(c.sessionId, "per1", { metadata })]);
		const once = await listed(c, "per1", "once");
		asks.permissions[0].request.metadata = { cwd: { b: 2, a: 1 }, command: "ls" };
		expect((await answer(c, "per1", "accept", once)).status).toBe(204);
	});

	it("is compared after a sub-agent is looked up", async () => {
		const c = await computers.machine(owner);
		const child = fakeSession("child", { parentId: c.sessionId });
		const { asks, replies } = waiting(c, [{ ...permission("child", "per1"), rootId: c.sessionId }]);
		const once = await listed(c, "per1", "once");
		c.m.onOp("session.get", () => {
			asks.permissions[0].request.metadata = { command: "rm -rf /" };
			return { session: child };
		});
		expect(code(await answer(c, "per1", "accept", once, "child"))).toEqual([
			409,
			"approval_changed",
		]);
		expect(replies).toEqual([]);
	});

	it("takes no answer to a question that changed, and still a skip", async () => {
		const c = await computers.machine(owner);
		const { asks, replies } = waiting(c, [], [question(c.sessionId, "que1")]);
		const content = { ...(await listed(c, "que1")), q0: "A", q1: ["C"] };
		asks.questions[0].request = question(c.sessionId, "que1", [
			{ question: "Delete which?", options: [{ label: "A" }] },
			{ question: "And?", options: [{ label: "C" }], multiple: true },
		]).request;
		for (const sent of [content, { q0: "A", q1: ["C"] }, undefined]) {
			expect(code(await answer(c, "que1", "accept", sent))).toEqual([409, "approval_changed"]);
		}
		expect(replies).toEqual([]);
		expect((await answer(c, "que1", "decline")).status).toBe(204);
	});
});

// -- relay tickets, and the code panel's route --------------------------------------------------

type Outcome = {
	replies: unknown[];
	ticketAtForward: string | undefined;
	ticketAfter: string | undefined;
	rows: unknown[];
};

/** One relay answer on a fresh ask, by the old route or by this one. */
async function relayOutcome(
	c: Computer,
	through: "web" | "app",
	decision: "once" | "always" | "reject",
	machineSays: "ok" | "resolved" | "fails" = "ok",
	ticket = "hash-1",
	id = "gp_relay1"
): Promise<Outcome & { status: number }> {
	await db().codeRelayTickets.deleteMany({});
	await db().codeAudit.deleteMany({});
	resetRelayViews();
	const row = await relayAsk(c, id);
	const { asks } = waiting(c, [row]);
	const replies: unknown[] = [];
	let ticketAtForward: string | undefined;
	c.m.onOp("permission.reply", async (args: unknown) => {
		replies.push(args);
		ticketAtForward = (await findTicket(c.deviceId, id))?.state;
		if (machineSays === "fails") throw new OpError("unavailable", "lost", { linkLost: true });
		asks.permissions.splice(0);
		return machineSays === "resolved" ? { alreadyResolved: true } : {};
	});
	let status: number;
	if (through === "web") {
		const path = `/api/v2/code/v1/agents/${c.sessionId}/permissions/${id}`;
		const res = await testRequest(old.POST, {
			method: "POST",
			path: `${path}?device=${c.deviceId}`,
			headers: { ...web(), "content-type": "application/json" },
			body: JSON.stringify({ decision, ...(decision === "reject" ? {} : { ticket }) }),
		});
		status = res.status;
	} else {
		const content =
			decision === "reject" ? undefined : { ...(await listed(c, id, "once")), ticket };
		status = (await answer(c, id, decision === "reject" ? "decline" : "accept", content)).status;
	}
	const rows = await db().codeAudit.find({}).toArray();
	return {
		status,
		replies,
		ticketAtForward,
		ticketAfter: (await findTicket(c.deviceId, id))?.state,
		rows: rows.map(({ action, outcome, sessionId, approvalId, name, origin }) => ({
			action,
			outcome,
			sessionId,
			approvalId,
			name,
			origin,
		})),
	};
}

describe("a call to another computer", () => {
	it.each([
		["once", "ok", "approved", "approved", ["approved"]],
		["once", "resolved", "approved", undefined, ["approved"]],
		["once", "fails", "approved", undefined, ["approved"]],
		["reject", "ok", "asked", undefined, ["rejected"]],
	] as const)(
		"%s, computer %s: mints, forwards and revokes as the code panel does",
		async (decision, machineSays, atForward, after, audited) => {
			const c = await computers.machine(owner);
			const web = await relayOutcome(c, "web", decision, machineSays);
			const app = await relayOutcome(c, "app", decision, machineSays);
			expect({ ...app, status: web.status }).toEqual(web);
			expect(app.ticketAtForward).toBe(atForward);
			expect(app.ticketAfter).toBe(after);
			expect(app.rows.map((r) => (r as { outcome: string }).outcome)).toEqual(audited);
			expect(app.status).toBe(machineSays === "ok" ? 204 : machineSays === "resolved" ? 409 : 504);
		}
	);

	it("records that an app answered", async () => {
		const c = await computers.machine(owner);
		await relayOutcome(c, "app", "once");
		const row = await db().codeAudit.findOne({ action: "coord.approval" });
		const signedIn = await db().appSignIns.findOne({ userId: owner.user._id });
		expect(row?.appSignInId).toBe(signedIn?._id.toString());
		await relayOutcome(c, "app", "reject");
		expect((await db().codeAudit.findOne({}))?.appSignInId).toBeDefined();
		await relayOutcome(c, "web", "once");
		expect((await db().codeAudit.findOne({}))?.appSignInId).toBeUndefined();
	});

	it("is refused when the card changed: another hash, or the id asked again", async () => {
		const c = await computers.machine(owner);
		const { replies } = waiting(c, [await relayAsk(c)]);
		const once = await listed(c, "gp_relay1", "once");
		const content = { ...once, ticket: "stale" };
		expect(code(await answer(c, "gp_relay1", "accept", content))).toEqual([
			409,
			"approval_changed",
		]);
		expect(code(await answer(c, "gp_relay1", "accept", { scope: "once" }))).toEqual([
			409,
			"approval_changed",
		]);
		expect(code(await answer(c, "gp_relay1", "accept", { scope: "always" }))).toEqual([
			409,
			"approval_changed",
		]);
		await spoilTicket(c.deviceId, "gp_relay1");
		resetRelayViews();
		expect(code(await answer(c, "gp_relay1", "accept", once))).toEqual([409, "approval_changed"]);
		expect(replies).toEqual([]);
		expect(await db().codeAudit.countDocuments()).toBe(0);
	});

	it.each(["a reply got no answer", "it expired"])(
		"cannot be allowed once its ticket is gone: %s",
		async (why) => {
			const c = await computers.machine(owner);
			const { replies } = waiting(c, [await relayAsk(c)]);
			const once = await listed(c, "gp_relay1", "once");
			if (why === "it expired") {
				await db().codeRelayTickets.updateMany({}, { $set: { expiresAt: new Date(0) } });
			} else {
				c.m.onOp("permission.reply", (args: unknown) => {
					replies.push(["permission.reply", args as Record<string, unknown>]);
					throw new OpError("unavailable", "lost", { linkLost: true });
				});
				expect(code(await answer(c, "gp_relay1", "accept", once))).toEqual([
					504,
					"computer_did_not_answer",
				]);
			}
			const sent = replies.length;
			const [item] = await list(c);
			expect(item.actions.map((a: { action: string }) => a.action)).toEqual(["decline"]);
			expect(code(await answer(c, "gp_relay1", "accept", once))).toEqual([409, "approval_changed"]);
			expect(replies).toHaveLength(sent);
		}
	);

	it("cannot be allowed without a record of it", async () => {
		const c = await computers.machine(owner);
		const row = permission(c.sessionId, "gp_unknown", {
			tool: "session_send",
			metadata: { relay: true },
		});
		const { replies } = waiting(c, [row]);
		const [item] = await list(c);
		expect(item.actions.map((a: { action: string }) => a.action)).toEqual(["decline"]);
		expect(code(await answer(c, "gp_unknown", "accept", { scope: "once" }))).toEqual([
			409,
			"approval_changed",
		]);
		expect(replies).toEqual([]);
	});

	it("leaves a plain approval with no ticket and no audit row, as the code panel does", async () => {
		const c = await computers.machine(owner);
		waiting(c, [permission(c.sessionId, "per1")]);
		const always = await listed(c, "per1", "always");
		expect((await answer(c, "per1", "accept", always)).status).toBe(204);
		expect(await db().codeAudit.countDocuments()).toBe(0);
		expect(await db().codeRelayTickets.countDocuments()).toBe(0);
	});
});

// -- rules --------------------------------------------------------------------------------------

describe("rules", () => {
	const saved = { id: "ex1", permission: "bash", patterns: ["ls"], sessionId: "root" };

	it("shows them and forgets one, with the code panel's audit row", async () => {
		const c = await computers.machine(owner);
		c.m.model.savedApprovals = [saved, { ...saved, id: "ex2" }];
		c.m.model.permissionCeiling = { bash: "ask" };
		const input = { computerId: c.deviceId, agentId: c.sessionId };
		const res = await api(rules.GET, input, token);
		expect(res.body).toMatchObject({
			permissions: "ask",
			ceiling: { bash: "ask" },
			exceptions: [{ id: "ex1", agentId: "root", patterns: ["ls"] }, { id: "ex2" }],
		});
		expect(res.body.exceptions[0]).not.toHaveProperty("sessionId");

		const byWeb = await testRequest(old.DELETE, {
			method: "DELETE",
			path: `/api/v2/code/v1/agents/${c.sessionId}/permission-approvals/ex1?device=${c.deviceId}`,
			headers: web(),
		});
		expect(byWeb.status).toBe(200);
		expect((await api(rules.DELETE, { ...input, ruleId: "ex2" }, token)).status).toBe(204);
		expect(code(await api(rules.DELETE, { ...input, ruleId: "ex2" }, token))).toEqual([
			404,
			"not_found",
		]);
		const rows = await db().codeAudit.find({}).sort({ at: 1, _id: 1 }).toArray();
		expect(
			rows.map((r) => [r.action, r.approvalId, r.sessionId, r.outcome, Boolean(r.appSignInId)])
		).toEqual([
			["permission.saved.remove", "ex1", c.sessionId, "removed", false],
			["permission.saved.remove", "ex2", c.sessionId, "removed", true],
			["permission.saved.remove", "ex2", c.sessionId, "refused", true],
		]);
	});
});
