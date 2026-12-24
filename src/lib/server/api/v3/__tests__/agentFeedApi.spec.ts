/**
 * Agent sessions in `GET /api/v3/events`, against fake computers over a real WebSocket: what is
 * reported, in what order, to whom, and what leaves.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { isDeepStrictEqual } from "node:util";

const statesRead = vi.hoisted(() => ({ times: 0 }));
vi.mock("#lib/server/code/agentFeed.ts", async (original) => {
	const feed = await original<typeof import("#lib/server/code/agentFeed.ts")>();
	return {
		...feed,
		agentFeedStates: (deviceId: string) => {
			statesRead.times++;
			return feed.agentFeedStates(deviceId);
		},
	};
});
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => true,
	localConnectorsEnabled: () => true,
	localConnectorsAccessFor: async () => "ok" as const,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewaySession.ts")>()),
	gatewaySessionCheck: async () => undefined,
}));
// The reviewer hands every ask straight to the user, but those the spec releases itself.
vi.mock("#lib/server/review/service.ts", async () => {
	const { releaseAsk } = await import("#lib/server/review/wording.ts");
	return {
		reviewPermissionAsk: async (
			_user: unknown,
			_device: unknown,
			{ event }: { event: { request: { id: string } } }
		) => {
			if (!event.request.id.startsWith("held")) releaseAsk(event.request.id);
		},
	};
});

const database = await import("#lib/server/database.ts");
await database.ready;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { api, appToken, fakeComputers, fakeSession } = await import("./fakeComputers.ts");
const { eventReader, twoUsers } = await import("./apiHarness.ts");
const { eventStream } = await import("../events.ts");
const { eventSchemas } = await import("#lib/api/v3/events.ts");
const { releaseAsk, setReviewNote, clearReviewNote } =
	await import("#lib/server/review/wording.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { MachineLink } = await import("#lib/server/code/machines.ts");
const { removeOwnedDevice } = await import("#lib/server/code/removeDevice.ts");
const { setAgentUse } = await import("#lib/server/code/agentUse.ts");
const { agentFeedOf } = await import("#lib/server/code/agentFeed.ts");
const { keysOfUser } = await import("#lib/server/identity/personKey.ts");
const { STEP_UP_WINDOW_MS } = await import("#lib/server/code/stepUp.ts");
const sessionsRoute = await import("../../../../../routes/api/v3/agents/+server.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const old = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");
const approvalsRoute = await import("../../../../../routes/api/v3/agents/approvals/+server.ts");
const handoffRoute = await import("../../../../../routes/api/v3/agents/handoff/+server.ts");
const workspacesRoute = await import("../../../../../routes/api/v3/workspaces/+server.ts");

type User = Awaited<ReturnType<typeof twoUsers>>["owner"];
type Computers = Awaited<ReturnType<typeof fakeComputers>>;
type Fake = Awaited<ReturnType<Computers["machine"]>>["m"];

let computers: Computers;
let owner: User;
let stranger: User;
const stops: (() => void)[] = [];

beforeAll(async () => {
	computers = await fakeComputers();
}, 30_000);
afterAll(() => computers.stop());
beforeEach(async () => {
	({ owner, stranger } = await twoUsers());
});
afterEach(async () => {
	for (const stop of stops.splice(0)) stop();
	await computers.closeMachines();
	await cleanupTestData();
});

const open = (locals: App.Locals) => {
	const stop = new AbortController();
	const res = eventStream(
		new Request("http://localhost/api/v3/events", { signal: stop.signal }),
		locals,
		{ minGapMs: 0 }
	);
	stops.push(() => stop.abort());
	return eventReader(res);
};
const recent = (user: User) => ({ ...user.locals, authTime: new Date() });
/** Until the computers have answered what they were asked. */
const filled = (user: User, n: number) =>
	vi.waitFor(() => expect(agentFeedOf(keysOfUser(user.user).map(String)).agents.size).toBe(n));

