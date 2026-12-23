/**
 * `/api/v3/terminals` and its WebSocket against a fake machine over real sockets and real Mongo:
 * who gets through, what a ticket opens and what closes it. The relay itself (credits, reconnects)
 * is the old address's spec (`terminal.spec.ts`): one server serves both.
 */
import { createServer, request, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocket, WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ access: true, terminal: true }));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => flags.access,
	codeAgentsAllowedForOwner: () => flags.access,
	codeTerminalEnabled: () => flags.terminal,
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
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { appSessionId } = await import("#lib/server/appSignIn/sessionId.ts");
const { acceptMachineConnection } = await import("#lib/server/code/machines.ts");
const { confirmPendingDevice } = await import("#lib/server/code/deviceActions.ts");
const {
	handleTerminalUpgrade,
	_setRecheckIntervalMsForTests,
	_setAppSocketLifetimeMsForTests,
	MAX_TERMINALS_PER_SIGN_IN,
	MAX_APP_TERMINALS_PER_USER,
	APP_SOCKET_LIFETIME_MS,
	MAX_TERMINALS_PER_USER,
} = await import("#lib/server/code/terminalServer.ts");
const { mintTerminalTicket } = await import("#lib/server/code/terminalTickets.ts");
const { TERMINAL_CONNECT_PATH, TERMINAL_CLOSE_RECONNECT, terminalServerMessage } =
	await import("#lib/api/v3/terminalSocket.ts");
const { TERMINAL_PATH, decodeBinaryFrame, encodeBinaryFrame, BIN_TERM_INPUT } =
	await import("#lib/types/machineProtocol.ts");
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const terminals = await import("../../../../../routes/api/v3/terminals/+server.ts");
const tickets = await import("../../../../../routes/api/v3/terminals/ticket/+server.ts");
const { FakeMachine } = await import("../../../../../../tests/fake-machine");

type User = Awaited<ReturnType<typeof twoUsers>>["owner"];
type Machine = InstanceType<typeof FakeMachine>;
type Options = ConstructorParameters<typeof FakeMachine>[2];

const ORIGIN = "https://vitest.invalid"; // the mocked PUBLIC_ORIGIN
const DAY = 24 * 3600 * 1000;

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let owner: User;
let stranger: User;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: Machine[] = [];
const sockets: WebSocket[] = [];

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		if (!req.headers["x-test-machine"]) {
			// As the server's own dispatcher does for one that fails.
			handleTerminalUpgrade(req, socket, head).catch(() => socket.destroy());
			return;
		}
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
	flags.terminal = true;
	({ owner, stranger } = await twoUsers());
});

afterEach(async () => {
	_setRecheckIntervalMsForTests(60_000);
	_setAppSocketLifetimeMsForTests(null);
	vi.useRealTimers();
	for (const ws of sockets.splice(0)) {
		ws.on("error", () => {});
		ws.terminate();
	}
	for (const m of open.splice(0)) m.close();
	await new Promise((r) => setTimeout(r, 100));
	principals.clear();
	await cleanupTestData();
});

const POLICY = { workspaceRoots: [], allowFreeModels: false };
const TERMINAL: Options = {
	machine: { capabilities: { terminal: true } },
	policy: { ...POLICY, terminal: "allowed" },
};

