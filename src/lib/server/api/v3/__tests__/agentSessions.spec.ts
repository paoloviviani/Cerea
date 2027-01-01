/**
 * `/api/v3/agents` against fake machines over a real WebSocket and real Mongo: who gets through,
 * what each call asks of the computer, and that it does what the code panel's route does.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import type { RequestHandler } from "@sveltejs/kit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionOrigins } from "#lib/server/code/messageOrigins.ts";

const flags = vi.hoisted(() => ({ access: true }));
const extract = vi.hoisted(() => vi.fn());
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
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	extractDocument: extract,
}));

const database = await import("#lib/server/database.ts");
const { ready } = database;
const db = () => database.collections;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const { appendToUpload, createUpload, findUpload, uploadState } =
	await import("#lib/server/uploads/userUploads.ts");
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const { FakeMachine, AGENT_IDS } = await import("../../../../../../tests/fake-machine");
const { OpError } = await import("#lib/types/machineProtocol.ts");
const { gateway } = await import("#lib/server/gatewayServer.ts");
const old = await import("../../../../../routes/api/v2/code/__tests__/forwarder.ts");

const agents = await import("../../../../../routes/api/v3/agents/+server.ts");
const detail = await import("../../../../../routes/api/v3/agents/detail/+server.ts");
const messages = await import("../../../../../routes/api/v3/agents/messages/+server.ts");
const stop = await import("../../../../../routes/api/v3/agents/stop/+server.ts");
const compact = await import("../../../../../routes/api/v3/agents/compact/+server.ts");
const revert = await import("../../../../../routes/api/v3/agents/revert/+server.ts");
const revertPreview = await import("../../../../../routes/api/v3/agents/revert/preview/+server.ts");
const handoff = await import("../../../../../routes/api/v3/agents/handoff/+server.ts");
const commands = await import("../../../../../routes/api/v3/agents/commands/+server.ts");
const usage = await import("../../../../../routes/api/v3/agents/usage/+server.ts");
const engines = await import("../../../../../routes/api/v3/agents/engines/+server.ts");
const models = await import("../../../../../routes/api/v3/agents/engines/models/+server.ts");
const modes = await import("../../../../../routes/api/v3/agents/engines/modes/+server.ts");
const changes = await import("../../../../../routes/api/v3/agents/changes/+server.ts");
const marks = await import("../../../../../routes/api/v3/agents/review-marks/+server.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Machine = InstanceType<typeof FakeMachine>;
type Options = ConstructorParameters<typeof FakeMachine>[2];

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let owner: User;
let stranger: User;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: Machine[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			const principal = principals.get(String(req.headers["x-test-machine"]));
			if (principal) acceptMachineConnection(ws, req, principal, "test-token");
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const address = httpServer.address();
	port = typeof address === "object" && address ? address.port : 0;
}, 30_000);

afterAll(async () => {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(async () => {
	flags.access = true;
	extract.mockReset();
	extract.mockResolvedValue({ ok: true, text: "read text", pages: 1, readerModel: "reader" });
	({ owner, stranger } = await twoUsers());
	// The web asks for a sign-in from the last 7 days too.
	await db().sessions.updateMany({ userId: owner.user._id }, { $set: { authTime: new Date() } });
});

afterEach(async () => {
	for (const m of open.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	principals.clear();
	await db().transferTickets.deleteMany({});
	await db().codeAudit.deleteMany({});
	await db().codeMessageOrigins.deleteMany({});
	await db().codeReviewMarks.deleteMany({});
	await cleanupTestData();
});

const session = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	workspaceId: "ws1",
	backend: "opencode",
	title: `Session ${id}`,
	status: "idle" as const,
	pendingPermissions: 0,
	modeId: null,
	modelId: null,
	permissionMode: "ask" as const,
	parentId: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-02T00:00:00.000Z",
	usage: null,
	...over,
});

async function machine(options: Options = {}, userOf: User = owner) {
	const id = randomUUID();
	principals.set(id, {
		userId: userOf.user._id,
		sub: userOf.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(m);
	const { deviceId } = await m.hello();
	const row = await db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (row && row.status === "pending") await confirmPendingDevice(row);
	if (options.machine?.mode !== "connectors") await m.settled();
	m.model.workspaces.push({
		id: "ws1",
		name: "proj",
		path: "/tmp/proj",
		isGitRepo: true,
		createdAt: "2026-01-01T00:00:00Z",
	});
	m.model.sessions.push(session(`ses-${deviceId}`));
	return { m, deviceId, sessionId: `ses-${deviceId}` };
}

const ops = (m: Machine, name: string) => m.opLog.filter((e) => e.op === name).map((e) => e.args);

type Caller = Parameters<typeof call>[1];
/** A call with `computerId` and the other ids in the query of a GET or DELETE, else in the body. */
async function api(
	handler: RequestHandler,
	input: Record<string, unknown>,
	as?: Caller
): Promise<Awaited<ReturnType<typeof call>>> {
	const { apiRouteEntry } = await import("../route.ts");
	const entry = apiRouteEntry(handler);
	const caller = as ?? (await appToken(owner));
	return entry?.body
		? call(handler, caller, { body: input })
		: call(handler, caller, {
				query: new URLSearchParams(input as Record<string, string>).toString(),
			});
}

/** Every operation, with an input it accepts. */
const OPERATIONS: Array<[string, RequestHandler, Record<string, unknown>, boolean]> = [
	["list", agents.GET, {}, false],
	["get", detail.GET, {}, true],
	["start", agents.POST, { workspaceId: "ws1" }, false],
	["update", agents.PATCH, { name: "x" }, true],
	["delete", agents.DELETE, {}, true],
	["send", messages.POST, { text: "hi" }, true],
	["withdraw", messages.DELETE, { messageId: "m1" }, true],
	["stop", stop.POST, {}, true],
	["compact", compact.POST, {}, true],
	["revert", revert.POST, { messageId: null }, true],
	["preview a revert", revertPreview.POST, { messageId: "m1" }, true],
	["handoff", handoff.POST, { prompt: "go on", carry: false }, true],
	["commands", commands.GET, {}, true],
	["usage", usage.GET, {}, true],
	["engines", engines.GET, {}, false],
	["models", models.GET, { engineId: "opencode" }, false],
	["modes", modes.GET, { engineId: "opencode" }, false],
	["changes", changes.GET, { scope: "session" }, true],
	["marks", marks.GET, { turn: "session" }, true],
	[
		"mark",
		marks.PUT,
		{ turn: "session", path: "a", pair: "p", kept: true, keptHunks: [], reverted: [] },
		true,
	],
];

