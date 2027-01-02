/**
 * A chat owns the sessions it started: what deleting or archiving it does to them, and "keep as its
 * own session". Through the `/api/v3` routes, against fake computers over a real WebSocket and real
 * Mongo.
 */
import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OpError } from "#lib/types/machineProtocol.ts";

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
const { call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const { fakeComputers, fakeSession } = await import("./fakeComputers.ts");
const { writeOwnerKey } = await import("#lib/server/identity/personKey.ts");
const { isMachineOnline } = await import("#lib/server/code/machines.ts");
const { deletingChats, kickSessionRemovals, runSessionRemovals, withoutQueued, GIVE_UP_AFTER_MS } =
	await import("#lib/server/code/sessionRemovals.ts");
const { agentFeedOf } = await import("#lib/server/code/agentFeed.ts");
const { pendingAsks } = await import("#lib/server/code/panel/approvals.ts");
const { MachineLink } = await import("#lib/server/code/machines.ts");
const { forcePersonKeyStateForTests } = await import("#lib/server/identity/personKey.ts");
const v3Agents = await import("../../../../../routes/api/v3/agents/+server.ts");
const workspaceAgents =
	await import("../../../../../routes/api/v2/code/v1/workspaces/[id=codeId]/agents/+server.ts");
const { registerVersion } = await import("#lib/server/transfer/fileRegistry.ts");
const { allArtifacts } = await import("#lib/server/artifactsList.ts");
const { rememberChat } = await import("#lib/server/code/chatWake.ts");
const { forgetEarlierSession } = await import("#lib/server/code/reusedSessionId.ts");
const { runErasure } = await import("#lib/server/identity/erasure.ts");
const one = await import("../../../../../routes/api/v3/conversations/[id]/+server.ts");
const many = await import("../../../../../routes/api/v3/conversations/+server.ts");
const projects = await import("../../../../../routes/api/v3/projects/[id]/+server.ts");
const links = await import("../../../../../routes/api/v3/agents/conversations/+server.ts");
const startedRoute = await import("../../../../../routes/api/v3/agents/started/+server.ts");

type User = Awaited<ReturnType<typeof twoUsers>>["owner"];
type Computers = Awaited<ReturnType<typeof fakeComputers>>;
type Machine = Awaited<ReturnType<Computers["machine"]>>["m"];

let computers: Computers;
let owner: User;

beforeAll(async () => {
	await ready;
	computers = await fakeComputers();
});
afterAll(async () => {
	await computers.stop();
});
beforeEach(async () => {
	flags.access = true;
	({ owner } = await twoUsers());
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
});
afterEach(async () => {
	vi.restoreAllMocks();
	forcePersonKeyStateForTests(undefined);
	await db().agentSessionRemovals.deleteMany({});
	await kickSessionRemovals();
	await computers.closeMachines();
	for (const name of [
		"agentSessionChats",
		"agentSessionRemovals",
		"codeAudit",
		"codeDevices",
		"codeMessageOrigins",
		"projects",
	] as const) {
		await db()[name].deleteMany({});
	}
	await cleanupTestData();
});

const chat = async (extra: object = {}) =>
	conversationOf(owner, { userId: await writeOwnerKey(owner.user._id), ...extra });
const chatExists = async (id: ObjectId) =>
	(await db().conversations.countDocuments({ _id: id })) === 1;

/** The row a chat's `agent_start` (or, with `started: false`, `agent_send`) writes. */
async function prompted(deviceId: string, sessionId: string, id: ObjectId, started = true) {
	await rememberChat(await writeOwnerKey(owner.user._id), {
		deviceId,
		sessionId,
		conversationId: id,
		started,
		workspaceId: "ws1",
		title: "Stored",
		machine: "Fake",
		workspace: "repo",
	});
}

const computer = () => computers.machine(owner);
const ids = (m: Machine) => m.model.sessions.map((s) => s.id).sort();
const deletes = (m: Machine) =>
	m.opLog
		.filter((o) => o.op === "session.delete")
		.map((o) => (o.args as { sessionId: string }).sessionId);
const queue = () => db().agentSessionRemovals.find({}).toArray();
const spawnedBy = (sessionId: string) => ({ spawnedBy: { sessionId, title: "t" } });
const later = (days: number) => () => new Date(Date.now() + days * 86_400_000);

async function deleteChat(id: ObjectId, agents?: "delete" | "keep") {
	const res = await call(one.DELETE, owner, {
		params: { id: String(id) },
		query: agents ? `agents=${agents}` : "",
	});
	// The route does not wait for the computer; the test does.
	await kickSessionRemovals();
	return res;
}

async function waitOffline(deviceId: string) {
	await vi.waitFor(() => expect(isMachineOnline(deviceId)).toBe(false));
}

const listedLinks = async (query = "") =>
	(await call(links.GET, owner, { query })).body.links ??
	(await call(links.GET, owner, { query })).body.items;

/** A chat that started the computer's session, which started another. */
async function owning() {
	const c = await computer();
	c.m.model.sessions.push(fakeSession("child", spawnedBy(c.sessionId)), fakeSession("mine"));
	const id = await chat();
	await prompted(c.deviceId, c.sessionId, id);
	return { ...c, id };
}

describe("how long a link lasts", () => {
	it("is as long as the chat for an owned one, and 30 days from a prompt for another", async () => {
		const { deviceId, sessionId } = await computer();
		const id = await chat();
		const read = (session: string) => db().agentSessionChats.findOne({ sessionId: session });
		await prompted(deviceId, sessionId, id);
		await prompted(deviceId, sessionId, await chat(), false);
		expect(await read(sessionId)).not.toHaveProperty("expiresAt");
		expect((await read(sessionId))?.startedIn).toEqual(id);

		await prompted(deviceId, "other", id, false);
		const first = (await read("other"))?.expiresAt?.getTime() ?? 0;
		expect(first).toBeGreaterThan(Date.now() + 29 * 86_400_000);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await prompted(deviceId, "other", id, false);
		expect((await read("other"))?.expiresAt?.getTime()).toBeGreaterThan(first);
	});
});

describe("deleting a chat", () => {
	it("deletes what it owns, what those started first, and nothing else", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		m.model.sessions.push(fakeSession("others"), fakeSession("messaged"));
		await prompted(deviceId, "others", await chat());
		await prompted(deviceId, "messaged", id, false);

		expect((await deleteChat(id, "delete")).status).toBe(204);

		expect(await chatExists(id)).toBe(false);
		expect(deletes(m)).toEqual(["child", sessionId]);
		expect(ids(m)).toEqual(["messaged", "mine", "others"]);
		expect(await queue()).toEqual([]);
		const audit = await db().codeAudit.find({ action: "agent.delete" }).toArray();
		expect(audit.map((a) => [a.sessionId, a.outcome]).sort()).toEqual([
			["child", "ok"],
			[sessionId, "ok"],
		]);
	});

	it("treats the sessions of its sub-chats as its own", async () => {
		const { m, sessionId, id } = await owning();
		m.model.sessions.push(fakeSession("subs"));
		const deviceId = (await db().agentSessionChats.findOne({ sessionId }))?.deviceId as string;
		const sub = await chat({ parentConversationId: id });
		await prompted(deviceId, "subs", sub);

		// Offered with the parent, in whose name the dialog asks.
		const started = await call(startedRoute.GET, owner, { query: `conversationIds=${id}` });
		expect(
			started.body.items
				.map((i: { agentId: string; conversationId: string }) => [i.agentId, i.conversationId])
				.sort()
		).toEqual(["child", sessionId, "subs"].sort().map((agent) => [agent, String(id)]));

		expect((await deleteChat(id, "delete")).status).toBe(204);
		expect(await chatExists(sub)).toBe(false);
		expect(deletes(m).sort()).toEqual(["child", "subs", sessionId].sort());
		expect(ids(m)).toEqual(["mine"]);
	});

	it.each([[undefined], ["keep" as const]])(
		"keeps the sessions as their own with agents=%s",
		async (agents) => {
			const { m, sessionId, id } = await owning();
			expect((await deleteChat(id, agents)).status).toBe(204);
			expect(await chatExists(id)).toBe(false);
			expect(deletes(m)).toEqual([]);
			expect(await queue()).toEqual([]);
			const row = await db().agentSessionChats.findOne({ sessionId });
			expect(row?.startedIn).toBeNull();
			expect(row?.expiresAt).toBeInstanceOf(Date);
		}
	);

	it("keeps them for a user who no longer has coding agents", async () => {
		const { m, id } = await owning();
		flags.access = false;
		expect((await deleteChat(id, "delete")).status).toBe(204);
		expect(deletes(m)).toEqual([]);
		expect(await queue()).toEqual([]);
	});

	it("needs a recent sign-in only when there are sessions to delete", async () => {
		const { id } = await owning();
		await db().sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { authTime: new Date(Date.now() - 30 * 86_400_000) } }
		);
		expect((await deleteChat(id, "delete")).body.code).toBe("reauth_required");
		expect(await chatExists(id)).toBe(true);
		expect(await queue()).toEqual([]);
		expect((await deleteChat(await chat(), "delete")).status).toBe(204);
	});

	it("is not deleted when the queue cannot be written", async () => {
		const { m, sessionId, id } = await owning();
		vi.spyOn(db().agentSessionRemovals, "insertOne").mockRejectedValueOnce(new Error("down"));
		expect((await deleteChat(id, "delete")).status).toBe(500);
		expect(await chatExists(id)).toBe(true);
		expect(await queue()).toEqual([]);
		expect(deletes(m)).toEqual([]);
		expect((await db().agentSessionChats.findOne({ sessionId }))?.startedIn).toEqual(id);
	});

	it("does the same for all chats at once", async () => {
		const { m, deviceId, sessionId } = await owning();
		m.model.sessions.push(fakeSession("second"));
		await prompted(deviceId, "second", await chat({ archivedAt: new Date() }));
		const res = await call(many.DELETE, owner, { query: "confirm=delete-all&agents=delete" });
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		await kickSessionRemovals();
		expect(deletes(m).sort()).toEqual(["child", "second", sessionId].sort());
		expect(ids(m)).toEqual(["mine"]);
	});

	it.each([
		["", true],
		["keepConversations=true&", false],
	])("in a project (%s) deletes what goes with it", async (keep, goes) => {
		const { m, deviceId, sessionId } = await computer();
		const projectId = new ObjectId();
		const now = new Date();
		await db().projects.insertOne({
			_id: projectId,
			userId: await writeOwnerKey(owner.user._id),
			name: "P",
			instructions: "",
			knowledgeBaseIds: [],
			indexPastChats: false,
			retrievalLimit: 5,
			createdAt: now,
			updatedAt: now,
		} as never);
		m.model.sessions.push(fakeSession("child", spawnedBy(sessionId)));
		await prompted(deviceId, sessionId, await chat({ projectId }));
		const res = await call(projects.DELETE, owner, {
			params: { id: String(projectId) },
			query: `${keep}agents=delete`,
		});
		expect(res.status, JSON.stringify(res.body)).toBe(204);
		await kickSessionRemovals();
		expect(deletes(m)).toEqual(goes ? ["child", sessionId] : []);
	});
});