async function machine(options: Options = TERMINAL, id: string = randomUUID(), model?: unknown) {
	principals.set(id, {
		userId: owner.user._id,
		sub: owner.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const m = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options,
		model as never
	);
	open.push(m);
	const { deviceId } = await m.hello();
	const row = await db().codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (row && row.status === "pending") await confirmPendingDevice(row);
	return { m, computerId: deviceId, id };
}

const app = () => appToken(owner);
const q = (values: Record<string, string>) => new URLSearchParams(values).toString();
const WORKSPACE = "ws1";

/** A computer with one terminal opened through the API. */
async function withTerminal() {
	const found = await machine();
	const res = await call(terminals.POST, await app(), {
		body: { computerId: found.computerId, workspaceId: WORKSPACE, cols: 80, rows: 24 },
	});
	expect(res.status).toBe(201);
	return { ...found, terminalId: res.body.id as string };
}

async function ticketFor(
	found: { computerId: string; terminalId: string },
	as: Parameters<typeof call>[1]
) {
	const res = await call(tickets.POST, as, {
		body: { computerId: found.computerId, terminalId: found.terminalId },
	});
	expect(res.status).toBe(200);
	return res.body as { ticket: string; expiresAt: string };
}

/** The sign-in just made, newest first. */
const newestSignIn = async () => {
	const row = await db()
		.appSignIns.find({ userId: owner.user._id })
		.sort({ _id: -1 })
		.limit(1)
		.next();
	return row?._id as ObjectId;
};

type Frame = { text?: Record<string, unknown>; binary?: { offset: number; data: string } };
const inbox = new WeakMap<WebSocket, Frame[]>();

function connect(
	ticket: string,
	{ origin, from, path = TERMINAL_CONNECT_PATH }: { origin?: string; from?: number; path?: string }
) {
	const query = q({ ticket, ...(from !== undefined ? { from: String(from) } : {}) });
	const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?${query}`, {
		headers: origin === undefined ? {} : { origin },
	});
	sockets.push(ws);
	const queue: Frame[] = [];
	inbox.set(ws, queue);
	ws.on("message", (raw: unknown, isBinary: boolean) => {
		const data = raw as Buffer;
		if (!isBinary) {
			const text = JSON.parse(data.toString());
			terminalServerMessage.parse(text);
			queue.push({ text });
			return;
		}
		const frame = decodeBinaryFrame(data);
		if (frame) queue.push({ binary: { offset: frame.offset, data: frame.payload.toString() } });
	});
	return ws;
}

async function next(ws: WebSocket): Promise<Frame> {
	return vi.waitFor(
		() => {
			const frame = inbox.get(ws)?.shift();
			if (!frame) throw new Error("nothing yet");
			return frame;
		},
		{ timeout: 10_000, interval: 10 }
	);
}

/** 101 when the socket opens, the HTTP status when it is refused. */
const upgrade = (ws: WebSocket) =>
	new Promise<number>((resolve, reject) => {
		ws.once("open", () => resolve(101));
		ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
		ws.once("error", reject);
	});

const closed = (ws: WebSocket, timeoutMs = 5_000) =>
	new Promise<{ code: number; reason: string }>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("never closed")), timeoutMs);
		ws.once("close", (code, reason) => {
			clearTimeout(timer);
			resolve({ code, reason: reason.toString() });
		});
	});

/** Open, and attached: the first frame of a new viewer is `reset`. */
async function attached(ws: WebSocket) {
	expect(await upgrade(ws)).toBe(101);
	expect((await next(ws)).text).toMatchObject({ t: "reset" });
	return ws;
}

const type = (ws: WebSocket, text: string) =>
	ws.send(
		encodeBinaryFrame({
			kind: BIN_TERM_INPUT,
			channel: "b",
			offset: 0,
			payload: Buffer.from(text),
		})
	);

describe("who gets through", () => {
	const everyCall = (computerId: string, terminalId: string) =>
		[
			[terminals.GET, { query: q({ computerId, workspaceId: WORKSPACE }) }],
			[terminals.POST, { body: { computerId, workspaceId: WORKSPACE, cols: 80, rows: 24 } }],
			[terminals.PATCH, { body: { computerId, terminalId, name: "x" } }],
			[terminals.DELETE, { query: q({ computerId, terminalId }) }],
			[tickets.POST, { body: { computerId, terminalId } }],
		] as const;

	async function refusals(
		as: Parameters<typeof call>[1],
		computerId: string,
		status: number,
		code: string
	) {
		for (const [handler, options] of everyCall(computerId, "t1")) {
			const res = await call(handler, as, options);
			expect([res.status, res.body.code]).toEqual([status, code]);
		}
	}

	it("refuses signed out, another user, an administrator and an old sign-in", async () => {
		const { computerId } = await machine();
		await refusals("signedOut", computerId, 401, "unauthenticated");
		await refusals(await appToken(stranger), computerId, 404, "not_found");
		await db().users.updateOne({ _id: stranger.user._id }, { $set: { isAdmin: true } });
		await refusals(await appToken(stranger), computerId, 404, "not_found");
		const old = await signIn(owner.user._id, {
			authTime: new Date(Date.now() - 8 * DAY),
			boundUntil: new Date(Date.now() + 3_600_000),
		});
		await refusals({ token: old.accessToken }, computerId, 401, "reauth_required");
	});

	it("refuses a computer that offers connectors only", async () => {
		const { computerId } = await machine({
			machine: { mode: "connectors", capabilities: { mcp: true } },
		});
		await refusals(await app(), computerId, 404, "not_found");
	});

	it("answers the deployment's switch and the computer's veto", async () => {
		const denied = await machine({
			machine: { capabilities: { terminal: true } },
			policy: { ...POLICY, terminal: "denied" },
		});
		await refusals(await app(), denied.computerId, 403, "refused_by_computer");
		flags.terminal = false;
		await refusals(await app(), denied.computerId, 404, "not_found");
	});
});

describe("the calls", () => {
	it("opens, lists, renames and closes, with the audit rows", async () => {
		const found = await withTerminal();
		const { computerId, terminalId } = found;
		const at = { query: q({ computerId, workspaceId: WORKSPACE }) };
		const list = await call(terminals.GET, await app(), at);
		expect(list.body.items).toEqual([
			{
				id: terminalId,
				workspaceId: WORKSPACE,
				name: "Terminal",
				cwd: ".",
				shell: "/bin/sh",
				cols: 80,
				rows: 24,
				createdAt: expect.any(String),
				state: "running",
			},
		]);
		expect(list.body.nextCursor).toBeNull();

		const renamed = await call(terminals.PATCH, await app(), {
			body: { computerId, terminalId, name: "build" },
		});
		expect(renamed.body.name).toBe("build");

		const gone = await call(terminals.DELETE, await app(), {
			query: q({ computerId, terminalId }),
		});
		expect(gone.status).toBe(204);
		expect((await call(terminals.GET, await app(), at)).body.items[0]).toMatchObject({
			state: "exited",
			exitCode: 0,
		});
		const rows = await db()
			.codeAudit.find({ deviceId: new ObjectId(computerId) })
			.toArray();
		expect(rows.map((r) => r.action)).toEqual(
			expect.arrayContaining(["terminal.open", "terminal.close"])
		);
	});

	it("says when a ticket ends", async () => {
		const found = await withTerminal();
		const before = Date.now();
		const { expiresAt } = await ticketFor(found, await app());
		const left = new Date(expiresAt).getTime() - before;
		expect(left).toBeGreaterThan(25_000);
		expect(left).toBeLessThanOrEqual(30_000 + 5_000);
	});
});

describe("the WebSocket", () => {
	it("opens for an app without an Origin, or with this one, and relays", async () => {
		const found = await withTerminal();
		for (const origin of [undefined, ORIGIN]) {
			const ws = await attached(connect((await ticketFor(found, await app())).ticket, { origin }));
			type(ws, "ls");
			expect((await next(ws)).binary?.data).toContain("ls");
			ws.close();
		}
	});

	it("takes each ticket once, and not after 30 seconds", async () => {
		const found = await withTerminal();
		const { ticket } = await ticketFor(found, await app());
		await attached(connect(ticket, {}));
		expect(await upgrade(connect(ticket, {}))).toBe(401);

		const late = await ticketFor(found, await app());
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
		expect(await upgrade(connect(late.ticket, {}))).toBe(401);
	});

	it("refuses a foreign Origin without spending the ticket", async () => {
		const found = await withTerminal();
		const { ticket } = await ticketFor(found, await app());
		for (const origin of ["https://evil.invalid", "null"]) {
			expect(await upgrade(connect(ticket, { origin }))).toBe(403);
		}
		expect(await upgrade(connect(ticket, {}))).toBe(101);
	});

	it("needs the Origin of a web ticket, on both addresses", async () => {
		const found = await withTerminal();
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const web = () => ticketFor(found, { cookie: owner.cookie });
		expect(await upgrade(connect((await web()).ticket, {}))).toBe(403);
		expect(await upgrade(connect((await web()).ticket, { path: TERMINAL_PATH }))).toBe(403);
		await attached(connect((await web()).ticket, { origin: ORIGIN }));
	});

	it("keeps the old address asking for an Origin, an app's ticket included", async () => {
		const found = await withTerminal();
		const { ticket } = await ticketFor(found, await app());
		expect(await upgrade(connect(ticket, { path: TERMINAL_PATH }))).toBe(403);
		// Refused before the ticket was looked at, as before.
		expect(await upgrade(connect(ticket, {}))).toBe(101);
	});

	it("holds a ticket to the sign-in that asked for it", async () => {
		const found = await withTerminal();
		const first = await ticketFor(found, await app());
		const firstSignIn = await newestSignIn();
		const second = await ticketFor(found, await app());
		await endAppSignIn(firstSignIn, "test");
		expect(await upgrade(connect(first.ticket, {}))).toBe(403);
		expect(await upgrade(connect(second.ticket, {}))).toBe(101);
	});

	it("closes at once when the sign-in is removed, and relays nothing more", async () => {
		const found = await withTerminal();
		const ws = await attached(connect((await ticketFor(found, await app())).ticket, {}));
		const id = await newestSignIn();
		// What reaches the computer at all: a detached channel would ignore it anyway.
		const relayed = vi.spyOn(
			found.m as unknown as { handleBinaryMessage(raw: Buffer): void },
			"handleBinaryMessage"
		);
		// A client that does not answer the close must not keep typing.
		const raw = (ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
		raw.pause();
		const end = closed(ws);
		await endAppSignIn(id, "test");
		await new Promise((r) => setTimeout(r, 500));
		type(ws, "after-removal");
		await new Promise((r) => setTimeout(r, 500));
		expect(relayed).not.toHaveBeenCalled();
		raw.resume();
		// Well inside the 60 s re-check.
		expect(await end).toEqual({ code: 4403, reason: "logged out, revoked or unpaired" });
	});

	async function unbounded(found: { computerId: string; terminalId: string }) {
		await signIn(owner.user._id);
		return mintTerminalTicket({
			userId: owner.user._id.toString(),
			sessionId: appSessionId(await newestSignIn()),
			deviceId: found.computerId,
			terminalId: found.terminalId,
		});
	}

	it.each([
		[
			"the background grant goes",
			"logged out, revoked or unpaired",
			() => db().scheduleGrants.deleteMany({ userId: owner.user._id }),
		],
		[
			"the right to agents goes",
			"logged out, revoked or unpaired",
			async () => (flags.access = false),
		],
		[
			"the sign-in grows old",
			"reauth_required",
			() =>
				db().appSignIns.updateMany(
					{ userId: owner.user._id },
					{ $set: { authTime: new Date(Date.now() - 8 * DAY) } }
				),
		],
	])("closes at the re-check when %s", async (_what, reason, lose) => {
		_setRecheckIntervalMsForTests(100);
		const found = await withTerminal();
		const ws = await attached(connect(await unbounded(found), {}));
		const end = closed(ws);
		await new Promise((r) => setTimeout(r, 250));
		expect(ws.readyState).toBe(WebSocket.OPEN);
		await lose();
		expect(await end).toEqual({ code: 4403, reason });
	});

	it("resumes from an offset, with no reset", async () => {
		const found = await withTerminal();
		found.m.pushTerminalOutput(found.terminalId, Buffer.from("seen-unseen"));
		const ws = connect((await ticketFor(found, await app())).ticket, { from: 5 });
		expect(await upgrade(ws)).toBe(101);
		expect((await next(ws)).binary).toEqual({ offset: 5, data: "unseen" });
	});

	it("keeps the resume point while the computer is away", async () => {
		const found = await withTerminal();
		found.m.pushTerminalOutput(found.terminalId, Buffer.from("seen-unseen"));
		const { ticket } = await ticketFor(found, await app());
		found.m.close();
		await new Promise((r) => setTimeout(r, 200));
		const ws = connect(ticket, { from: 5 });
		expect(await upgrade(ws)).toBe(101);
		await new Promise((r) => setTimeout(r, 200));
		await machine(TERMINAL, found.id, found.m.model);
		expect((await next(ws)).text).toEqual({ t: "machine-online" });
		expect((await next(ws)).binary).toEqual({ offset: 5, data: "unseen" });
	});
});

describe("open connections", () => {
	type Found = Awaited<ReturnType<typeof withTerminal>>;

	/** A ticket maker for one new app sign-in, without the API call. */
	async function appTickets(found: Found) {
		await signIn(owner.user._id);
		const sessionId = appSessionId(await newestSignIn());
		return () =>
			mintTerminalTicket({
				userId: owner.user._id.toString(),
				sessionId,
				deviceId: found.computerId,
				terminalId: found.terminalId,
			});
	}

	async function fill(ticket: () => string, count: number) {
		const all = [];
		for (let i = 0; i < count; i++) {
			const ws = connect(ticket(), {});
			expect(await upgrade(ws)).toBe(101);
			all.push(ws);
		}
		return all;
	}

	/** A place comes back once the server has seen the socket close. */
	const opensAgain = (ticket: () => string) =>
		vi.waitFor(async () => expect(await upgrade(connect(ticket(), {}))).toBe(101), {
			timeout: 5_000,
		});

	it("holds an app sign-in to 16, and gives a place back once", async () => {
		expect(MAX_TERMINALS_PER_SIGN_IN).toBe(16);
		const found = await withTerminal();
		const ticket = await appTickets(found);
		const [first] = await fill(ticket, 16);
		expect(await upgrade(connect(ticket(), {}))).toBe(429);
		first.close();
		await opensAgain(ticket);
		expect(await upgrade(connect(ticket(), {}))).toBe(429);
	}, 60_000);

	it("holds a user to 32 across sign-ins and both addresses", async () => {
		expect(MAX_TERMINALS_PER_USER).toBe(32);
		const found = await withTerminal();
		await fill(await appTickets(found), 16);
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const web = () =>
			mintTerminalTicket({
				userId: owner.user._id.toString(),
				sessionId: owner.session.sessionId,
				deviceId: found.computerId,
				terminalId: found.terminalId,
			});
		for (let i = 0; i < 16; i++) {
			expect(await upgrade(connect(web(), { origin: ORIGIN, path: TERMINAL_PATH }))).toBe(101);
		}
		const third = await appTickets(found);
		expect(await upgrade(connect(third(), {}))).toBe(429);
		expect(await upgrade(connect(web(), { origin: ORIGIN, path: TERMINAL_PATH }))).toBe(429);
	}, 60_000);

	it("holds all of a user's apps to 24 together, leaving the web the rest", async () => {
		expect(MAX_APP_TERMINALS_PER_USER).toBe(24);
		const found = await withTerminal();
		const [first] = await fill(await appTickets(found), 16);
		const second = await appTickets(found);
		await fill(second, 8);
		expect(await upgrade(connect(second(), {}))).toBe(429);
		const third = await appTickets(found);
		expect(await upgrade(connect(third(), {}))).toBe(429);
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const web = () =>
			mintTerminalTicket({
				userId: owner.user._id.toString(),
				sessionId: owner.session.sessionId,
				deviceId: found.computerId,
				terminalId: found.terminalId,
			});
		for (let i = 0; i < 8; i++) {
			expect(await upgrade(connect(web(), { origin: ORIGIN, path: TERMINAL_PATH }))).toBe(101);
		}
		first.close();
		await opensAgain(third);
	}, 60_000);

	it("takes no place for a connection that is refused or fails", async () => {
		const found = await withTerminal();
		const ticket = await appTickets(found);
		await fill(ticket, 15);
		flags.access = false;
		for (let i = 0; i < 3; i++) expect(await upgrade(connect(ticket(), {}))).toBe(403);
		flags.access = true;
		const failing = vi
			.spyOn(db().appSignIns, "findOne")
			.mockRejectedValue(new Error("database gone"));
		for (let i = 0; i < 3; i++) await expect(upgrade(connect(ticket(), {}))).rejects.toThrow();
		failing.mockRestore();
		// A request that is not a WebSocket handshake is dropped after the ticket is redeemed.
		for (let i = 0; i < 3; i++) {
			const res = await new Promise<number>((resolve, reject) => {
				const req = request({
					host: "127.0.0.1",
					port,
					path: `${TERMINAL_CONNECT_PATH}?${q({ ticket: ticket() })}`,
					headers: { connection: "Upgrade", upgrade: "websocket" },
				});
				req.on("response", (answer) => resolve(answer.statusCode ?? 0));
				req.on("error", reject);
				req.end();
			});
			expect(res).toBe(400);
		}
		await opensAgain(ticket);
	}, 60_000);

	it("gives the place back when the computer's terminal is cut for lost access", async () => {
		_setRecheckIntervalMsForTests(100);
		const found = await withTerminal();
		const ticket = await appTickets(found);
		const all = await fill(ticket, 16);
		const ends = all.map((ws) => closed(ws));
		flags.access = false;
		await Promise.all(ends);
		flags.access = true;
		_setRecheckIntervalMsForTests(60_000);
		await fill(ticket, 16);
	}, 60_000);

	it("gives an app's socket 30 minutes, not a web one", async () => {
		expect(APP_SOCKET_LIFETIME_MS).toBe(30 * 60_000);
		_setAppSocketLifetimeMsForTests(500);
		const found = await withTerminal();
		await db().sessions.updateOne(
			{ sessionId: owner.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		const web = connect((await ticketFor(found, { cookie: owner.cookie })).ticket, {
			origin: ORIGIN,
		});
		await attached(web);
		const app = connect((await appTickets(found))(), {});
		const end = closed(app);
		await attached(app);
		expect(await end).toEqual({ code: TERMINAL_CLOSE_RECONNECT, reason: "reconnect" });
		expect(web.readyState).toBe(WebSocket.OPEN);
	}, 30_000);
});