const inputOf = (deviceId: string, sessionId: string, extra: object, hasAgent: boolean) => ({
	computerId: deviceId,
	...(hasAgent ? { agentId: sessionId } : {}),
	...extra,
});

describe("who gets through", () => {
	it.each(OPERATIONS)("%s", async (_name, handler, extra, hasAgent) => {
		const { m, deviceId, sessionId } = await machine();
		const input = inputOf(deviceId, sessionId, extra, hasAgent);
		const code = async (as: Caller, values: Record<string, unknown> = input) => {
			const res = await api(handler, values, as);
			return [res.status, res.body?.code];
		};

		expect(await code("signedOut")).toEqual([401, "unauthenticated"]);
		const stale = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		});
		expect(await code({ token: stale.accessToken })).toEqual([401, "reauth_required"]);

		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		expect(await code(await appToken(stranger))).toEqual([404, "not_found"]);

		flags.access = false;
		expect(await code(await appToken(owner))).toEqual([404, "not_found"]);
		flags.access = true;

		const files = await machine({ machine: { mode: "connectors", capabilities: { mcp: true } } });
		expect(await code(await appToken(owner), { ...input, computerId: files.deviceId })).toEqual([
			404,
			"not_found",
		]);
		expect(m.opLog.filter((e) => e.op.startsWith("session."))).toEqual([]);
	});

	it("keeps a computer's sessions to that computer", async () => {
		const first = await machine();
		const second = await machine();
		const input = { computerId: first.deviceId, agentId: second.sessionId };
		// As galopin answers for an id it does not have.
		for (const op of ["session.get", "session.rename"]) {
			first.m.onOp(op, () => {
				throw new OpError("not_found", "No such session.");
			});
		}
		expect((await api(detail.GET, input)).body.code).toBe("not_found");
		expect((await api(agents.PATCH, { ...input, name: "x" })).body.code).toBe("not_found");
		expect(second.m.model.sessions[0].title).toBe(`Session ${second.sessionId}`);
	});
});

