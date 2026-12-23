/**
 * `/api/v3/agents/events` and the transcript's other routes, against a fake computer over a real
 * WebSocket and real Mongo. The stream and the pages must give what the code panel's stream gives.
 */
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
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
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { storeAttachment } = await import("#lib/server/files/attachmentStore.ts");
const { codeAttachmentKey } = await import("#lib/server/codeAttachments.ts");
const { apiRouteEntry } = await import("../route.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const harness = await import("./agentStreamHarness.ts");

const events = await import("../../../../../routes/api/v3/agents/events/+server.ts");
const messages = await import("../../../../../routes/api/v3/agents/messages/+server.ts");
const subagents = await import("../../../../../routes/api/v3/agents/subagents/+server.ts");
const content = await import("../../../../../routes/api/v3/agents/attachments/content/+server.ts");
const images = await import("../../../../../routes/api/v3/agents/images/+server.ts");
const old = await import("../../../../../routes/api/v2/code/agents/[id]/stream/+server.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Session = Awaited<ReturnType<typeof start>>;

let owner: User;
let stranger: User;
let token: { token: string };

beforeAll(async () => {
	await database.ready;
	await harness.startServer();
}, 30_000);
afterAll(() => harness.stopServer());

beforeEach(async () => {
	flags.access = true;
	({ owner, stranger } = await twoUsers());
	// The web asks for a sign-in from the last 7 days too.
	await database.collections.sessions.updateMany(
		{ userId: owner.user._id },
		{ $set: { authTime: new Date() } }
	);
	owner.locals.authTime = new Date();
	token = await appToken(owner);
});

afterEach(async () => {
	harness.closeMachines();
	await new Promise((r) => setTimeout(r, 50));
	await database.collections.codeAudit.deleteMany({});
	await cleanupTestData();
});

let agents = 0;
/** A computer of the owner's with one empty session. */
async function start(backends?: object) {
	const { machine, deviceId } = await harness.machineOf(owner, backends);
	const agentId = `ses-${++agents}`;
	return {
		machine,
		deviceId,
		agentId,
		...harness.recordedSession(machine, agentId),
		another: (id: string) => ({ agentId: id, ...harness.recordedSession(machine, id) }),
	};
}

const query = (at: { deviceId: string; agentId: string }, extra: Record<string, string> = {}) =>
	new URLSearchParams({ computerId: at.deviceId, agentId: at.agentId, ...extra }).toString();

const connect = (at: { deviceId: string; agentId: string }, lastEventId = "") =>
	harness.openStream(events.GET, {
		path: `/api/v3/agents/events?${query(at)}`,
		routeId: "/api/v3/agents/events" as never,
		headers: {
			authorization: `Bearer ${token.token}`,
			...(lastEventId ? { "last-event-id": lastEventId } : {}),
		},
	});

const connectOld = (at: { deviceId: string; agentId: string }) =>
	harness.openStream(old.GET, {
		path: `/api/v2/code/agents/${at.agentId}/stream?device=${at.deviceId}`,
		params: { id: at.agentId },
		headers: { cookie: owner.cookie },
	});

type Stream = Awaited<ReturnType<typeof connect>>;
type Client = ReturnType<typeof harness.v3Client>;

/** Reads until `until` answers true for an event; that one is applied too. */
async function read(stream: Stream, client: Client, until: (e: { event: string }) => boolean) {
	for (;;) {
		const event = await stream.next();
		if (!event) throw new Error("the stream ended early");
		client.seen.push(event);
		client.apply(event);
		if (until(event)) return;
	}
}
const ready = (e: { event: string }) => e.event === "ready";

/** A usage event no recording has: once it arrives, everything sent before it has. */
const MARK = 999;
const mark = (s: Session) =>
	s.emit({
		kind: "usage",
		usage: {
			contextUsed: MARK,
			contextMax: 1000,
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 0,
			reasoning: 4,
			cost: 0,
		},
	});
const marked = (e: { event: string; data: Record<string, unknown> }) =>
	e.event === "usage" && e.data.used === MARK;

/** Follows the session while the whole recording happens. */
async function follow(s: Session, steps: import("./agentStreamHarness.ts").Step[]) {
	const stream = await connect(s);
	const client = harness.v3Client();
	await read(stream, client, ready);
	const after = client.seen.length;
	for (const step of steps) s.emit(step);
	mark(s);
	await read(stream, client, marked as never);
	stream.cancel();
	return { client, after };
}

/** What a client that loads the session now holds. */
async function load(s: { deviceId: string; agentId: string }) {
	const stream = await connect(s);
	const client = harness.v3Client();
	await read(stream, client, ready);
	stream.cancel();
	return client;
}

async function pages(s: { deviceId: string; agentId: string }, extra: Record<string, string> = {}) {
	const res = await call(messages.GET, token, { query: query(s, extra) });
	expect(res.status).toBe(200);
	return res.body as { items: never[]; hasMore: boolean; before?: string };
}

const RECORDINGS = [
	["thinking and tools", harness.THINKING_AND_TOOLS],
	["approvals and sub-agents", harness.APPROVALS_AND_SUBAGENTS],
	["steering, compaction and retries", harness.STEERING_AND_RETRIES],
] as const;

describe.each(RECORDINGS)("a recording of %s", (_name, steps) => {
	it("folds to what the panel's stream folds to, live and loaded", async () => {
		const s = await start();
		const panel = await connectOld(s);
		const updates: never[] = [];
		const until = async (test: (update: { type: string }) => boolean) => {
			for (;;) {
				const event = await panel.next();
				if (!event)
					throw new Error(`ended: ${panel.res.status} ${JSON.stringify(updates).slice(-600)}`);
				updates.push(event.data as never);
				if (test(event.data as { type: string })) return;
			}
		};
		await until((u) => u.type === "historyDone");
		const { client } = await follow(s, steps);
		await until(
			(u) => u.type === "usage" && (u as never as { usage: { used: number } }).usage.used === MARK
		);
		panel.cancel();

		const panelTurns = harness.turnsOfOld(await harness.oldFold(updates));
		expect(panelTurns.length).toBeGreaterThan(1);
		expect(harness.turnsOfV3(client.messages)).toEqual(panelTurns);

		// Loaded afterwards: the same objects from the stream and from the pages.
		const loaded = await load(s);
		const page = await pages(s);
		expect(harness.comparable(page.items)).toEqual(harness.comparable(loaded.messages));
		// And what was followed live is that too, the asks apart (history keeps none).
		expect(harness.comparable(client.messages, { approvals: false })).toEqual(
			harness.comparable(page.items, { approvals: false })
		);
	});

	it("comes back whole wherever its stream is cut", async () => {
		const first = await start();
		const { client: whole, after } = await follow(first, steps);
		const expected = harness.comparable(whole.messages, { approvals: false });
		const total = whole.seen.length - after;
		let replayed = 0;
		for (let cut = 0; cut < total; cut++) {
			const s = first.another(`${first.agentId}-${cut}`);
			const at = { ...first, ...s };
			const client = harness.v3Client();
			let stream = await connect(at);
			await read(stream, client, ready);
			const opened = client.seen.length;
			for (const step of steps) at.emit(step);
			mark(at);
			if (cut > 0) await read(stream, client, () => client.seen.length - opened === cut);
			stream.cancel();
			const resets = client.state.resets;
			stream = await connect(at, client.lastEventId);
			await read(stream, client, ready);
			stream.cancel();
			if (client.state.resets === resets) replayed++;
			expect(harness.comparable(client.messages, { approvals: false }), `cut ${cut}`).toEqual(
				expected
			);
		}
		// Not only by starting over.
		expect(replayed).toBeGreaterThan(0);
	}, 120_000);

	it("goes on after a resume in the middle of the turn", async () => {
		const first = await start();
		const { client: whole } = await follow(first, steps);
		const expected = harness.comparable(whole.messages, { approvals: false });
		let replayed = 0;
		for (let half = 1; half < steps.length; half++) {
			const s = first.another(`${first.agentId}-${half}`);
			const at = { ...first, ...s };
			const client = harness.v3Client();
			let stream = await connect(at);
			await read(stream, client, ready);
			for (const step of steps.slice(0, half)) at.emit(step);
			mark(at);
			await read(stream, client, marked as never);
			stream.cancel();
			const resets = client.state.resets;
			// One more step happens while the client is away, the rest after it is back.
			at.emit(steps[half]);
			stream = await connect(at, client.lastEventId);
			await read(stream, client, ready);
			if (client.state.resets === resets) replayed++;
			for (const step of steps.slice(half + 1)) at.emit(step);
			mark(at);
			await read(stream, client, marked as never);
			stream.cancel();
			expect(harness.comparable(client.messages, { approvals: false }), `after ${half}`).toEqual(
				expected
			);
		}
		expect(replayed).toBeGreaterThan(0);
	}, 120_000);
});

describe("the events", () => {
	it("gives ids to reset, ready and the last event of each of the machine's", async () => {
		const s = await start();
		const { client, after } = await follow(s, harness.THINKING_AND_TOOLS);
		const opening = client.seen.slice(0, after + 1);
		const [reset] = opening;
		const readyEvent = opening.find((e) => e.event === "ready");
		expect(reset.event).toBe("reset");
		expect(reset.id).toMatch(/:-1$/);
		expect(readyEvent?.id).toBeDefined();
		expect(readyEvent?.data).toEqual({ hasMore: false });
		expect(opening.filter((e) => e.id !== undefined).map((e) => e.event)).toEqual([
			"reset",
			"ready",
		]);
		expect(client.seen.filter((e) => e.event === "caughtUp").map((e) => e.id)).toEqual([undefined]);
		// One `tool` part of the machine's that ends a part and starts a call: one id, at the end.
		const call = client.seen.findIndex((e) => e.event === "tool");
		expect(client.seen[call - 1].event).toBe("partEnd");
		expect(client.seen[call - 1].id).toBeUndefined();
		expect(client.seen[call].id).toBeDefined();
	});

	it("says reset before a snapshot, and catches up once", async () => {
		const s = await start();
		for (const step of harness.THINKING_AND_TOOLS) s.emit(step);
		const stream = await connect(s, "gone:3:x:");
		const client = harness.v3Client();
		await read(stream, client, (e) => e.event === "caughtUp");
		stream.cancel();
		const names = client.seen.map((e) => e.event);
		expect(
			names.filter((name) => name === "reset" || name === "ready" || name === "caughtUp")
		).toEqual(["reset", "ready", "caughtUp"]);
		expect(client.seen[0].event).toBe("reset");
	});

	it("carries thinking as its own part, the sender's id, and the engine's counters", async () => {
		const s = await start();
		const { client } = await follow(s, harness.STEERING_AND_RETRIES);
		const a1 = client.messages.find((m) => m.id === "a1");
		expect(a1?.parts.map((p) => [p.type, p.text])).toEqual([
			["reasoning", "Planning it."],
			["text", "Starting. Still on the first step."],
		]);
		expect(JSON.stringify(client.messages)).not.toContain(harness.wrapThinking("").slice(0, 6));
		expect(client.messages.filter((m) => m.role === "user").map((m) => m.messageId)).toEqual([
			"client-u1",
			"client-u2",
			"client-u3",
		]);
		const u3 = client.messages.find((m) => m.id === "u3");
		expect(u3?.command).toEqual({ name: "review", arguments: "all" });
		expect(u3?.sentBy).toEqual({ agentId: "other", title: "Lead" });
		const states = client.seen.filter((e) => e.event === "state").map((e) => e.data);
		expect(states).toContainEqual(
			expect.objectContaining({ retry: { attempt: 1, message: "Overloaded" } })
		);
		expect(states).toContainEqual(expect.objectContaining({ state: "failed" }));
		expect(
			client.seen.filter((e) => e.event === "queued").map((e) => e.data.queued)
		).toContainEqual([{ messageId: "client-u2", text: "Also the tests" }]);
		expect(client.seen.find((e) => e.event === "usage" && e.data.used === 300)?.data).toEqual({
			used: 300,
			max: 1000,
			input: 1,
			output: 2,
			cacheRead: 3,
			reasoning: 4,
		});
		expect(a1?.updates).toEqual([]);
		expect(client.messages.find((m) => m.id === "a2")?.updates.map((u) => u.type)).toEqual([
			"compaction",
			"turnState",
		]);
	});

	it("names approvals by id and state, a sub-agent's under its own session", async () => {
		const s = await start();
		const { client } = await follow(s, harness.APPROVALS_AND_SUBAGENTS);
		const approvals = client.seen
			.filter((e) => e.event === "approval")
			.map((e) => e.data as { id: string; approval: Record<string, unknown> });
		expect(approvals.map((a) => [a.id, a.approval.state, a.approval.agentId])).toEqual([
			["perm-1", expect.stringMatching(/open|checking/), s.agentId],
			["perm-1", "closed", s.agentId],
			["question-1", "open", s.agentId],
			["question-1", "closed", s.agentId],
			["perm-2", expect.stringMatching(/open|checking/), "child-1"],
			["perm-2", "closed", "child-1"],
		]);
		expect(JSON.stringify(approvals)).not.toContain("run tests");
		expect(client.seen.some((e) => e.event === "subagent" && e.data.agentId === "child-1")).toBe(
			true
		);
	});

	it("puts up a sub-agent's waiting ask on connect, and starts over while it waits", async () => {
		const s = await start();
		const at = harness.APPROVALS_AND_SUBAGENTS.findIndex(
			(step) => "child" in step && step.event.kind === "permission.asked"
		);
		for (const step of harness.APPROVALS_AND_SUBAGENTS.slice(0, at + 1)) s.emit(step);
		const client = await load(s);
		expect(
			client.messages.flatMap((m) => m.updates).find((u) => u.id === "perm-2")?.approval
		).toMatchObject({ agentId: "child-1" });
		expect(client.lastEventId).toMatch(/:-1$/);
	});

	it("takes a slot, and gives it back", async () => {
		const s = await start();
		const streams: Stream[] = [];
		for (let i = 0; i < 8; i++) streams.push(await connect(s));
		const refused = await call(events.GET, token, { query: query(s) });
		expect([refused.status, refused.body.code]).toEqual([429, "rate_limited"]);
		for (const stream of streams) stream.cancel();
		const again = await connect(s);
		expect(again.res.status).toBe(200);
		again.cancel();
	});

	it("closes when the app's sign-in is removed", async () => {
		const { ringAppSignInEnded } = await import("#lib/server/appSignIn/ended.ts");
		const s = await start();
		const stream = await connect(s);
		const row = await database.collections.appSignIns.findOne({ userId: owner.user._id });
		await database.collections.appSignIns.deleteOne({ _id: row?._id });
		ringAppSignInEnded(String(row?._id));
		let event = await stream.next();
		while (event) event = await stream.next();
		expect(event).toBeNull();
	});

	it("says reauth_required when the sign-in turns 7 days old", async () => {
		const s = await start();
		const stale = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 7 * 24 * 3_600_000 + 1_500),
		});
		token = { token: stale.accessToken };
		const stream = await connect(s);
		let event = await stream.next();
		while (event && event.event !== "reauth_required") event = await stream.next();
		expect(event?.data).toEqual({ code: "reauth_required" });
		expect(await stream.next()).toBeNull();
	});

	it("answers computer_offline and asks nothing of a computer that is away", async () => {
		const s = await start();
		s.machine.close();
		await new Promise((r) => setTimeout(r, 100));
		const res = await call(events.GET, token, { query: query(s) });
		expect([res.status, res.body.code]).toEqual([409, "computer_offline"]);
	});
});