describe("the queue", () => {
	it("waits for an offline computer, hides the session, and runs when it is back", async () => {
		const { m, deviceId, sessionId, reconnect, id } = await owning();
		m.close();
		await waitOffline(deviceId);
		expect((await deleteChat(id, "delete")).status).toBe(204);
		await runSessionRemovals(later(400));
		expect((await queue()).map((r) => [r.sessionId, r.attempts])).toEqual([[sessionId, 0]]);
		const listed = [fakeSession(sessionId), fakeSession("child", spawnedBy(sessionId))];
		expect(await withoutQueued(deviceId, [...listed, fakeSession("mine")] as never)).toEqual([
			expect.objectContaining({ id: "mine" }),
		]);

		const back = await reconnect((next) => next.model.sessions.push(...(listed as never[])));
		await vi.waitFor(async () => expect(await queue()).toEqual([]), { timeout: 5000 });
		expect(deletes(back)).toEqual(["child", sessionId]);
	});

	/** A chat's opencode session that started one on goose, which is not listed. */
	async function childOnUnlistedAgent() {
		const owned = await owning();
		const { m } = owned;
		m.model.sessions = m.model.sessions.map((s) =>
			s.id === "child" ? { ...s, backend: "acp:goose" } : s
		);
		m.model.unlisted = ["goose"];
		await deleteChat(owned.id, "delete");
		expect(deletes(m)).toEqual([]);
		return owned;
	}

	it("waits for an agent that is not listed, then deletes what was started on it too", async () => {
		const { m, sessionId } = await childOnUnlistedAgent();
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual([]);
		m.model.unlisted = undefined;
		await runSessionRemovals(later(2));
		expect(deletes(m)).toEqual(["child", sessionId]);
		expect(await queue()).toEqual([]);
	});

	it("goes by the session's own agent once another has stayed unlisted too long", async () => {
		const { m, sessionId } = await childOnUnlistedAgent();
		// Each pass counts only the wait it asked for: they add up to 20 minutes over a few.
		for (let hour = 1; hour <= 8; hour++) {
			await runSessionRemovals(() => new Date(Date.now() + hour * 3_600_000));
		}
		expect(deletes(m)).toEqual([sessionId]);
		expect(await queue()).toEqual([]);
	});

	it("still waits after that when the session's own agent is the one not listed", async () => {
		const { m, sessionId, id } = await owning();
		m.model.unlisted = ["opencode"];
		await deleteChat(id, "delete");
		for (let hour = 1; hour <= 8; hour++) {
			await runSessionRemovals(() => new Date(Date.now() + hour * 3_600_000));
		}
		expect(deletes(m)).toEqual([]);
		expect((await queue()).map((r) => r.sessionId)).toEqual([sessionId]);
	});

	it("waits while the agent of what it started is not listed whole", async () => {
		const { m, sessionId, id } = await owning();
		m.model.sessions = m.model.sessions.map((s) =>
			s.id === "child" ? { ...s, backend: "acp:goose" } : s
		);
		// Listed in part: the child is there, and there may be more like it.
		m.onOp("session.list", () => ({
			sessions: m.model.sessions,
			complete: false,
			unlisted: ["goose"],
		}));
		await deleteChat(id, "delete");
		expect(deletes(m)).toEqual([]);
		expect((await queue()).map((r) => [r.sessionId, r.backend])).toEqual([[sessionId, "opencode"]]);
	});

	const newer = (id: string, backend: string) =>
		fakeSession(id, { backend, createdAt: new Date(Date.now() + 60_000).toISOString() });
	const audits = async () =>
		(await db().codeAudit.find({ action: "agent.delete" }).toArray()).map((a) => [
			a.sessionId,
			a.outcome,
		]);

	it("leaves a session made under the id while the computer was away", async () => {
		const { m, deviceId, sessionId, reconnect, id } = await owning();
		m.close();
		await waitOffline(deviceId);
		await deleteChat(id, "delete");
		const back = await reconnect((next) =>
			next.model.sessions.push(newer(sessionId, "goose") as never)
		);
		await vi.waitFor(async () => expect(await queue()).toEqual([]), { timeout: 5000 });
		expect(deletes(back)).toEqual([]);
	});

	it("leaves one made under the id between two tries, and says so in the audit", async () => {
		const { m, sessionId, id } = await owning();
		m.onOp("session.delete", () => {
			throw new OpError("backend", "busy");
		});
		await deleteChat(id, "delete");
		const tried = () => deletes(m).filter((gone) => gone === sessionId);
		expect(tried()).toHaveLength(1);
		m.model.sessions = [newer(sessionId, "goose") as never];
		// As if giving the chat's sessions up had failed.
		await db().agentSessionChats.updateOne({ sessionId }, { $set: { startedIn: id } });
		await runSessionRemovals(later(1));
		expect(tried()).toHaveLength(1);
		// What the old one had started still waits for its own delete.
		expect((await queue()).map((r) => r.sessionId)).toEqual(["child"]);
		expect(await audits()).toContainEqual([sessionId, "id-reused"]);
		expect((await db().agentSessionChats.findOne({ sessionId }))?.startedIn).toBeNull();
	});

	it.each(["opencode", "vibe"])(
		"deletes an %s session whatever its creation time: the id is its own",
		async (backend) => {
			const { m, deviceId, sessionId, reconnect, id } = await owning();
			m.close();
			await waitOffline(deviceId);
			await deleteChat(id, "delete");
			const back = await reconnect((next) =>
				next.model.sessions.push(newer(sessionId, backend) as never)
			);
			await vi.waitFor(async () => expect(await queue()).toEqual([]), { timeout: 5000 });
			expect(deletes(back)).toEqual([sessionId]);
		}
	);

	it("is dropped when the id is given to a new session", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		m.close();
		await waitOffline(deviceId);
		await deleteChat(id, "delete");
		await forgetEarlierSession(await writeOwnerKey(owner.user._id), deviceId, sessionId);
		expect(await queue()).toEqual([]);
	});

	it("tries a failed delete again, later each time", async () => {
		const { m, sessionId, id } = await owning();
		m.onOp("session.delete", () => {
			throw new OpError("backend", "busy");
		});
		await deleteChat(id, "delete");
		const [row] = await queue();
		expect(row.attempts).toBe(1);
		expect(row.nextTryAt.getTime()).toBeGreaterThan(Date.now() + 20_000);
		await runSessionRemovals();
		expect((await queue())[0].attempts).toBe(1);

		m.onOp<{ sessionId: string }>("session.delete", ({ sessionId: gone }) => {
			m.model.sessions = m.model.sessions.filter((s) => s.id !== gone);
			return { confirmed: true };
		});
		await runSessionRemovals(later(1));
		expect(await queue()).toEqual([]);
		expect(ids(m)).toEqual(["mine"]);
		expect(deletes(m)).toContain(sessionId);
	});

	/** Passes an hour apart from the first, `count` of them. */
	async function hourly(count: number, from = 1) {
		for (let hour = from; hour < from + count; hour++) {
			await runSessionRemovals(() => new Date(Date.now() + hour * 3_600_000));
		}
	}
	const failing = (m: Machine, code: "backend" | "unsupported" = "backend") =>
		m.onOp("session.delete", () => {
			throw new OpError(code, "no");
		});
	const standalone = async (sessionId: string) => {
		const row = await db().agentSessionChats.findOne({ sessionId });
		expect(row?.startedIn).toBeNull();
		expect(row?.expiresAt).toBeInstanceOf(Date);
	};

	it("gives up after 24 hours of failures, and the session shows again", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		failing(m);
		await deleteChat(id, "delete");
		await hourly(20);
		expect((await queue()).map((r) => r.sessionId).sort()).toEqual(["child", sessionId].sort());
		await hourly(20, 21);
		expect(await queue()).toEqual([]);
		expect(GIVE_UP_AFTER_MS).toBe(24 * 3_600_000);
		await standalone(sessionId);
		expect(await withoutQueued(deviceId, m.model.sessions as never)).toHaveLength(3);
	});

	it("counts no time between tries beyond the wait asked for", async () => {
		const { m, sessionId, id } = await owning();
		failing(m);
		await deleteChat(id, "delete");
		// As after days with the computer off.
		await runSessionRemovals(later(3));
		await runSessionRemovals(later(9));
		const row = (await queue()).find((r) => r.sessionId === sessionId);
		expect(row?.attempts).toBe(3);
		expect(row?.failingMs).toBeLessThan(5 * 60_000);
	});

	it("doubles the wait up to an hour", async () => {
		const { m, sessionId, id } = await owning();
		failing(m);
		await deleteChat(id, "delete");
		const waits: number[] = [];
		for (let hour = 1; hour <= 10; hour++) {
			const at = Date.now() + hour * 3_600_000;
			await runSessionRemovals(() => new Date(at));
			const row = (await queue()).find((r) => r.sessionId === sessionId);
			waits.push(((row?.nextTryAt.getTime() ?? 0) - at) / 1000);
		}
		expect(waits).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600, 3600]);
	});

	it("gives up at once where the computer cannot delete", async () => {
		const { m, sessionId, id } = await owning();
		failing(m, "unsupported");
		await deleteChat(id, "delete");
		expect(await queue()).toEqual([]);
		expect(deletes(m)).toEqual(["child", sessionId]);
		await standalone(sessionId);
	});

	it("tries the rest when one it started fails, and keeps that one in the queue", async () => {
		const { m, sessionId, id } = await owning();
		m.model.sessions.push(fakeSession("second", spawnedBy(sessionId)));
		let stuck = true;
		m.onOp<{ sessionId: string }>("session.delete", ({ sessionId: gone }) => {
			if (stuck && gone === "child") throw new OpError("backend", "busy");
			m.model.sessions = m.model.sessions.filter((s) => s.id !== gone);
			return { confirmed: true };
		});
		await deleteChat(id, "delete");
		expect(ids(m)).toEqual(["child", "mine"]);
		expect((await queue()).map((r) => [r.sessionId, r.attempts])).toEqual([["child", 1]]);
		expect(await withoutQueued(sessionId.slice("ses-".length), m.model.sessions as never)).toEqual([
			expect.objectContaining({ id: "mine" }),
		]);
		stuck = false;
		await runSessionRemovals(later(1));
		expect(await queue()).toEqual([]);
		expect(ids(m)).toEqual(["mine"]);
	});

	/** A row for a session of a chat that is not there. */
	async function waiting(deviceId: string, sessionId: string, conversationId = new ObjectId()) {
		await db().agentSessionRemovals.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(owner.user._id),
			deviceId,
			sessionId,
			title: "t",
			conversationId,
			queuedAt: new Date(),
			attempts: 0,
			nextTryAt: new Date(),
		});
	}

	/** A chat whose deletion fails, and the queue with it: its row stays. */
	async function notDeleted() {
		const c = await owning();
		const locals = { user: owner.user } as App.Locals;
		const remove = async () => {
			vi.spyOn(db().agentSessionRemovals, "deleteMany").mockRejectedValueOnce(new Error("down"));
			throw new Error("original");
		};
		await expect(deletingChats(locals, [c.id], { agents: "delete" }, remove)).rejects.toThrow(
			"original"
		);
		expect(await queue()).toHaveLength(1);
		return c;
	}

	it("deletes nothing for a chat that is still there, and shows its sessions again", async () => {
		const { m, deviceId } = await notDeleted();
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual([]);
		expect(await queue()).toEqual([]);
		expect(await withoutQueued(deviceId, m.model.sessions as never)).toHaveLength(3);
	});

	it("sends nothing while the chat cannot be read", async () => {
		const { m, deviceId, sessionId } = await owning();
		await waiting(deviceId, sessionId);
		vi.spyOn(db().conversations, "countDocuments").mockRejectedValueOnce(new Error("down"));
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual([]);
		expect((await queue()).map((r) => r.attempts)).toEqual([0]);
	});

	it.each([{ detached: true }, { startedIn: new ObjectId() }])(
		"drops the row of a session that was taken back (%o)",
		async (link) => {
			const { m, deviceId, sessionId } = await owning();
			await db().agentSessionChats.updateOne({ sessionId }, { $set: { startedIn: null, ...link } });
			await waiting(deviceId, sessionId);
			await runSessionRemovals(later(1));
			expect(deletes(m)).toEqual([]);
			expect(await queue()).toEqual([]);
		}
	);

	it("does not delete the session once its row is gone meanwhile", async () => {
		const { m, deviceId, sessionId } = await owning();
		m.onOp("session.delete", async () => {
			await db().agentSessionRemovals.deleteMany({ sessionId });
			return { confirmed: true };
		});
		await db().agentSessionChats.updateMany({ sessionId }, { $set: { startedIn: null } });
		await waiting(deviceId, sessionId);
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual(["child"]);
	});

	it("does not let a slow computer hold up another", async () => {
		const slow = await owning();
		const other = await computer();
		const second = await chat();
		await prompted(other.deviceId, other.sessionId, second);
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		slow.m.onOp("session.delete", async () => {
			await held;
			return { confirmed: true };
		});
		const gone = (id: ObjectId) =>
			call(one.DELETE, owner, { params: { id: String(id) }, query: "agents=delete" });
		await gone(slow.id);
		await vi.waitFor(() => expect(deletes(slow.m)).toEqual(["child"]));
		await gone(second);
		await vi.waitFor(() => expect(deletes(other.m)).toEqual([other.sessionId]));
		release();
		await kickSessionRemovals();
	});

	it("finds the computer of a row kept under the person key", async () => {
		const { m, deviceId, sessionId } = await owning();
		const gatewayUserId = `gw-${new ObjectId()}`;
		await db().users.updateOne({ _id: owner.user._id }, { $set: { gatewayUserId } });
		forcePersonKeyStateForTests("done");
		await waiting(deviceId, sessionId);
		expect((await queue())[0].userId).toBe(gatewayUserId);
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual(["child", sessionId]);
	});

	it("hides the asks and the feed entries of what a queued session started", async () => {
		const { m, deviceId, sessionId } = await owning();
		const request = (session: string) => ({
			id: `ask-${session}`,
			sessionId: session,
			tool: "bash",
			title: "run",
			patterns: [],
			metadata: {},
			always: [],
		});
		m.onOp("permissions.pending", () => ({
			permissions: ["child", "mine"].map((id) => ({
				sessionId: id,
				rootId: id,
				workspaceId: "ws1",
				request: request(id),
			})),
			questions: [],
		}));
		for (const [id, extra] of [
			["child", spawnedBy(sessionId)],
			["mine", {}],
		] as const) {
			m.pushEvent(id, { kind: "session", session: fakeSession(id, extra) } as never);
			m.pushEvent(id, { kind: "permission.asked", request: request(id) } as never);
		}
		const fed = () =>
			[...agentFeedOf([String(owner.user._id)]).asks.values()].map((a) => a.agentId).sort();
		await vi.waitFor(() => expect(fed()).toEqual(["child", "mine"]));
		m.onOp("session.list", () => ({ sessions: m.model.sessions, complete: false }));
		const id = await chat();
		await prompted(deviceId, sessionId, id);
		await deleteChat(id, "delete");
		expect((await queue()).map((r) => r.sessionId)).toEqual([sessionId]);
		await vi.waitFor(() => expect(fed()).toEqual(["mine"]));
		expect(
			[...agentFeedOf([String(owner.user._id)]).agents.values()].map((a) => a.agentId)
		).toEqual(["mine"]);
		const pending = await pendingAsks(new MachineLink(deviceId), deviceId);
		expect(pending.permissions.map((p) => p.sessionId)).toEqual(["mine"]);
	});

	it("walks past a link to the deleted chat itself, taken over while it went", async () => {
		const { m, deviceId, sessionId } = await computer();
		m.model.sessions.push(fakeSession("child", spawnedBy(sessionId)));
		const gone = new ObjectId();
		await prompted(deviceId, "child", gone);
		await db().agentSessionChats.updateOne(
			{ sessionId: "child" },
			{ $set: { startedIn: gone }, $unset: { expiresAt: "" } }
		);
		await waiting(deviceId, sessionId, gone);
		expect(await withoutQueued(deviceId, m.model.sessions as never)).toEqual([]);
		await runSessionRemovals(later(1));
		expect(deletes(m)).toEqual(["child", sessionId]);
	});

	it("takes nothing over for a chat deleted while its session is being deleted", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		m.onOp("session.delete", async () => {
			await db().conversations.deleteOne({ _id: id });
			return { confirmed: true };
		});
		const res = await call(v3Agents.DELETE, owner, {
			query: new URLSearchParams({ computerId: deviceId, agentId: sessionId }).toString(),
		});
		expect(res.status).toBe(204);
		expect(await db().agentSessionChats.findOne({ sessionId: "child" })).toBeNull();
	});

	it("hides subagents listed before the one they are under", async () => {
		const { deviceId, sessionId } = await computer();
		await waiting(deviceId, sessionId);
		const listed = [
			fakeSession("nested", { parentId: "sub" }),
			fakeSession("sub", { parentId: sessionId }),
			fakeSession(sessionId),
			fakeSession("mine"),
		];
		expect((await withoutQueued(deviceId, listed as never)).map((s) => s.id)).toEqual(["mine"]);
	});

	it("leaves no row for a computer removed while it was deleting", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		m.onOp<{ sessionId: string }>("session.delete", async ({ sessionId: gone }) => {
			if (gone === "child") throw new OpError("backend", "busy");
			await db().codeDevices.updateMany({}, { $set: { status: "revoked" } });
			const { dropDeviceRemovals } = await import("#lib/server/code/sessionRemovals.ts");
			await dropDeviceRemovals(deviceId);
			return { confirmed: true };
		});
		await deleteChat(id, "delete");
		expect(deletes(m)).toEqual(["child", sessionId]);
		expect(await queue()).toEqual([]);
	});

	/** The computer drops the link on every delete it is sent. */
	const dropping = (m: Machine) =>
		m.onOp("session.delete", () => {
			m.close();
			return new Promise<never>(() => {});
		});

	it.each(["child", "root"])(
		"counts a delete that dropped the link as a try, and waits (%s)",
		async (which) => {
			const { m, deviceId, sessionId, id } = await owning();
			if (which === "root") m.model.sessions = m.model.sessions.filter((s) => s.id !== "child");
			dropping(m);
			await deleteChat(id, "delete");
			await waitOffline(deviceId);
			await kickSessionRemovals();
			const dropped = which === "root" ? sessionId : "child";
			const row = (await queue()).find((r) => r.sessionId === dropped);
			expect(row?.attempts).toBe(1);
			expect(row?.nextTryAt.getTime()).toBeGreaterThan(Date.now() + 20_000);
		}
	);

	it("gives up on a delete that drops the link every time", async () => {
		const { m, deviceId, sessionId, reconnect, id } = await owning();
		m.model.sessions = m.model.sessions.filter((s) => s.id !== "child");
		dropping(m);
		await deleteChat(id, "delete");
		await waitOffline(deviceId);
		await kickSessionRemovals();
		await db().agentSessionRemovals.updateMany({}, { $set: { failingMs: GIVE_UP_AFTER_MS } });
		const back = await reconnect((next) => {
			next.model.sessions.push(fakeSession(sessionId) as never);
			dropping(next);
		});
		await runSessionRemovals(later(1));
		expect(deletes(back)).toEqual([sessionId]);
		expect(await queue()).toEqual([]);
		expect((await db().agentSessionChats.findOne({ sessionId }))?.startedIn ?? null).toBeNull();
	});

	it("is left out of a folder's sessions when what started it is in another", async () => {
		const { m, deviceId, sessionId } = await computer();
		for (const workspace of ["ws1", "ws2"]) {
			m.model.workspaces.push({
				id: workspace,
				name: workspace,
				path: `/${workspace}`,
				createdAt: new Date().toISOString(),
				isGitRepo: false,
			});
		}
		m.model.sessions[0].workspaceId = "ws2";
		m.model.sessions.push(fakeSession("child", spawnedBy(sessionId)), fakeSession("mine"));
		const folderV2 = async () => {
			const res = await workspaceAgents.GET({
				params: { id: "ws1" },
				url: new URL(`http://localhost/x?device=${deviceId}`),
				request: new Request("http://localhost/x"),
				locals: { user: owner.user },
			} as never);
			return [...(await res.text()).matchAll(/"(child|mine)"/g)].map((match) => match[1]);
		};
		const folderV3 = async () => {
			const res = await call(v3Agents.GET, owner, {
				query: new URLSearchParams({ computerId: deviceId, workspaceId: "ws1" }).toString(),
			});
			return (res.body.items as { id: string }[]).map((a) => a.id);
		};
		const listings = () => m.opLog.filter((o) => o.op === "session.list").length;

		let before = listings();
		expect(await folderV2()).toEqual(["child", "mine"]);
		expect(await folderV3()).toEqual(["child", "mine"]);
		// Nothing queued: each asks for its folder alone.
		expect(listings() - before).toBe(2);

		await waiting(deviceId, sessionId);
		before = listings();
		expect(await folderV2()).toEqual(["mine"]);
		expect(await folderV3()).toEqual(["mine"]);
		expect(listings() - before).toBe(4);
	});

	it("leaves a queued session's files, and those of what it started, out of the artifacts", async () => {
		const { m, deviceId, sessionId } = await owning();
		m.pushEvent("child", {
			kind: "session",
			session: fakeSession("child", spawnedBy(sessionId)),
		} as never);
		for (const session of [sessionId, "child", "mine"]) {
			await registerVersion({
				userId: await writeOwnerKey(owner.user._id),
				scope: { kind: "agentSession", deviceId, sessionId: session },
				path: `${session}.md`,
				provenance: {
					kind: "machine",
					deviceId,
					sessionId: session,
					workspaceId: "ws1",
					path: `${session}.md`,
				},
				version: {
					sha256: "a".repeat(64),
					size: 1,
					mime: "text/markdown",
					author: "agent",
					at: new Date(),
					revision: "r1",
					shownRevision: "r1",
					callId: "call",
				},
			});
		}
		const listed = async () =>
			(
				await allArtifacts({
					owner: {},
					projectId: null,
					userId: owner.user._id,
					agents: true,
				})
			)
				.map((item) => item.name)
				.sort();
		expect(await listed()).toHaveLength(3);
		// The delete waits, so nothing it started gets a row of its own.
		m.onOp("session.list", () => ({ sessions: m.model.sessions, complete: false }));
		const id = await chat();
		await db().agentSessionChats.deleteMany({});
		await prompted(deviceId, sessionId, id);
		await deleteChat(id, "delete");
		expect((await queue()).map((r) => r.sessionId)).toEqual([sessionId]);
		await vi.waitFor(async () => expect(await listed()).toEqual(["mine.md"]));
		await db().fileRegistry.deleteMany({});
	});

	it("is left out of a folder's sessions", async () => {
		const { m, deviceId, sessionId } = await owning();
		m.model.workspaces.push({
			id: "ws1",
			name: "repo",
			path: "/repo",
			createdAt: new Date().toISOString(),
			isGitRepo: false,
		});
		await waiting(deviceId, sessionId);
		const res = await workspaceAgents.GET({
			params: { id: "ws1" },
			url: new URL(`http://localhost/x?device=${deviceId}`),
			request: new Request("http://localhost/x"),
			locals: { user: owner.user },
		} as never);
		const text = await res.text();
		expect(text).toContain("mine");
		expect(text).not.toContain('"child"');
	});

	it("goes with its computer, and with the account", async () => {
		const { m, deviceId, id } = await owning();
		m.close();
		await waitOffline(deviceId);
		await deleteChat(id, "delete");
		await db().codeDevices.updateMany({}, { $set: { status: "revoked" } });
		const { dropDeviceRemovals } = await import("#lib/server/code/sessionRemovals.ts");
		await dropDeviceRemovals(deviceId);
		expect(await queue()).toEqual([]);

		const gatewayUserId = `gw-${new ObjectId()}`;
		await db().users.updateOne({ _id: owner.user._id }, { $set: { gatewayUserId } });
		await db().agentSessionRemovals.insertOne({
			_id: new ObjectId(),
			userId: await writeOwnerKey(owner.user._id),
			deviceId,
			sessionId: "left",
			title: "t",
			conversationId: id,
			queuedAt: new Date(),
			attempts: 0,
			nextTryAt: new Date(),
		});
		await runErasure(`erasure-${new ObjectId()}`, gatewayUserId, []);
		expect(await queue()).toEqual([]);
	});
});