describe("sessions", () => {
	it("lists a computer's or a folder's, in pages, and says when the list is not whole", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.model.workspaces.push({
			id: "ws2",
			name: "other",
			path: "/tmp/o",
			isGitRepo: false,
			createdAt: "2026-01-01T00:00:00Z",
		});
		m.model.sessions.push(session("child", { parentId: sessionId, workspaceId: "ws2" }));

		const first = await api(agents.GET, { computerId: deviceId, limit: 1 });
		expect(first.body.items.map((a: { id: string }) => a.id)).toEqual(["child"]);
		expect(first.body.complete).toBe(true);
		const next = await api(agents.GET, { computerId: deviceId, cursor: first.body.nextCursor });
		expect(next.body.items.map((a: { id: string }) => a.id)).toEqual([sessionId]);
		expect(next.body.nextCursor).toBeNull();

		const inFolder = await api(agents.GET, { computerId: deviceId, workspaceId: "ws2" });
		expect(inFolder.body.items.map((a: { id: string }) => a.id)).toEqual(["child"]);
		const nowhere = await api(agents.GET, { computerId: deviceId, workspaceId: "nope" });
		expect(nowhere.body.code).toBe("not_found");

		for (const partial of [{ complete: false }, { fromMemory: true }]) {
			m.onOp("session.list", () => ({ sessions: [], ...partial }));
			expect((await api(agents.GET, { computerId: deviceId })).body.complete).toBe(false);
		}
	});

	it("misses none when the computer's order changes between pages", async () => {
		const { m, deviceId } = await machine();
		let calls = 0;
		m.onOp("session.list", () => {
			const sessions = [session("c"), session("a"), session("b")];
			return { sessions: calls++ ? sessions.sort((x, y) => (x.id < y.id ? -1 : 1)) : sessions };
		});
		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const res = await api(agents.GET, {
				computerId: deviceId,
				limit: 1,
				...(cursor ? { cursor } : {}),
			});
			seen.push(...res.body.items.map((a: { id: string }) => a.id));
			cursor = res.body.nextCursor ?? undefined;
		} while (cursor);
		expect(seen).toEqual(["a", "b", "c"]);
	});

	it("shows one, with its folder, absent and null kept apart", async () => {
		const { m, deviceId, sessionId } = await machine();
		const input = { computerId: deviceId, agentId: sessionId };
		const res = await api(detail.GET, input);
		expect(res.body).toEqual({
			agent: {
				id: sessionId,
				workspaceId: "ws1",
				engineId: "opencode",
				title: `Session ${sessionId}`,
				state: "idle",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-02T00:00:00.000Z",
				modeId: null,
				modelId: null,
				effort: null,
				permissions: "ask",
				staleDeny: false,
				stalePolicy: false,
				stopped: false,
			},
			cwd: "/tmp/proj",
			enrollmentExpired: false,
		});

		Object.assign(m.model.sessions[0], {
			status: "busy",
			pendingPermissions: 1,
			permissionMode: "ask",
			autoClasses: {},
			effort: "high",
			modeId: "plan",
			childSummary: { children: 2, running: 1, waiting: 0 },
			spawnedBy: { sessionId: "p", title: "Parent", hop: 1 },
		});
		m.model.workspaces = [];
		const busy = await api(detail.GET, input);
		expect(busy.body.agent).toMatchObject({
			state: "waiting_approval",
			permissions: "auto",
			effort: "high",
			modeId: "plan",
			subagents: { total: 2, running: 1, waiting: 0 },
			startedBy: { agentId: "p", title: "Parent" },
		});
		expect(busy.body.agent.startedBy).not.toHaveProperty("hop");
		expect(busy.body).not.toHaveProperty("cwd");
	});

	it("starts one, on plan unless told, and refuses a model the computer may not drive", async () => {
		const { m, deviceId } = await machine();
		const base = { computerId: deviceId, workspaceId: "ws1" };
		const res = await api(agents.POST, { ...base, title: "New" });
		expect([res.status, res.body.agent.title]).toEqual([201, "New"]);
		// No engine named: the computer's default runs.
		expect(ops(m, "session.create")).toEqual([
			{ workspaceId: "ws1", modeId: "plan", title: "New" },
		]);
		const refused = await api(agents.POST, { ...base, modelId: "other/model" });
		expect([refused.status, refused.body.code]).toEqual([400, "invalid_request"]);
		expect(refused.body.detail).toBe("This computer does not offer that model.");
		m.close();
		await vi.waitFor(async () =>
			expect((await api(agents.POST, base)).body.code).toBe("computer_offline")
		);
		expect((await api(agents.POST, { ...base, modelId: "other/model" })).body.code).toBe(
			"computer_offline"
		);
		expect(ops(m, "session.create")).toHaveLength(1);
	});

	it("changes exactly one setting", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.onOp("session.setEffort", () => ({}));
		const input = { computerId: deviceId, agentId: sessionId };
		const patch = (change: object) => api(agents.PATCH, { ...input, ...change });

		expect((await patch({ name: "Renamed" })).status).toBe(204);
		expect((await patch({ mode: "build" })).status).toBe(204);
		expect((await patch({ model: "pystino/m" })).status).toBe(204);
		expect((await patch({ effort: "high" })).status).toBe(204);
		expect((await patch({ effort: null })).status).toBe(204);
		expect(ops(m, "session.rename")).toEqual([{ sessionId, title: "Renamed" }]);
		expect(ops(m, "session.setMode")).toEqual([{ sessionId, modeId: "build" }]);
		expect(ops(m, "session.setModel")).toEqual([{ sessionId, modelId: "pystino/m" }]);
		expect(ops(m, "session.setEffort")).toEqual([
			{ sessionId, effort: "high" },
			{ sessionId, effort: null },
		]);

		for (const permissions of ["deny", "ask", "auto", "allow"]) {
			expect((await patch({ permissions })).status).toBe(204);
		}
		expect(
			ops(m, "session.setPermissionMode").map((a) => {
				const { mode, autoClasses } = a as { mode: string; autoClasses?: object };
				return [mode, autoClasses !== undefined];
			})
		).toEqual([
			["deny", false],
			["ask", false],
			["ask", true],
			["allow", false],
		]);

		const none = await patch({});
		expect([none.status, none.body.code]).toEqual([400, "invalid_request"]);
		expect(none.body.fields).toHaveLength(5);
		const two = await patch({ name: "a", mode: "plan" });
		expect(two.body.fields).toEqual(["body.name", "body.mode"]);
		expect(ops(m, "session.rename")).toHaveLength(1);
		expect((await patch({ model: null })).status).toBe(400);
	});

	it("deletes only on the computer's confirmation", async () => {
		const capabilities = {
			diff: true,
			children: true,
			usage: true,
			compact: true,
			images: true,
			files: true,
			worktrees: false,
			questions: true,
		};
		const acp = { id: "acp:x", version: "1", capabilities };
		const { m, deviceId, sessionId } = await machine({ backends: [acp] });
		const input = { computerId: deviceId, agentId: sessionId };
		m.onOp("session.delete", () => ({}));
		const unconfirmed = await api(agents.DELETE, input);
		expect([unconfirmed.status, unconfirmed.body.code]).toEqual([502, "upstream_error"]);
		expect(unconfirmed.body.detail).toContain("could not confirm");
		m.onOp("session.delete", () => ({ confirmed: true }));
		expect((await api(agents.DELETE, input)).status).toBe(204);
		m.onOp("session.delete", () => {
			throw new OpError("not_found", "gone");
		});
		m.onOp("session.get", () => {
			throw new OpError("not_found", "gone");
		});
		m.model.sessions = [];
		expect((await api(agents.DELETE, input)).status).toBe(204);
	});
});

async function upload(user: User, content: string, name: string, type: string) {
	const bytes = Buffer.from(content);
	const { id } = await createUpload(user.user._id, {
		name,
		type,
		size: bytes.length,
		metadata: "",
		appSignInId: "app",
	});
	async function* body() {
		yield bytes;
	}
	await appendToUpload(user.user._id, id, 0, body(), null);
	return id;
}

/** The stored files of a session's messages. */
const copies = async (deviceId: string, sessionId: string) =>
	(
		await db().blobStore.find("files", {
			"metadata.conversation": `code:${deviceId}:${sessionId}`,
		})
	).length;

const unanswered = () => {
	throw new OpError("unavailable", "no answer", { linkLost: true });
};

const stateOf = async (id: string) => uploadState(await findUpload(owner.user._id, id));

type Sent = { text?: string; attachments?: Array<{ url: string; mime: string; filename: string }> };
const textOf = (url: string) => Buffer.from(url.split(",")[1], "base64").toString("utf-8");