describe("pages", () => {
	it("pages older messages, newest page first", async () => {
		const s = await start({ backends: [paging(true)] });
		for (const step of harness.STEERING_AND_RETRIES) s.emit(step);
		const whole = (await pages(s)).items as { id: string }[];
		const newest = await pages(s, { limit: "3" });
		expect(newest.hasMore).toBe(true);
		const seen = [...(newest.items as { id: string }[])];
		let before = newest.before;
		while (before) {
			const page = await pages(s, { limit: "3", before });
			seen.unshift(...(page.items as { id: string }[]));
			before = page.before;
		}
		expect(seen.map((m) => m.id)).toEqual(whole.map((m) => m.id));
		expect(harness.comparable(seen as never)).toEqual(harness.comparable(whole as never));
	});

	it("says ready with hasMore and before when the snapshot was a page", async () => {
		const s = await start({ backends: [paging(true)] });
		for (let i = 0; i < 45; i++) {
			s.emit({
				kind: "message",
				message: { id: `m${i}`, role: "assistant", createdAt: harness.AT },
			});
		}
		const client = await load(s);
		expect(client.seen.find((e) => e.event === "ready")?.data).toEqual({
			hasMore: true,
			before: "m5",
		});
	});

	it("gives a computer too old to page its whole transcript, and older pages a code", async () => {
		const s = await start({ backends: [paging(false)] });
		for (let i = 0; i < 45; i++) {
			s.emit({
				kind: "message",
				message: { id: `m${i}`, role: "assistant", createdAt: harness.AT },
			});
		}
		const page = await pages(s);
		expect([page.items.length, page.hasMore]).toEqual([45, false]);
		const { OpError } = await import("#lib/types/machineProtocol.ts");
		s.machine.onOp("session.history", () => {
			throw new OpError("unsupported", "unknown op");
		});
		s.machine.onOp("session.children", () => {
			throw new OpError("unsupported", "unknown op");
		});
		for (const [handler, extra] of [
			[messages.GET, { before: "m1" }],
			[subagents.GET, {}],
		] as const) {
			const res = await call(handler, token, { query: query(s, extra) });
			expect(res.body.code).toBe("not_supported_by_computer");
		}
	});

	it("lists sub-agents with the call that started them, and reads theirs", async () => {
		const s = await start();
		for (const step of harness.APPROVALS_AND_SUBAGENTS) s.emit(step);
		const child = s.machine.model.sessions.find((x) => x.id === "child-1");
		if (child) child.parentToolCallId = "task1";
		const res = await call(subagents.GET, token, { query: query(s) });
		expect(res.body.items).toEqual([
			{
				id: "child-1",
				title: "Helper",
				status: "completed",
				createdAt: harness.AT,
				updatedAt: harness.AT,
				toolCallId: "task1",
				engineId: "opencode",
			},
		]);
		const theirs = await pages({ ...s, agentId: "child-1" });
		expect(theirs.items).toMatchObject([{ id: "h1", parts: [{ text: "Reading" }] }]);
	});
});