type Stream = ReturnType<typeof open>;

/** The next event about agents, checked against its published schema; computers' are passed over. */
async function next(stream: Stream, timeoutMs?: number) {
	for (;;) {
		const got = await stream.next(timeoutMs);
		if (got === "closed") return got;
		if (got.event === "computer") continue;
		const schema = eventSchemas[got.event as keyof typeof eventSchemas];
		expect(schema.safeParse(got.data).error).toBeUndefined();
		return got;
	}
}
const snapshotOf = async (stream: Stream) => {
	const got = await next(stream);
	if (got === "closed") throw new Error("closed");
	expect(got.event).toBe("snapshot");
	return got.data as { agents?: object[]; agentApprovals?: object[] };
};
const take = async (stream: Stream, n: number) => {
	const events = [];
	for (let i = 0; i < n; i++) {
		const got = await next(stream);
		if (got === "closed") throw new Error("closed");
		events.push([got.event, got.data]);
	}
	return events;
};
const quiet = (stream: Stream) => expect(next(stream, 400)).rejects.toThrow("no event");

const status = (m: Fake, sessionId: string, value: "busy" | "idle" | "error", root?: string) =>
	m.pushEvent(sessionId, { kind: "status", status: value }, root);
const asked = (m: Fake, sessionId: string, id: string, root?: string) =>
	m.pushEvent(
		sessionId,
		{
			kind: "permission.asked",
			request: {
				id,
				sessionId,
				tool: "bash",
				title: "run",
				patterns: ["rm -rf build"],
				metadata: { command: "rm -rf build" },
				always: [],
			},
		},
		root
	);
const replied = (m: Fake, sessionId: string, id: string, root?: string) =>
	m.pushEvent(
		sessionId,
		{ kind: "permission.replied", requestId: id, decision: "once", by: "user" },
		root
	);

/** What a computer says it has going when it is asked. */
const going =
	(sessions: Record<string, unknown>[], permissions: object[] = [], questions: object[] = []) =>
	(m: Fake) => {
		m.onOp("session.list", () => ({ sessions }));
		m.onOp("permissions.pending", () => ({ permissions, questions }));
	};
const row = (sessionId: string, id: string, rootId = sessionId) => ({
	sessionId,
	rootId,
	workspaceId: "ws1",
	sessionTitle: "secret title",
	request: { id, sessionId, tool: "bash", title: "run", patterns: [], metadata: {}, always: [] },
});

const agent = (computerId: string, agentId: string, state: string) => [
	"agent",
	{ computerId, agentId, state },
];
const approval = (computerId: string, agentId: string, id: string, state: string) => [
	"agent_approval",
	{ id, computerId, agentId, state },
];