describe("messages and turns", () => {
	it("sends text with its uploads, typed by the user from this app sign-in", async () => {
		const { m, deviceId, sessionId } = await machine();
		const id = await upload(owner, "the notes", "notes.txt", "text/plain");
		const res = await api(messages.POST, {
			computerId: deviceId,
			agentId: sessionId,
			text: "read it",
			messageId: "app-1",
			pasted: false,
			uploads: [id],
		});
		expect([res.status, res.body]).toEqual([202, { messageId: "app-1" }]);
		const [sent] = ops(m, "session.prompt") as Array<Sent & { clientMessageId: string }>;
		expect(sent.clientMessageId).toBe("app-1");
		expect(sent.attachments?.map((a) => [a.filename, textOf(a.url)])).toEqual([
			["notes.txt", "the notes"],
		]);
		expect(await stateOf(id)).toBe("used");
		const origin = await db().codeMessageOrigins.findOne({ clientMessageId: "app-1" });
		expect(origin).toMatchObject({ origin: "typed", deviceId, sessionId, pasted: false, files: 1 });
		expect(origin?.appSignInId).toEqual(expect.any(String));
	});

	it("sends uploads alone (e.g. a long paste chip) with no extra text", async () => {
		const { m, deviceId, sessionId } = await machine();
		const body = "x".repeat(4000);
		const id = await upload(owner, body, "Pasted Content", "application/vnd.chatui.clipboard");
		const res = await api(messages.POST, {
			computerId: deviceId,
			agentId: sessionId,
			messageId: "paste-only-1",
			pasted: false,
			uploads: [id],
		});
		expect([res.status, res.body]).toEqual([202, { messageId: "paste-only-1" }]);
		const [sent] = ops(m, "session.prompt") as Array<Sent & { clientMessageId: string }>;
		expect(sent.text).toBe("");
		expect(sent.clientMessageId).toBe("paste-only-1");
		expect(sent.attachments?.map((a) => [a.filename, a.mime, textOf(a.url)])).toEqual([
			["Pasted Content", "text/plain", body],
		]);
		expect(await stateOf(id)).toBe("used");
	});

	it("leaves the uploads to be sent again when the send fails", async () => {
		const { m, deviceId, sessionId } = await machine();
		const id = await upload(owner, "kept", "k.txt", "text/plain");
		const send = () =>
			api(messages.POST, {
				computerId: deviceId,
				agentId: sessionId,
				text: "x",
				uploads: [id],
			});
		m.onOp("session.prompt", () => {
			throw new OpError("conflict", "busy");
		});
		expect((await send()).body.code).toBe("conflict");
		expect(await stateOf(id)).toBe("ready");

		m.onOp("session.prompt", () => ({}));
		expect((await send()).status).toBe(202);
		expect(await stateOf(id)).toBe("used");
		expect((await send()).body.code).toBe("conflict");

		const late = await upload(owner, "late", "l.txt", "text/plain");
		m.close();
		await vi.waitFor(async () =>
			expect(
				(
					await api(messages.POST, {
						computerId: deviceId,
						agentId: sessionId,
						text: "x",
						uploads: [late],
					})
				).body.code
			).toBe("computer_offline")
		);
		expect(await stateOf(late)).toBe("ready");
	});

	it("sends a withheld file as its notice", async () => {
		extract.mockResolvedValue({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "Withheld by the privacy rule 'no-health' (pipeline 'strict').",
			withheld: { rule: "no-health", pipeline: "strict" },
		});
		const { m, deviceId, sessionId } = await machine();
		const id = await upload(owner, "%PDF-1.4 secret words", "h.pdf", "application/pdf");
		const res = await api(messages.POST, {
			computerId: deviceId,
			agentId: sessionId,
			text: "see",
			uploads: [id],
		});
		expect(res.status).toBe(202);
		const [{ attachments }] = ops(m, "session.prompt") as Sent[];
		const body = textOf((attachments as NonNullable<Sent["attachments"]>)[0].url);
		expect(body).toContain("withheld by the privacy rule 'no-health'");
		expect(body).not.toContain("secret words");
	});

	it("withholds by what this send read, not by an earlier attempt under the same id", async () => {
		const { m, deviceId, sessionId } = await machine();
		const id = await upload(owner, "%PDF-1.4 secret words", "h.pdf", "application/pdf");
		const send = () =>
			api(messages.POST, {
				computerId: deviceId,
				agentId: sessionId,
				text: "see",
				messageId: "again",
				uploads: [id],
			});
		m.onOp("session.prompt", unanswered);
		expect((await send()).body.code).toBe("computer_did_not_answer");

		extract.mockResolvedValue({
			ok: false,
			kind: "refused",
			status: 403,
			reason: "Withheld by the privacy rule 'no-health'.",
			withheld: { rule: "no-health" },
		});
		m.onOp("session.prompt", () => ({}));
		m.opLog.length = 0;
		expect((await send()).status).toBe(202);
		const [{ attachments }] = ops(m, "session.prompt") as Sent[];
		expect(attachments).toHaveLength(1);
		const body = textOf((attachments as NonNullable<Sent["attachments"]>)[0].url);
		expect(body).toContain("withheld by the privacy rule 'no-health'");
		expect(body).not.toContain("read text");
	});

	it("reads and stores nothing for a session the computer does not have", async () => {
		const { m, deviceId } = await machine();
		const id = await upload(owner, "%PDF-1.4 x", "h.pdf", "application/pdf");
		// As galopin answers for an id it does not have.
		m.onOp("session.get", () => {
			throw new OpError("not_found", "No such session.");
		});
		const res = await api(messages.POST, {
			computerId: deviceId,
			agentId: "gone",
			text: "x",
			uploads: [id],
		});
		expect(res.body.code).toBe("not_found");
		expect(extract).not.toHaveBeenCalled();
		expect(await copies(deviceId, "gone")).toBe(0);
		expect(await stateOf(id)).toBe("ready");
		expect(ops(m, "session.prompt")).toEqual([]);
	});

	it("keeps a refused send's copies only while the message may have arrived", async () => {
		const { m, deviceId, sessionId } = await machine();
		const input = { computerId: deviceId, agentId: sessionId, text: "x", messageId: "one" };
		const send = (uploads: string[]) => api(messages.POST, { ...input, uploads });
		const refuse = () => {
			throw new OpError("conflict", "busy");
		};
		const first = await upload(owner, "%PDF-1.4 a", "a.pdf", "application/pdf");

		m.onOp("session.prompt", refuse);
		expect((await send([first])).body.code).toBe("conflict");
		expect(await copies(deviceId, sessionId)).toBe(0);

		m.onOp("session.prompt", unanswered);
		expect((await send([first])).body.code).toBe("computer_did_not_answer");
		// The bytes and their text.
		expect(await copies(deviceId, sessionId)).toBe(2);

		// A later refusal takes its own copies, not the ones that may have been sent.
		const second = await upload(owner, "second", "b.txt", "text/plain");
		m.onOp("session.prompt", refuse);
		expect((await send([second])).body.code).toBe("conflict");
		expect(await copies(deviceId, sessionId)).toBe(2);
	});

	it("keeps the copies another call of the same message still uses", async () => {
		const { m, deviceId, sessionId } = await machine();
		const id = await upload(owner, "shared", "s.txt", "text/plain");
		const send = () =>
			api(messages.POST, {
				computerId: deviceId,
				agentId: sessionId,
				text: "x",
				messageId: "twice",
				uploads: [id],
			});
		const held: Array<(err: Error) => void> = [];
		m.onOp("session.prompt", () => new Promise((_, reject) => held.push(reject)));
		const first = send();
		await vi.waitFor(() => expect(held).toHaveLength(1));
		const second = send();
		await vi.waitFor(() => expect(held).toHaveLength(2));

		held[1](new OpError("conflict", "busy"));
		expect((await second).body.code).toBe("conflict");
		expect(await copies(deviceId, sessionId)).toBe(1);
		held[0](new OpError("conflict", "busy"));
		expect((await first).body.code).toBe("conflict");
		expect(await copies(deviceId, sessionId)).toBe(0);
	});

	it("refuses another user's upload, and neither or both of text and command", async () => {
		const { m, deviceId, sessionId } = await machine();
		const theirs = await upload(stranger, "no", "n.txt", "text/plain");
		const input = { computerId: deviceId, agentId: sessionId };
		const res = await api(messages.POST, { ...input, text: "x", uploads: [theirs] });
		expect(res.body.code).toBe("not_found");
		for (const extra of [{}, { text: "x", command: { name: "init", arguments: "" } }]) {
			expect((await api(messages.POST, { ...input, ...extra })).body.code).toBe("invalid_request");
		}
		expect(ops(m, "session.prompt")).toEqual([]);
	});

	it("runs a command, and refuses one the computer does not list", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.model.commands = [
			{ name: "init", source: "command", hints: [], agent: "plan" },
			// The computer runs the first of a name.
			{ name: "init", source: "skill", hints: [] },
		];
		const input = { computerId: deviceId, agentId: sessionId };
		const listed = await api(commands.GET, { ...input, limit: 1 });
		expect(listed.body).not.toHaveProperty("nextCursor");
		expect(listed.body.items).toEqual([
			{
				name: "init",
				source: "command",
				hints: [],
				modeId: "plan",
				subtask: false,
				shellSnippets: [],
				fileRefs: [],
			},
		]);
		const res = await api(messages.POST, {
			...input,
			command: { name: "init", arguments: "a b" },
		});
		expect(res.status).toBe(202);
		expect(ops(m, "session.command")).toEqual([
			{ sessionId, name: "init", arguments: "a b", clientMessageId: res.body.messageId },
		]);
		const unknown = await api(messages.POST, {
			...input,
			command: { name: "nope", arguments: "" },
		});
		expect(unknown.body.code).toBe("not_found");
	});

	it("asks before it sends to a session open in a terminal, and sends when told to", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.model.commands = [{ name: "init", source: "command", hints: [] }];
		let force = true;
		for (const op of ["session.prompt", "session.command", "session.compact"]) {
			m.onOp<{ force?: boolean }>(op, (args) => {
				if (args.force) return {};
				throw new OpError("open_elsewhere", "open elsewhere", { force, agent: "goose" });
			});
		}
		const input = { computerId: deviceId, agentId: sessionId };
		const command = { command: { name: "init", arguments: "" } };
		for (const [handler, body] of [
			[messages.POST, { ...input, text: "hi" }],
			[messages.POST, { ...input, ...command }],
			[compact.POST, input],
		] as const) {
			const asked = await api(handler, body);
			expect([asked.status, asked.body.code]).toEqual([409, "open_elsewhere"]);
			expect(asked.body.details).toEqual({ force: true, agent: "goose" });
			expect(asked.body.detail).toBe("This session may be open in a terminal.");
			expect((await api(handler, { ...body, force: true })).status).toBeLessThan(300);
		}
		expect(ops(m, "session.prompt").at(-1)).toMatchObject({ force: true });
		expect(ops(m, "session.command").at(-1)).toMatchObject({ force: true });
		expect(ops(m, "session.compact").at(-1)).toEqual({ sessionId, force: true });

		force = false;
		const closed = await api(messages.POST, { ...input, text: "hi" });
		expect(closed.body.detail).toBe(
			"This session is open in a terminal. Close it there, then try again."
		);
		expect(closed.body.details).toEqual({ force: false, agent: "goose" });
	});

	it("withdraws, stops, compacts and reverts", async () => {
		const { m, deviceId, sessionId } = await machine();
		for (const op of ["session.dequeue", "session.compact", "session.revert", "session.unrevert"]) {
			m.onOp(op, () => ({}));
		}
		const input = { computerId: deviceId, agentId: sessionId };
		expect((await api(messages.DELETE, { ...input, messageId: "m1" })).status).toBe(204);
		expect((await api(stop.POST, input)).status).toBe(204);
		expect((await api(compact.POST, input)).status).toBe(204);
		expect((await api(revert.POST, { ...input, messageId: "m2" })).status).toBe(204);
		expect((await api(revert.POST, { ...input, messageId: null })).status).toBe(204);
		expect((await api(revert.POST, input)).status).toBe(400);
		expect(ops(m, "session.dequeue")).toEqual([{ sessionId, id: "m1" }]);
		expect(ops(m, "session.cancel")).toEqual([{ sessionId }]);
		expect(ops(m, "session.revert")).toEqual([{ sessionId, messageId: "m2" }]);
		expect(ops(m, "session.unrevert")).toEqual([{ sessionId }]);
		m.onOp("session.compact", () => {
			throw new OpError("unsupported", "No compaction.");
		});
		expect((await api(compact.POST, input)).body.code).toBe("not_supported_by_computer");
	});

	it("names the files a revert would restore, or says why it cannot", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.onOp("session.revertPreview", () => ({ files: ["a.txt", "src/b.ts"] }));
		const input = { computerId: deviceId, agentId: sessionId };
		const res = await api(revertPreview.POST, { ...input, messageId: "m2" });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ files: ["a.txt", "src/b.ts"] });
		expect(ops(m, "session.revertPreview")).toEqual([{ sessionId, messageId: "m2" }]);
		expect((await api(revertPreview.POST, { ...input, messageId: null })).status).toBe(400);
		m.onOp("session.revertPreview", () => {
			throw new OpError("backend", "It would restore a file outside the workspace.");
		});
		const refused = await api(revertPreview.POST, { ...input, messageId: "m2" });
		expect([refused.status, refused.body.code]).toEqual([502, "upstream_error"]);
		expect(refused.body.detail).toContain("outside the workspace");
		m.onOp("session.revertPreview", () => {
			throw new OpError("unsupported", "No preview.");
		});
		expect((await api(revertPreview.POST, { ...input, messageId: "m2" })).body.code).toBe(
			"not_supported_by_computer"
		);
	});

	it("records what the reviewer needs: who made the session, pasted text, what never arrived", async () => {
		const { m, deviceId } = await machine();
		for (const op of ["session.dequeue", "session.command"]) m.onOp(op, () => ({}));
		m.model.commands = [{ name: "init", source: "command", hints: [] }];
		const made = await api(agents.POST, { computerId: deviceId, workspaceId: "ws1" });
		const input = { computerId: deviceId, agentId: made.body.agent.id };
		const records = async (sessionId: string) =>
			(await sessionOrigins(owner.user._id, deviceId, sessionId)).records;

		await api(messages.POST, { ...input, text: "x", messageId: "m1", pasted: true });
		await api(messages.POST, { ...input, text: "y", messageId: "m2" });
		await api(messages.DELETE, { ...input, messageId: "m2" });
		m.onOp("session.command", () => {
			throw new OpError("forbidden", "no");
		});
		const command = { name: "init", arguments: "" };
		await api(messages.POST, { ...input, command, messageId: "m3", pasted: false });
		const all = await sessionOrigins(owner.user._id, deviceId, input.agentId);
		expect(all.created).toBe(true);
		expect(all.records.get("m1")).toMatchObject({ origin: "typed", pasted: true });
		expect(all.records.get("m1")).not.toHaveProperty("withdrawn");
		expect(all.records.get("m2")).toMatchObject({ origin: "typed", withdrawn: true });
		expect(all.records.get("m2")).not.toHaveProperty("pasted");
		expect(all.records.get("m3")).toMatchObject({
			origin: "command",
			pasted: false,
			withdrawn: true,
		});

		const next = await api(handoff.POST, { ...input, prompt: "go", carry: false, pasted: true });
		const [first] = (await records(next.body.agent.id)).values();
		expect(first).toMatchObject({ origin: "typed", pasted: true });
	});

	it("hands off in the source's mode unless told", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.model.sessions[0].modeId = "plan";
		const input = { computerId: deviceId, agentId: sessionId, prompt: "go", carry: false };
		expect((await api(handoff.POST, input)).body.agent.modeId).toBe("plan");
		expect((await api(handoff.POST, { ...input, modeId: "build" })).body.agent.modeId).toBe(
			"build"
		);
		expect(ops(m, "session.create").map((a) => (a as { modeId?: string }).modeId)).toEqual([
			"plan",
			"build",
		]);
	});

	it("asks the session's own agent for its models, and starts on the one named", async () => {
		const { m, deviceId } = await machine({
			agents: [{ engine: "opencode", default: true }, { engine: "vibe" }],
		});
		m.model.backendModels.set(AGENT_IDS.vibe, [
			{ id: "mistral-small", label: "V", providerId: "pystino", isDefault: true },
		]);
		const started = await api(agents.POST, {
			computerId: deviceId,
			workspaceId: "ws1",
			engineId: AGENT_IDS.vibe,
			modelId: "mistral-small",
		});
		expect(started.status).toBe(201);
		const input = { computerId: deviceId, agentId: started.body.agent.id };
		expect((await api(agents.PATCH, { ...input, model: "mistral-small" })).status).toBe(204);
	});

	it("hands off to a computer without the session's agent on its default one", async () => {
		const { m, deviceId, sessionId } = await machine({
			agents: [{ engine: "goose", default: true }],
		});
		m.model.sessions[0].backend = AGENT_IDS.goose;
		const target = await machine();
		const next = await api(handoff.POST, {
			computerId: deviceId,
			agentId: sessionId,
			targetComputerId: target.deviceId,
			workspaceId: "ws1",
			prompt: "go",
			carry: false,
		});
		expect(next.status).toBe(201);
		expect(ops(target.m, "session.create")[0]).not.toHaveProperty("backend");
	});

	it("copies a session held on Plan onto Deny, on an engine without a plan agent", async () => {
		const { m, deviceId, sessionId } = await machine();
		Object.assign(m.model.sessions[0], {
			backend: "acp:vibe",
			modeId: "ask",
			permissionMode: "deny",
		});
		m.onOp<{ workspaceId: string }>("session.create", (args) => {
			const made = session("copy", { ...args, backend: "acp:vibe", modeId: "ask" });
			m.model.sessions.push(made);
			return { session: made };
		});
		const input = { computerId: deviceId, agentId: sessionId, prompt: "go", carry: false };
		const copy = await api(handoff.POST, input);
		expect([copy.status, copy.body.agent.permissions]).toEqual([201, "deny"]);
		const names = m.opLog.map((e) => e.op);
		expect(names.indexOf("session.setPermissionMode")).toBeGreaterThan(-1);
		expect(names.indexOf("session.setPermissionMode")).toBeLessThan(
			names.indexOf("session.prompt")
		);
	});

	it("starts and switches to Plan on Deny where the engine has no plan agent", async () => {
		const { m, deviceId } = await machine();
		m.onOp<{ workspaceId: string }>("session.create", (args) => {
			const made = session("new", { ...args, backend: "acp:vibe", modeId: "ask" });
			m.model.sessions.push(made);
			return { session: made };
		});
		const made = await api(agents.POST, { computerId: deviceId, workspaceId: "ws1" });
		expect(made.body.agent.permissions).toBe("deny");
		m.onOp("session.setMode", () => ({
			session: session("new", { backend: "acp:vibe", modeId: "ask" }),
		}));
		await api(agents.PATCH, { computerId: deviceId, agentId: "new", mode: "plan" });
		expect(ops(m, "session.setPermissionMode")).toHaveLength(2);
		// Moving off Plan with the selector is the user's to do.
		await api(agents.PATCH, { computerId: deviceId, agentId: "new", permissions: "ask" });
		expect(ops(m, "session.setPermissionMode").at(-1)).toMatchObject({ mode: "ask" });
	});

	it("leaves no session behind when Plan cannot be set", async () => {
		const { m, deviceId } = await machine();
		m.onOp<{ workspaceId: string }>("session.create", (args) => ({
			session: session("new", { ...args, backend: "acp:vibe", modeId: "ask" }),
		}));
		m.onOp("session.setPermissionMode", () => {
			throw new OpError("unsupported", "no selector");
		});
		m.onOp("session.archive", () => ({}));
		const made = await api(agents.POST, { computerId: deviceId, workspaceId: "ws1" });
		expect(made.status).toBeGreaterThanOrEqual(400);
		expect(ops(m, "session.archive")).toEqual([{ sessionId: "new" }]);
	});

	it("falls back from a native fork only when the computer cannot fork", async () => {
		const { m, deviceId, sessionId } = await machine();
		const input = {
			computerId: deviceId,
			agentId: sessionId,
			prompt: "go",
			carry: false,
			native: true,
		};
		m.onOp("session.fork", () => {
			throw new OpError("not_found", "session not found", { reason: "session_gone" });
		});
		expect((await api(handoff.POST, input)).body.code).toBe("not_found");
		expect(ops(m, "session.create")).toEqual([]);
		m.onOp("session.fork", () => {
			throw new OpError("unsupported", 'unknown op "session.fork"');
		});
		expect((await api(handoff.POST, input)).status).toBe(201);
		expect(ops(m, "session.create")).toHaveLength(1);
	});

	it("hands off to the same computer and to another of the user's, not to anyone else's", async () => {
		const source = await machine();
		const target = await machine();
		const theirs = await machine({}, stranger);
		const input = {
			computerId: source.deviceId,
			agentId: source.sessionId,
			prompt: "carry on",
			carry: false,
		};
		const same = await api(handoff.POST, input);
		expect([same.status, same.body.computerId]).toEqual([201, source.deviceId]);
		expect(same.body.agent.title).toBe(`Fork: Session ${source.sessionId}`);

		const moved = await api(handoff.POST, { ...input, targetComputerId: target.deviceId });
		expect(moved.body.computerId).toBe(target.deviceId);
		expect(ops(target.m, "session.prompt")).toHaveLength(1);

		const stolen = await api(handoff.POST, { ...input, targetComputerId: theirs.deviceId });
		expect(stolen.body.code).toBe("not_found");
		expect(ops(theirs.m, "session.create")).toEqual([]);
	});
});