describe("keep as its own session", () => {
	const detach = (computerId: string, agentId: string) =>
		call(links.DELETE, owner, {
			query: new URLSearchParams({ computerId, agentId }).toString(),
		});
	const row = (sessionId: string) => db().agentSessionChats.findOne({ sessionId });

	it("works offline, for good: a later prompt does not take it back", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		m.close();
		await waitOffline(deviceId);
		expect((await detach(deviceId, sessionId)).status).toBe(204);
		expect((await detach(deviceId, sessionId)).status).toBe(404);
		await prompted(deviceId, sessionId, id, false);
		expect(await row(sessionId)).toMatchObject({ startedIn: null, detached: true });
		expect((await row(sessionId))?.expiresAt).toBeUndefined();
		expect((await deleteChat(id, "delete")).status).toBe(204);
		expect(await queue()).toEqual([]);
	});

	it("detaches one that belongs to the chat through another, that one alone", async () => {
		const { m, deviceId, sessionId, id } = await owning();
		expect((await detach(deviceId, "child")).status).toBe(204);
		expect((await detach(deviceId, "mine")).status).toBe(404);
		await deleteChat(id, "delete");
		expect(deletes(m)).toEqual([sessionId]);
		expect(ids(m)).toEqual(["child", "mine"]);
	});
});