describe("agent sessions in the event feed", () => {
	it("follows a turn: ask, answer, finish, sub-agents under their root, ids and states only", async () => {
		const { m, deviceId: c, sessionId: s } = await computers.machine(owner);
		const stream = open(recent(owner));
		expect(await snapshotOf(stream)).toMatchObject({ agents: [], agentApprovals: [] });

		status(m, s, "busy");
		expect(await take(stream, 1)).toEqual([agent(c, s, "running")]);
		status(m, "child", "busy", s);
		status(m, s, "idle");
		await quiet(stream);
		asked(m, "child", "p1", s);
		expect(await take(stream, 2)).toEqual([
			approval(c, "child", "p1", "open"),
			agent(c, s, "waiting_approval"),
		]);
		replied(m, "child", "p1", s);
		expect(await take(stream, 2)).toEqual([
			approval(c, "child", "p1", "closed"),
			agent(c, s, "running"),
		]);
		m.pushEvent(
			s,
			{
				kind: "question.asked",
				request: { id: "q1", questions: [{ question: "private?", options: [] }] },
			},
			s
		);
		expect(await take(stream, 2)).toEqual([
			approval(c, s, "q1", "open"),
			agent(c, s, "waiting_approval"),
		]);
		m.pushEvent(s, { kind: "question.resolved", requestId: "q1", rejected: true }, s);
		await take(stream, 2);
		status(m, "child", "idle", s);
		expect(await take(stream, 1)).toEqual([agent(c, s, "idle")]);
		status(m, s, "error");
		expect(await take(stream, 1)).toEqual([agent(c, s, "error")]);
		expect((await snapshotOf(open(recent(owner)))).agents).toEqual([
			{ computerId: c, agentId: s, state: "error" },
		]);
		status(m, s, "idle");
		await quiet(stream);
		status(m, s, "busy");
		expect(await take(stream, 1)).toEqual([agent(c, s, "running")]);
		status(m, s, "idle");
		expect(await take(stream, 1)).toEqual([agent(c, s, "idle")]);
	}, 30_000);

	it("shows a held ask only once released, and never one the reviewer allowed", async () => {
		const { m, deviceId: c, sessionId: s } = await computers.machine(owner);
		const stream = open(recent(owner));
		await snapshotOf(stream);
		status(m, s, "busy");
		await take(stream, 1);
		asked(m, s, "held-1");
		await quiet(stream);
		expect((await snapshotOf(open(recent(owner)))).agentApprovals).toEqual([]);
		releaseAsk("held-1");
		expect(await take(stream, 2)).toEqual([
			approval(c, s, "held-1", "open"),
			agent(c, s, "waiting_approval"),
		]);

		setReviewNote("held-2", { text: "allowed", allowed: true });
		asked(m, s, "held-2");
		releaseAsk("held-2");
		await quiet(stream);
		clearReviewNote("held-2");
	}, 30_000);

	it("fills from the computer when it connects, with the ids the approvals list uses", async () => {
		const permissions = [row("kid", "p1", "root")];
		const questions = [
			{
				...row("root", "q1"),
				request: { id: "q1", questions: [{ question: "?", options: [{ label: "A" }] }] },
			},
		];
		const sessions = [
			fakeSession("root"),
			fakeSession("kid", { status: "busy", parentId: "root", rootId: "root" }),
			fakeSession("other", { status: "busy" }),
			fakeSession("quiet"),
		];
		const { deviceId: c } = await computers.machine(
			owner,
			{},
			going(sessions, permissions, questions)
		);
		await filled(owner, 2);
		await database.collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date() } }
		);
		const token = await appToken(owner);
		const listed = await api(approvalsRoute.GET, { computerId: c }, token);
		expect([listed.status, listed.body.detail]).toEqual([200, undefined]);
		const stream = open(recent(owner));
		const snapshot = await snapshotOf(stream);
		expect(snapshot.agents).toEqual([
			{ computerId: c, agentId: "root", state: "waiting_approval" },
			{ computerId: c, agentId: "other", state: "running" },
		]);
		expect(snapshot.agentApprovals).toEqual(
			listed.body.items.map((i: { id: string; agentId: string }) => ({
				id: i.id,
				computerId: c,
				agentId: i.agentId,
			}))
		);
		expect(JSON.stringify(snapshot)).not.toMatch(/secret title|bash/);
	}, 30_000);

	it("empties when the computer disconnects and gives the current state when it is back", async () => {
		const busy = [fakeSession("a", { status: "busy" })];
		const {
			m,
			deviceId: c,
			reconnect,
		} = await computers.machine(owner, {}, going(busy, [row("a", "p1")]));
		await filled(owner, 1);
		const stream = open(recent(owner));
		await snapshotOf(stream);
		m.close();
		expect(await take(stream, 2)).toEqual([
			approval(c, "a", "p1", "closed"),
			agent(c, "a", "gone"),
		]);
		expect(await snapshotOf(open(recent(owner)))).toMatchObject({
			agents: [],
			agentApprovals: [],
		});
		// Answered while it was away.
		await reconnect(going(busy));
		expect(await take(stream, 1)).toEqual([agent(c, "a", "running")]);
	}, 30_000);

	it("takes away what is deleted, archived, removed or no longer used for agents", async () => {
		const sessions = (ws: string) => [
			fakeSession("a", { status: "busy" }),
			fakeSession("b", { status: "busy", workspaceId: ws }),
		];
		const first = await computers.machine(owner, {}, (m) => {
			m.model.sessions.push(...sessions("ws2"));
		});
		const c = first.deviceId;
		await filled(owner, 2);
		await database.collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date() } }
		);
		const token = await appToken(owner);
		const stream = open(recent(owner));
		expect((await snapshotOf(stream)).agents).toHaveLength(2);

		expect((await api(sessionsRoute.DELETE, { computerId: c, agentId: "a" }, token)).status).toBe(
			204
		);
		expect(await take(stream, 1)).toEqual([agent(c, "a", "gone")]);
		const archived = await api(
			workspacesRoute.DELETE,
			{ computerId: c, workspaceId: "ws2" },
			token
		);
		expect(archived.status).toBe(204);
		// Said as it was at once, and gone once the computer's list lacks it.
		let [said] = await take(stream, 1);
		if (isDeepStrictEqual(said, agent(c, "b", "running"))) [said] = await take(stream, 1);
		expect(said).toEqual(agent(c, "b", "gone"));

		const second = await computers.machine(
			owner,
			{},
			going([fakeSession("s2", { status: "busy" })])
		);
		expect(await take(stream, 1)).toEqual([agent(second.deviceId, "s2", "running")]);
		await removeOwnedDevice(owner.user._id, second.deviceId);
		expect(await take(stream, 1)).toEqual([agent(second.deviceId, "s2", "gone")]);

		const third = await computers.machine(
			owner,
			{},
			going([fakeSession("s3", { status: "busy" })])
		);
		await take(stream, 1);
		expect(await setAgentUse(owner.user._id, third.deviceId, false, owner.locals)).toEqual({
			ok: true,
		});
		expect(await take(stream, 1)).toEqual([agent(third.deviceId, "s3", "gone")]);
		// Back as a computer for connectors only: nothing of agents is asked of it or taken from it.
		const back = await third.reconnect(going([fakeSession("s3", { status: "busy" })]));
		status(back, "s3", "busy");
		await quiet(stream);
	}, 30_000);

	it("never shows another user's computer", async () => {
		const theirs = await computers.machine(
			stranger,
			{},
			going([fakeSession("x", { status: "busy" })], [row("x", "p9")])
		);
		const stream = open(recent(owner));
		expect(await snapshotOf(stream)).toMatchObject({ agents: [], agentApprovals: [] });
		await filled(stranger, 1);
		status(theirs.m, "y", "busy");
		asked(theirs.m, "y", "p10");
		await quiet(stream);
		expect((await snapshotOf(open(recent(stranger)))).agents).toHaveLength(2);
	}, 30_000);

	it("gives an old sign-in nothing of agents, and tells a stream when its sign-in grows old", async () => {
		const { m, sessionId: s, deviceId: c } = await computers.machine(owner);
		const old = open({ ...owner.locals, authTime: new Date(Date.now() - STEP_UP_WINDOW_MS - 1) });
		const snapshot = await snapshotOf(old);
		expect(snapshot).not.toHaveProperty("agents");
		expect(snapshot).not.toHaveProperty("agentApprovals");

		const ageing = open({
			...owner.locals,
			authTime: new Date(Date.now() - STEP_UP_WINDOW_MS + 1500),
		});
		expect((await snapshotOf(ageing)).agents).toEqual([]);
		status(m, s, "busy");
		expect(await take(ageing, 1)).toEqual([agent(c, s, "running")]);
		expect(await take(ageing, 1)).toEqual([["reauth_required", { code: "reauth_required" }]]);
		asked(m, s, "p1");
		releaseAsk("p1");
		await quiet(ageing);
		await quiet(old);
	}, 30_000);

	it("ends the stream when the app's sign-in is removed", async () => {
		await computers.machine(owner, {}, going([fakeSession("a", { status: "busy" })]));
		await filled(owner, 1);
		const tokens = await signIn(owner.user._id);
		const stream = open({
			...recent(owner),
			appSignIn: { id: tokens.signInId, appName: "a", deviceName: "d" },
		});
		expect((await snapshotOf(stream)).agents).toHaveLength(1);
		await endAppSignIn(new ObjectId(tokens.signInId), "removed");
		expect(await next(stream)).toBe("closed");
	}, 30_000);

	it("says error for a failed turn, and on the agents list what the feed counts", async () => {
		const sessions = [
			fakeSession("root"),
			fakeSession("kid", { parentId: "root", rootId: "root" }),
		];
		const { m, deviceId: c } = await computers.machine(owner, {}, going(sessions));
		const stream = open(recent(owner));
		await snapshotOf(stream);
		status(m, "root", "busy");
		expect(await take(stream, 1)).toEqual([agent(c, "root", "running")]);
		// As galopin's engines report a failed turn: no status says `error`.
		m.pushEvent("root", { kind: "error", message: "boom" }, "root");
		status(m, "root", "idle");
		expect(await take(stream, 1)).toEqual([agent(c, "root", "error")]);

		status(m, "kid", "busy", "root");
		expect(await take(stream, 1)).toEqual([agent(c, "root", "running")]);
		await database.collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date() } }
		);
		const token = await appToken(owner);
		statesRead.times = 0;
		const listed = await api(sessionsRoute.GET, { computerId: c }, token);
		// The computer's state is worked out once for the list, not once per session.
		expect(statesRead.times).toBe(1);
		const states = listed.body.items.map((a: { id: string; state: string; treeState?: string }) => [
			a.id,
			a.state,
			a.treeState,
		]);
		expect(states.sort()).toEqual([
			["kid", "idle", undefined],
			["root", "idle", "running"],
		]);
	}, 30_000);

	it("asks a newly confirmed computer only after it has heard that it is", async () => {
		const { m } = await computers.machine(owner, {}, (fake) => {
			fake.onOp("session.list", () => ({ sessions: [fakeSession("a", { status: "busy" })] }));
		});
		await filled(owner, 1);
		// `settled` forgets the two reads and nothing else.
		m.opLog.push({ op: "session.list", args: {} }, { op: "session.abort", args: {} });
		m.opLog.push({ op: "permissions.pending", args: {} });
		await m.settled();
		expect(m.opLog.map((sent) => sent.op)).toEqual(["session.abort"]);
	}, 30_000);

	it("does not wait for a computer that is slow to answer, and keeps what happened meanwhile", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const { m, deviceId: c } = await computers.machine(owner, {}, (fake) => {
			fake.onOp("session.list", () => new Promise((resolve) => (answer = resolve)));
		});
		const stream = open(recent(owner));
		expect(await snapshotOf(stream)).toMatchObject({ agents: [] });
		status(m, "a", "busy");
		status(m, "b", "busy");
		expect(await take(stream, 2)).toEqual([agent(c, "a", "running"), agent(c, "b", "running")]);
		status(m, "b", "idle");
		expect(await take(stream, 1)).toEqual([agent(c, "b", "idle")]);
		// The answer was made before the last of those, and names one more.
		answer({
			sessions: ["a", "b", "d"].map((id) => fakeSession(id, { status: "busy" })),
		});
		expect(await take(stream, 1)).toEqual([agent(c, "d", "running")]);
		await quiet(stream);
	}, 30_000);

	it("says a session again when it is new, renamed or deleted, though its state is the same", async () => {
		const { m, deviceId: c, sessionId: s } = await computers.machine(owner);
		await database.collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date() } }
		);
		const token = await appToken(owner);
		const stream = open(recent(owner));
		await snapshotOf(stream);
		const heard = (id: string, title: string, root?: string) =>
			m.pushEvent(id, { kind: "session", session: fakeSession(id, { title }) }, root);

		// Created, then heard of again unchanged, then renamed by its engine.
		heard("n", "New");
		expect(await take(stream, 1)).toEqual([agent(c, "n", "idle")]);
		heard("n", "New");
		await quiet(stream);
		heard("n", "Named");
		expect(await take(stream, 1)).toEqual([agent(c, "n", "idle")]);

		// A sub-agent counts for its root, and a running root keeps its state.
		status(m, "n", "busy");
		expect(await take(stream, 1)).toEqual([agent(c, "n", "running")]);
		heard("kid", "Task", "n");
		expect(await take(stream, 1)).toEqual([agent(c, "n", "running")]);
		status(m, "n", "idle");
		expect(await take(stream, 1)).toEqual([agent(c, "n", "idle")]);

		// Created and forked here, which this computer sends no event for either.
		const link = new MachineLink(c);
		const { session: made } = await link.sessionCreate({ workspaceId: "ws1", title: "Made" });
		expect(await take(stream, 1)).toEqual([agent(c, made.id, "idle")]);
		heard(made.id, "Made");
		await quiet(stream);
		m.onOp("session.fork", () => ({ session: fakeSession("fork") }));
		await link.sessionFork({ sessionId: made.id });
		expect(await take(stream, 1)).toEqual([agent(c, "fork", "idle")]);

		// Renames made here, which this computer sends no event for.
		m.model.sessions.push(fakeSession("acp"));
		const input = { computerId: c, agentId: "acp" };
		expect((await api(sessionsRoute.PATCH, { ...input, name: "One" }, token)).status).toBe(204);
		expect(await take(stream, 1)).toEqual([agent(c, "acp", "idle")]);
		const renamed = await testRequest(old.POST, {
			path: `/api/v2/code/v1/agents/${s}/name?device=${c}`,
			method: "POST",
			headers: {
				cookie: owner.cookie,
				origin: TEST_ORIGIN,
				"content-type": "application/json",
			},
			body: JSON.stringify({ name: "Two" }),
		});
		expect(renamed.status).toBe(200);
		expect(await take(stream, 1)).toEqual([agent(c, s, "idle")]);

		// Deleted while idle.
		expect((await api(sessionsRoute.DELETE, input, token)).status).toBe(204);
		expect(await take(stream, 1)).toEqual([agent(c, "acp", "gone")]);
		await quiet(stream);
	}, 30_000);

	it("says a forked session is gone when the handoff that made it fails and removes it", async () => {
		const { m, deviceId: c, sessionId: s } = await computers.machine(owner);
		await database.collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date() } }
		);
		const token = await appToken(owner);
		const stream = open(recent(owner));
		await snapshotOf(stream);
		m.onOp("session.fork", () => {
			const session = fakeSession("fork");
			m.model.sessions.push(session);
			return { session };
		});
		let fail: () => void = () => undefined;
		m.onOp(
			"session.prompt",
			() => new Promise((_, reject) => (fail = () => reject(new OpError("unavailable", "no"))))
		);
		const handed = api(
			handoffRoute.POST,
			{ computerId: c, agentId: s, prompt: "go", carry: false, native: true },
			token
		);
		expect(await take(stream, 1)).toEqual([agent(c, "fork", "idle")]);
		await vi.waitFor(() => expect(m.opLog.some((o) => o.op === "session.prompt")).toBe(true));
		fail();
		expect((await handed).status).toBeGreaterThanOrEqual(400);
		expect(await take(stream, 1)).toEqual([agent(c, "fork", "gone")]);
	}, 30_000);

	it("asks a computer for its sessions once a folder is added", async () => {
		const { m, deviceId: c } = await computers.machine(owner);
		const link = new MachineLink(c);
		m.opLog.length = 0;
		await link.workspaceCreate({ path: "/tmp/again" });
		await vi.waitFor(() => expect(m.opLog.map((o) => o.op)).toContain("session.list"));
	}, 30_000);
});