describe("engines, usage, changes and marks", () => {
	it("lists the engines, their allowed models and their modes", async () => {
		const { m, deviceId } = await machine();
		m.model.models = [
			{ id: "pystino/a", label: "A", providerId: "pystino", efforts: ["low"] },
			{ id: "other/b", label: "B", providerId: "other" },
		];
		m.model.modes = [{ id: "plan", label: "Plan" }];
		const list = await api(engines.GET, { computerId: deviceId });
		expect(list.body).toEqual({
			items: [{ id: "opencode", version: "1.18.31", default: true }],
			enrollmentExpired: false,
		});
		const input = { computerId: deviceId, engineId: "opencode" };
		expect((await api(models.GET, input)).body).toEqual({
			items: [{ id: "pystino/a", label: "A", isDefault: false, images: false, efforts: ["low"] }],
			hidden: 1,
		});
		// The engine's own order, all at once: no page to go missing from.
		m.model.modes = [
			{ id: "plan", label: "Plan" },
			{ id: "build", label: "Build" },
		];
		expect((await api(modes.GET, { ...input, limit: 1 })).body).toEqual({
			items: [
				{ id: "plan", label: "Plan" },
				{ id: "build", label: "Build" },
			],
		});
		expect((await api(models.GET, { ...input, engineId: "nope" })).body.code).toBe("not_found");
	});

	it("has no usage to report without a gateway token", async () => {
		const { deviceId, sessionId } = await machine();
		const res = await api(usage.GET, { computerId: deviceId, agentId: sessionId });
		expect(res.body).toEqual({ available: false });
	});

	it("asks the gateway with the caller's own token", async () => {
		const { deviceId, sessionId } = await machine();
		const get = vi.spyOn(gateway, "get").mockResolvedValue({ tags: [] });
		const res = await testRequest(usage.GET, {
			path: `/api/v3/agents/usage?computerId=${deviceId}&agentId=${sessionId}`,
			headers: { authorization: `Bearer ${(await appToken(owner)).token}` },
			locals: { token: "callers-own" },
		});
		expect(await res.json()).toEqual({ available: true });
		expect(get.mock.calls.map(([token]) => token)).toEqual(["callers-own"]);
		get.mockRestore();
	});

	it("lists what changed, by turn, session or uncommitted", async () => {
		const { m, deviceId, sessionId } = await machine({
			machine: { mode: "agent", capabilities: { sessionChanges: true } },
		});
		const input = { computerId: deviceId, agentId: sessionId };
		m.onOp<{ messageId?: string }>("session.changes", ({ messageId }) => ({
			source: "git",
			scope: messageId ? "turn" : "session",
			since: Date.parse("2026-01-01T00:00:00Z"),
			files: [{ path: "a", status: "added", before: null, after: "x", additions: 1 }],
		}));
		m.onOp("session.diff", () => ({
			files: [{ path: "b", status: "deleted", before: "y", after: "", additions: 0, deletions: 1 }],
		}));
		expect((await api(changes.GET, { ...input, scope: "session" })).body).toEqual({
			source: "git",
			scope: "session",
			running: false,
			since: "2026-01-01T00:00:00.000Z",
			truncated: false,
			computerOutdated: false,
			files: [
				{
					path: "a",
					status: "added",
					oldText: "",
					newText: "x",
					binary: false,
					large: false,
					redacted: false,
				},
			],
		});
		const turn = await api(changes.GET, { ...input, scope: "turn", messageId: "m1" });
		expect(turn.body.scope).toBe("turn");
		expect(ops(m, "session.changes")).toEqual([{ sessionId }, { sessionId, messageId: "m1" }]);
		const uncommitted = await api(changes.GET, { ...input, scope: "uncommitted" });
		expect(uncommitted.body).toMatchObject({ source: "uncommitted", scope: "workspace" });
		expect(uncommitted.body.files[0].path).toBe("b");
		for (const wrong of [{ scope: "turn" }, { scope: "session", messageId: "m1" }]) {
			expect((await api(changes.GET, { ...input, ...wrong })).body.code).toBe("invalid_request");
		}
	});

	it("says a galopin is too old to tell a turn's changes", async () => {
		const { deviceId, sessionId } = await machine();
		const res = await api(changes.GET, {
			computerId: deviceId,
			agentId: sessionId,
			scope: "session",
		});
		expect(res.body).toMatchObject({ computerOutdated: true, source: "uncommitted" });
	});

	it("saves and reads review marks, per computer, without asking it", async () => {
		const first = await machine();
		const second = await machine();
		const input = { computerId: first.deviceId, agentId: first.sessionId };
		const mark = { turn: "m1", pair: "p", kept: true, keptHunks: ["h"], reverted: [] };
		first.m.close();
		for (const path of ["b", "a"]) {
			expect((await api(marks.PUT, { ...input, ...mark, path })).status).toBe(204);
		}
		const page = await api(marks.GET, { ...input, turn: "m1", limit: 1 });
		expect(page.body.items).toEqual([
			{ path: "a", pair: "p", kept: true, deleted: false, keptHunks: ["h"], reverted: [] },
		]);
		const rest = await api(marks.GET, { ...input, turn: "m1", cursor: page.body.nextCursor });
		expect(rest.body.items.map((i: { path: string }) => i.path)).toEqual(["b"]);
		const elsewhere = await api(marks.GET, {
			computerId: second.deviceId,
			agentId: first.sessionId,
			turn: "m1",
		});
		expect(elsewhere.body.items).toEqual([]);
	});
});