const paging = (historyPaging: boolean) => ({
	id: "opencode",
	version: "1",
	capabilities: {
		diff: true,
		children: true,
		usage: true,
		compact: true,
		images: true,
		files: true,
		worktrees: false,
		questions: true,
		historyPaging,
	},
});

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64"
);

describe("bytes", () => {
	it("serves a message's file, only under its own session and computer", async () => {
		const s = await start();
		const other = await start();
		const file = await storeAttachment(
			new File(["hello"], "note.txt", { type: "text/plain" }),
			codeAttachmentKey(s.deviceId, s.agentId),
			"client-u1",
			undefined
		);
		for (const step of harness.THINKING_AND_TOOLS.slice(0, 2)) s.emit(step);
		const page = await pages(s);
		const [listed] = (page.items[0] as { files: { fileId: string; name: string }[] }).files;
		expect(listed).toMatchObject({ fileId: file.value, name: "note.txt" });

		const res = {
			res: await testRequest(content.GET, {
				path: `/api/v3/agents/attachments/content?${query(s, { fileId: listed.fileId })}`,
				routeId: "/api/v3/agents/attachments/content" as never,
				headers: { authorization: `Bearer ${token.token}` },
			}),
		};
		expect(res.res.status).toBe(200);
		expect(await res.res.text()).toBe("hello");
		expect(res.res.headers.get("content-disposition")).toMatch(/^attachment/);
		expect(res.res.headers.get("x-content-type-options")).toBe("nosniff");
		for (const at of [other, { deviceId: s.deviceId, agentId: other.agentId }]) {
			const refused = await call(content.GET, token, {
				query: query(at, { fileId: listed.fileId }),
			});
			expect(refused.body.code).toBe("not_found");
		}
	});

	it("serves a tool's picture inline, only when its bytes are one", async () => {
		const { createHash } = await import("node:crypto");
		const s = await start();
		const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
		let bytes = png;
		s.machine.onOp("session.attachment", () => ({
			mime: "image/png",
			data: bytes.toString("base64"),
		}));
		const read = (sha256: string) =>
			testRequest(images.GET, {
				path: `/api/v3/agents/images?${query(s, { sha256 })}`,
				routeId: "/api/v3/agents/images" as never,
				headers: { authorization: `Bearer ${token.token}` },
			});
		const res = await read(sha(png));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("content-disposition")).toBe("inline");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await database.collections.codeAudit.countDocuments({ action: "attachment.raw" })).toBe(
			1
		);
		bytes = Buffer.from("<svg/>");
		const refused = await read(sha(bytes));
		expect((await refused.json()).code).toBe("unsupported_file_type");
	});

	it("names a tool's picture by the address it is read at", async () => {
		const s = await start();
		const sha256 = "a".repeat(64);
		for (const step of harness.THINKING_AND_TOOLS.slice(0, 4)) s.emit(step);
		s.emit({
			kind: "part",
			part: {
				id: "c9",
				messageId: "a1",
				role: "assistant",
				type: "tool",
				callId: "c9",
				tool: "screenshot",
				status: "completed",
				input: {},
				attachments: [{ sha256, mime: "image/png", size: 10 }],
			},
		});
		const page = await pages(s);
		expect(JSON.stringify(page.items)).toContain(
			`/api/v3/agents/images?computerId=${s.deviceId}&agentId=${s.agentId}&sha256=${sha256}`
		);
	});
});