describe("deleting a session a chat owns", () => {
	const remove = (computerId: string, agentId: string) =>
		call(v3Agents.DELETE, owner, {
			query: new URLSearchParams({ computerId, agentId }).toString(),
		});

	it("keeps what that one started the chat's", async () => {
		const { m, deviceId, id } = await owning();
		m.model.sessions.push(fakeSession("grandchild", spawnedBy("child")));
		expect((await remove(deviceId, "child")).status).toBe(204);
		expect(await db().agentSessionChats.findOne({ sessionId: "grandchild" })).toMatchObject({
			startedIn: id,
		});
	});

	it("is deleted also when the computer cannot list what it started", async () => {
		const { m, deviceId, sessionId } = await owning();
		m.onOp("session.list", () => {
			throw new OpError("backend", "no");
		});
		expect((await remove(deviceId, sessionId)).status).toBe(204);
		expect(deletes(m)).toEqual([sessionId]);
	});
});

describe("a session started while its chat was deleted", () => {
	it("has no owner", async () => {
		const { deviceId, sessionId } = await computer();
		await prompted(deviceId, sessionId, new ObjectId());
		const row = await db().agentSessionChats.findOne({ sessionId });
		expect(row?.startedIn).toBeNull();
		expect(row?.expiresAt).toBeInstanceOf(Date);
	});
});

describe("an archived chat's sessions", () => {
	it("are told apart only when asked for", async () => {
		const { deviceId, sessionId, id } = await owning();
		await db().conversations.updateOne({ _id: id }, { $set: { archivedAt: new Date() } });
		expect(await listedLinks()).toEqual([]);
		expect(await listedLinks("includeArchived=true")).toEqual([
			{ computerId: deviceId, agentId: sessionId, conversationId: String(id), archived: true },
		]);
		const res = await call(startedRoute.GET, owner, { query: "all=true" });
		expect(res.body.items.map((i: { agentId: string }) => i.agentId).sort()).toEqual(
			["child", sessionId].sort()
		);
	});
});