/** The code panel's route, as the web interface's cookie session. */
async function panel(method: "POST" | "DELETE", path: string, body?: unknown) {
	const res = await testRequest(method === "POST" ? old.POST : old.DELETE, {
		path: `/api/v2/code/${path}`,
		method,
		headers: {
			cookie: owner.cookie,
			origin: TEST_ORIGIN,
			...(body ? { "content-type": "application/json" } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	return res.status;
}

/** What a call left behind: the ops it sent and the audit rows, without what differs each time. */
async function trace(m: Machine, run: () => Promise<number>) {
	m.opLog.length = 0;
	await db().codeAudit.deleteMany({});
	await db().codeMessageOrigins.deleteMany({});
	const status = await run();
	const rows = await db().codeAudit.find({}).sort({ at: 1 }).toArray();
	const origins = await db().codeMessageOrigins.find({}).toArray();
	return {
		ok: status < 300,
		ops: m.opLog.map(({ op, args }) => {
			const rest = { ...((args ?? {}) as Record<string, unknown>) };
			delete rest.clientMessageId;
			// A session made by the call has a new id each time.
			if (typeof rest.sessionId === "string" && !rest.sessionId.startsWith("ses-")) {
				rest.sessionId = "new";
			}
			return [op, rest];
		}),
		audit: rows.map((row) => {
			const rest = { ...row } as Record<string, unknown>;
			for (const own of ["_id", "at", "ip", "userAgent"]) delete rest[own];
			return rest;
		}),
		origins: origins.map((o) => [o.origin, o.sessionId.startsWith("ses-")]),
	};
}

describe("the old route and the new one", () => {
	it("do the same on the computer, and leave the same records", async () => {
		const { m, deviceId, sessionId } = await machine();
		m.model.commands = [{ name: "init", source: "command", hints: [], shell: false }];
		const base = `v1/agents/${sessionId}`;
		const q = `?device=${deviceId}`;
		const ids = { computerId: deviceId, agentId: sessionId };
		const status = async (res: ReturnType<typeof api>) => (await res).status;
		const cases: Array<[() => Promise<number>, () => Promise<number>]> = [
			[
				() => panel("POST", `${base}/messages${q}`, { text: "hi" }),
				() => status(api(messages.POST, { ...ids, text: "hi" })),
			],
			[
				() => panel("POST", `${base}/command${q}`, { name: "init", arguments: "" }),
				() => status(api(messages.POST, { ...ids, command: { name: "init", arguments: "" } })),
			],
			[
				() => panel("POST", `${base}/permission-mode${q}`, { mode: "ask", auto: true }),
				() => status(api(agents.PATCH, { ...ids, permissions: "auto" })),
			],
			[
				() => panel("POST", `${base}/model${q}`, { modelId: "pystino/m" }),
				() => status(api(agents.PATCH, { ...ids, model: "pystino/m" })),
			],
			[
				() => panel("POST", `${base}/handoff${q}`, { prompt: "go", carry: true }),
				() => status(api(handoff.POST, { ...ids, prompt: "go", carry: true })),
			],
		];
		const made = () => m.model.sessions.splice(1);
		for (const [before, after] of cases) {
			const was = await trace(m, before);
			made();
			const is = await trace(m, after);
			made();
			expect(was.ok).toBe(true);
			expect(is).toEqual(was);
		}

		// A refusal is audited alike, and answered with the same status and sentence.
		m.onOp("session.setPermissionMode", () => {
			throw new OpError("invalid", "a subagent follows its root");
		});
		const was = await trace(m, () =>
			panel("POST", `${base}/permission-mode${q}`, { mode: "allow" })
		);
		const is = await trace(m, () => status(api(agents.PATCH, { ...ids, permissions: "allow" })));
		expect([was.ok, is]).toEqual([false, was]);
		expect(was.audit[0]).toMatchObject({ action: "permission.mode", outcome: "refused" });
	});

	it("delete alike", async () => {
		const { m, deviceId, sessionId } = await machine();
		const ids = { computerId: deviceId, agentId: sessionId };
		const was = await trace(m, () => panel("DELETE", `v1/agents/${sessionId}?device=${deviceId}`));
		m.model.sessions.push(session(sessionId));
		const is = await trace(m, async () => (await api(agents.DELETE, ids)).status);
		expect(was.ok).toBe(true);
		expect(is).toEqual(was);
	});
});