describe("who gets through", () => {
	const fileId = "a".repeat(64);
	const ROUTES: [string, RequestHandler, Record<string, string>][] = [
		["events", events.GET, {}],
		["messages", messages.GET, {}],
		["subagents", subagents.GET, {}],
		["file", content.GET, { fileId }],
		["image", images.GET, { sha256: fileId }],
	];

	it.each(ROUTES)("%s", async (_name, handler, extra) => {
		const s = await start();
		expect(apiRouteEntry(handler)?.recentSignIn).toBe(true);
		const code = async (as: Parameters<typeof call>[1]) => {
			const res = await call(handler, as, { query: query(s, extra) });
			return [res.status, res.body?.code];
		};
		expect(await code("signedOut")).toEqual([401, "unauthenticated"]);
		const stale = await signIn(owner.user._id, {
			boundUntil: new Date(Date.now() + 3_600_000),
			authTime: new Date(Date.now() - 8 * 24 * 3_600_000),
		});
		expect(await code({ token: stale.accessToken })).toEqual([401, "reauth_required"]);
		await database.collections.users.updateOne(
			{ _id: stranger.user._id },
			{ $set: { isAdmin: true } }
		);
		expect(await code(await appToken(stranger))).toEqual([404, "not_found"]);
		flags.access = false;
		expect(await code(await appToken(owner))).toEqual([404, "not_found"]);
		flags.access = true;
		expect(s.machine.opLog.filter((e) => e.op.startsWith("session."))).toEqual([]);
	});

	it("knows no other computer's ids", async () => {
		const s = await start();
		const res = await call(messages.GET, token, {
			query: query({ deviceId: new ObjectId().toHexString(), agentId: s.agentId }),
		});
		expect(res.body.code).toBe("not_found");
	});
});
