/**
 * `/api/v3/agents/events` and the transcript's other routes, against a fake computer over a real
 * WebSocket and real Mongo. The stream and the pages must give what the code panel's stream gives.
 */
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import type { AgentMessage } from "#lib/api/v3/agentTimeline.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import type { Message } from "#lib/types/Message.ts";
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
const { AgentTimeline, pageFrames } = await import("#lib/code/agentTimeline.ts");
const { AgentTranscript } = await import("../serialize/agentTimeline.ts");
const { consumeAgentUpdates } = await import("#lib/utils/consumeAgentUpdates.ts");

const events = await import("../../../../../routes/api/v3/agents/events/+server.ts");
const messages = await import("../../../../../routes/api/v3/agents/messages/+server.ts");
const toolUpdates = await import("../../../../../routes/api/v3/agents/tool-updates/+server.ts");
const revert = await import("../../../../../routes/api/v3/agents/revert/+server.ts");
const oldRevert =
	await import("../../../../../routes/api/v2/code/v1/agents/[id=codeId]/revert/+server.ts");
const oldUnrevert =
	await import("../../../../../routes/api/v2/code/v1/agents/[id=codeId]/unrevert/+server.ts");
const { followTimings } = await import("../agentAccess.ts");
const { agentToolUpdates } = await import("../agentTimeline.ts");
const { MachineLink } = await import("#lib/server/code/machines.ts");
const { onReverted, ringReverted } = await import("#lib/server/code/reverted.ts");
const { setBusForTests } = await import("#lib/server/bus/index.ts");
const subagents = await import("../../../../../routes/api/v3/agents/subagents/+server.ts");
const content = await import("../../../../../routes/api/v3/agents/attachments/content/+server.ts");
const images = await import("../../../../../routes/api/v3/agents/images/+server.ts");
const approvals = await import("../../../../../routes/api/v3/agents/approvals/+server.ts");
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
		expect(harness.view({ messages: page.items })).toEqual(harness.view(loaded));
		// And what was followed live is that too.
		expect(harness.view(client)).toEqual(harness.view({ messages: page.items }));
	});

	it("comes back whole wherever its stream is cut", async () => {
		const first = await start();
		const { client: whole, after } = await follow(first, steps);
		const expected = harness.view(whole);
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
			expect(harness.view(client), `cut ${cut}`).toEqual(expected);
		}
		// Not only by starting over.
		expect(replayed).toBeGreaterThan(0);
	}, 120_000);

	it("goes on after a resume in the middle of the turn", async () => {
		const first = await start();
		const { client: whole } = await follow(first, steps);
		const expected = harness.view(whole);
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
			expect(harness.view(client), `after ${half}`).toEqual(expected);
		}
		expect(replayed).toBeGreaterThan(0);
	}, 120_000);
});

/** The panel's own reader of this stream (`code/agentTimeline.ts`), folded event by event. */
function panelReader() {
	const timeline = new AgentTimeline();
	const messages: Message[] = [];
	const fold = async (frames: AgentStreamUpdate[]) => {
		await consumeAgentUpdates(
			(async function* () {
				yield* frames;
			})(),
			messages,
			{ isAborted: () => false, onAbort: () => {}, onTurnEvent: () => {} }
		);
	};
	return {
		messages,
		async apply({ event, data }: { event: string; data: Record<string, unknown> }) {
			await fold(timeline.apply(event, structuredClone(data)));
			await fold(timeline.flush());
		},
	};
}

const connectWeb = (at: { deviceId: string; agentId: string }, lastEventId = "") =>
	harness.openStream(events.GET, {
		path: `/api/v3/agents/events?${query(at)}`,
		routeId: "/api/v3/agents/events" as never,
		headers: { cookie: owner.cookie, ...(lastEventId ? { "last-event-id": lastEventId } : {}) },
	});

const shownOf = (messages: Message[]) => ({
	turns: harness.turnsOfOld(messages),
	bubbles: messages.map((x) => [x.from, x.machineMessageId ?? null]),
});

describe("what the web is told besides", () => {
	const asked = harness.APPROVALS_AND_SUBAGENTS.findIndex(
		(step) => "kind" in step && step.kind === "permission.asked"
	);
	const digests = (messages: Message[]) =>
		messages
			.flatMap((message) => message.updates ?? [])
			.flatMap((u) =>
				u.type === "elicitation" && u.subtype === "request" ? [u.request.shown] : []
			);

	it("puts on each waiting card the digest the list's accept names", async () => {
		const s = await start();
		const { request } = harness.APPROVALS_AND_SUBAGENTS[asked] as unknown as { request: object };
		s.machine.onOp("permissions.pending", () => ({
			permissions: [{ sessionId: s.agentId, workspaceId: "ws", sessionTitle: "T", request }],
			questions: [],
		}));
		for (const step of harness.APPROVALS_AND_SUBAGENTS.slice(0, asked + 1)) s.emit(step);
		// An ask a reviewer is still looking at is not listed yet, and may gain its note.
		const shown = await vi.waitFor(
			async () => {
				const listed = await call(approvals.GET, owner, {
					query: new URLSearchParams({ computerId: s.deviceId }).toString(),
				});
				const digest = (
					listed.body as { items: { actions: { content?: { shown?: string } }[] }[] }
				).items.map((item) => item.actions.find((a) => a.content?.shown)?.content?.shown);
				expect(digest).toHaveLength(1);
				return digest;
			},
			{ timeout: 5000 }
		);
		const reader = panelReader();
		const stream = await connectWeb(s);
		for (;;) {
			const event = await stream.next();
			if (!event) throw new Error("the stream ended early");
			await reader.apply(event);
			if (ready(event)) break;
		}
		stream.cancel();
		expect(digests(reader.messages)).toEqual(shown);
	});

	it("says a whole history's start only for a computer that pages", async () => {
		for (const historyPaging of [true, false]) {
			const s = await start({ backends: [paging(historyPaging)] });
			const stream = await connectWeb(s);
			const seen: { event: string; data: Record<string, unknown> }[] = [];
			while (!seen.some(ready)) {
				const event = await stream.next();
				if (!event) throw new Error("the stream ended early");
				seen.push(event);
			}
			stream.cancel();
			expect(seen.find(ready)?.data.web).toEqual(historyPaging ? undefined : { unpaged: true });
		}
	});

	it("gives a page of the newest messages the turn's state, to the web only", async () => {
		const s = await start();
		s.emit({ kind: "status", status: "busy" });
		const forWeb = await call(messages.GET, owner, { query: query(s) });
		expect(forWeb.body.web).toMatchObject({ turn: { state: "running" } });
		expect((await call(messages.GET, token, { query: query(s) })).body.web).toBeUndefined();
	});
});

describe.each(RECORDINGS)("the panel's reader, on %s", (_name, steps) => {
	async function panelFold(updates: never[]) {
		return shownOf(await harness.oldFold(updates));
	}

	it("shows what the panel's stream shows, live, resumed, loaded and paged", async () => {
		const s = await start();
		const panel = await connectOld(s);
		const updates: never[] = [];
		const until = async (test: (update: { type: string }) => boolean) => {
			for (;;) {
				const event = await panel.next();
				if (!event) throw new Error("the panel's stream ended");
				updates.push(event.data as never);
				if (test(event.data as { type: string })) return;
			}
		};
		await until((u) => u.type === "historyDone");

		const reader = panelReader();
		const client = harness.v3Client();
		let stream = await connectWeb(s);
		const take = async (test: (e: { event: string }) => boolean) => {
			for (;;) {
				const event = await stream.next();
				if (!event) throw new Error("the stream ended early");
				client.apply(event);
				await reader.apply(event);
				if (test(event)) return;
			}
		};
		await take(ready);
		const half = Math.ceil(steps.length / 2);
		for (const step of steps.slice(0, half)) s.emit(step);
		mark(s);
		await take(marked as never);
		stream.cancel();
		stream = await connectWeb(s, client.lastEventId);
		await take(ready);
		for (const step of steps.slice(half)) s.emit(step);
		mark(s);
		await take(marked as never);
		stream.cancel();
		let marks = 0;
		await until(
			(u) =>
				u.type === "usage" &&
				(u as never as { usage: { used: number } }).usage.used === MARK &&
				++marks === 2
		);
		panel.cancel();
		const expected = await panelFold(updates);
		expect(shownOf(reader.messages).turns).toEqual(expected.turns);
		expect(new Set(reader.messages.map((x) => x.id)).size).toBe(reader.messages.length);

		const loaded = panelReader();
		const again = await connectWeb(s);
		for (;;) {
			const event = await again.next();
			if (!event) throw new Error("the stream ended early");
			await loaded.apply(event);
			if (ready(event)) break;
		}
		again.cancel();
		const snapshot: never[] = [];
		const reopened = await connectOld(s);
		for (;;) {
			const event = await reopened.next();
			if (!event) throw new Error("the panel's stream ended");
			snapshot.push(event.data as never);
			if ((event.data as { type: string }).type === "historyDone") break;
		}
		reopened.cancel();
		expect(shownOf(loaded.messages)).toEqual(await panelFold(snapshot));

		const page = await call(messages.GET, owner, { query: query(s) });
		const paged: Message[] = [];
		await consumeAgentUpdates(
			(async function* () {
				yield* pageFrames((page.body as { items: AgentMessage[] }).items);
			})(),
			paged,
			{ isAborted: () => false, onAbort: () => {}, onTurnEvent: () => {} }
		);
		expect(shownOf(paged).turns).toEqual((await panelFold(snapshot)).turns);
	});

	it("loses and doubles nothing wherever its stream is cut", async () => {
		const first = await start();
		const run = async (at: Session & typeof first, cut?: number) => {
			const reader = panelReader();
			const client = harness.v3Client();
			let stream = await connectWeb(at);
			let count = 0;
			const take = async (test: (e: { event: string }) => boolean) => {
				for (;;) {
					const event = await stream.next();
					if (!event) throw new Error("the stream ended early");
					client.apply(event);
					await reader.apply(event);
					count++;
					if (test(event)) return;
				}
			};
			await take(ready);
			const opened = count;
			for (const step of steps) at.emit(step);
			mark(at);
			if (cut === undefined) await take(marked as never);
			else {
				if (cut > 0) await take(() => count - opened === cut);
				stream.cancel();
				stream = await connectWeb(at, client.lastEventId);
				await take(ready);
			}
			stream.cancel();
			// Answered asks are not history: one answered while away is not shown again.
			const turns = shownOf(reader.messages).turns.map((turn) => ({ ...turn, approvals: {} }));
			return { turns, events: count - opened };
		};
		const whole = await run(first);
		for (let cut = 0; cut < whole.events; cut++) {
			const at = { ...first, ...first.another(`${first.agentId}-${cut}`) };
			expect((await run(at, cut)).turns, `cut ${cut}`).toEqual(whole.turns);
		}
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
		expect(harness.view({ messages: seen as never })).toEqual(
			harness.view({ messages: whole as never })
		);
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
		// An `<img>` of the panel sends its cookie and no origin.
		const drawn = await testRequest(images.GET, {
			path: `/api/v3/agents/images?${query(s, { sha256: sha(png) })}`,
			routeId: "/api/v3/agents/images" as never,
			headers: { cookie: owner.cookie },
		});
		expect(drawn.status).toBe(200);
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
		["tool updates", toolUpdates.GET, { messageId: "a1", id: "c1" }],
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

// -- faults the recordings do not reach ----------------------------------------------------------

type Step = import("./agentStreamHarness.ts").Step;

const msg = (id: string, role: "user" | "assistant" = "assistant"): Step => ({
	kind: "message",
	message: { id, role, createdAt: harness.AT },
});
const part = (messageId: string, id: string, type: "text" | "reasoning", text = ""): Step => ({
	kind: "part",
	part: { id, messageId, role: "assistant", type, text },
});
const delta = (messageId: string, partId: string, text: string): Step => ({
	kind: "delta",
	messageId,
	partId,
	role: "assistant",
	field: "text",
	delta: text,
});
const toolPart = (messageId: string, callId: string, over: object = {}): Step => ({
	kind: "part",
	part: {
		id: callId,
		messageId,
		role: "assistant",
		type: "tool",
		callId,
		tool: "bash",
		status: "completed",
		input: { command: "ls" },
		output: "ok",
		...over,
	},
});
const busy: Step = { kind: "status", status: "busy" };
const idle: Step = { kind: "status", status: "idle" };
const ask = (id: string) => ({
	id,
	sessionId: "s",
	tool: "bash",
	title: "t",
	patterns: [],
	metadata: {},
	always: [],
});
const asked = (id: string): Step => ({ kind: "permission.asked", request: ask(id) });
const replied = (id: string): Step => ({
	kind: "permission.replied",
	requestId: id,
	decision: "once",
	by: "user",
});
const childAsked: Step = {
	child: "child-9",
	event: { kind: "permission.asked", request: ask("child-ask") },
};
const prompted = (id: string, text: string): Step[] => [
	msg(id, "user"),
	{ kind: "part", part: { id: `${id}-t`, messageId: id, role: "user", type: "text", text } },
];

const partsOf = (client: Client, id: string) =>
	client.messages.find((m) => m.id === id)?.parts.map((p) => [p.id, p.type, p.text]);

/** Follows: `before` happens, the client connects, then `after`. */
async function joining(s: Session, before: Step[], after: Step[]) {
	for (const step of before) s.emit(step);
	const stream = await connect(s);
	const client = harness.v3Client();
	await read(stream, client, ready);
	for (const step of after) s.emit(step);
	mark(s);
	await read(stream, client, marked as never);
	stream.cancel();
	return client;
}

describe("what arrives apart from the text", () => {
	const opening: Step[] = [...prompted("u1", "Go"), busy, msg("a1")];
	const thought: Step[] = [part("a1", "r1", "reasoning"), delta("a1", "r1", "One ")];
	const rest: Step[] = [
		delta("a1", "r1", "two."),
		part("a1", "t1", "text"),
		delta("a1", "t1", "Answer."),
		idle,
	];
	const expected = [
		["p0", "reasoning", "One two."],
		["p1", "text", "Answer."],
	];

	async function same(s: Session, client: Client) {
		expect(partsOf(client, "a1")?.map(([, type, text]) => [type, text])).toEqual(
			expected.map(([, type, text]) => [type, text])
		);
		expect(JSON.stringify(client.messages)).not.toContain("think>");
		expect(harness.view(client)).toEqual(harness.view(await load(s)));
	}

	it("leaves thinking open when a sub-agent asks during it", async () => {
		const s = await start();
		await same(s, await joining(s, [], [...opening, ...thought, childAsked, ...rest]));
	});

	it("leaves thinking open on a connect while a sub-agent's ask waits", async () => {
		const s = await start();
		await same(s, await joining(s, [...opening, ...thought, childAsked], rest));
	});

	it("leaves thinking open on a connect to a message that wrote a task plan", async () => {
		const s = await start();
		const plan: Step[] = [
			toolPart("a1", "c1", { tool: "todowrite" }),
			{ kind: "todo", todos: [{ id: "1", content: "Read", status: "pending" }] },
		];
		const client = await joining(s, [...opening, ...plan, ...thought], rest);
		await same(s, client);
	});

	it("does not split thinking for what is not the text's own", async () => {
		const s = await start();
		const client = await joining(
			s,
			[],
			[
				...opening,
				toolPart("a1", "c1", { tool: "todowrite" }),
				asked("p1"),
				...thought,
				replied("p1"),
				busy,
				msg("a1"),
				...prompted("u2", "Steer"),
				{ kind: "todo", todos: [{ id: "1", content: "Read", status: "pending" }] },
				...rest,
			]
		);
		await same(s, client);
	});

	it("goes on thinking over a steer and a part that has no text yet", async () => {
		const s = await start();
		const before: Step[] = [
			...opening,
			...thought,
			...prompted("u2", "Steer"),
			part("a1", "r2", "reasoning"),
		];
		const client = await joining(s, before, [delta("a1", "r2", "Three."), idle]);
		expect(partsOf(client, "a1")).toEqual([["p0", "reasoning", "One \n\nThree."]]);
		expect(harness.view(client)).toEqual(harness.view(await load(s)));
	});

	it("does not split an answer, a code fence included", async () => {
		const s = await start();
		const client = await joining(
			s,
			[],
			[
				...opening,
				part("a1", "t1", "text"),
				delta("a1", "t1", "```js\nconst a = 1;\n"),
				childAsked,
				delta("a1", "t1", "const b = 2;\n```"),
				idle,
			]
		);
		expect(partsOf(client, "a1")).toEqual([
			["p0", "text", "```js\nconst a = 1;\nconst b = 2;\n```"],
		]);
		expect(harness.view(client)).toEqual(harness.view(await load(s)));
	});

	it("gives consecutive thinking the same parts live and loaded", async () => {
		const s = await start();
		const client = await joining(
			s,
			[],
			[
				...opening,
				...thought,
				part("a1", "r2", "reasoning"),
				delta("a1", "r2", "Three."),
				part("a1", "t1", "text"),
				delta("a1", "t1", "Answer."),
				idle,
			]
		);
		expect(partsOf(client, "a1")).toEqual([
			["p0", "reasoning", "One \n\nThree."],
			["p1", "text", "Answer."],
		]);
		expect(partsOf(await load(s), "a1")).toEqual(partsOf(client, "a1"));
		expect((await pages(s)).items[1]).toMatchObject({ parts: [{ id: "p0" }, { id: "p1" }] });
	});
});

describe("a resume while something is asked", () => {
	async function resume(s: Session, before: Step[], away: Step[]) {
		let stream = await connect(s);
		const client = harness.v3Client();
		await read(stream, client, ready);
		for (const step of before) s.emit(step);
		mark(s);
		await read(stream, client, marked as never);
		stream.cancel();
		for (const step of away) s.emit(step);
		const resets = client.state.resets;
		stream = await connect(s, client.lastEventId);
		await read(stream, client, ready);
		stream.cancel();
		expect(client.state.resets).toBe(resets + 1);
		expect(harness.view(client)).toEqual(harness.view(await load(s)));
		return client;
	}
	const answer = (id: string, text: string): Step[] => [
		msg(id),
		part(id, `${id}-t`, "text"),
		delta(id, `${id}-t`, text),
	];

	it("holds one copy of an ask made on an earlier message", async () => {
		const s = await start();
		const client = await resume(
			s,
			[...prompted("u1", "Go"), busy, ...answer("a1", "One"), asked("p1")],
			answer("a2", "Two")
		);
		expect(harness.openAsks(client.messages, client.loose)).toHaveLength(1);
	});

	it("holds one copy of an ask kept beside the messages", async () => {
		const s = await start();
		const client = await resume(
			s,
			[...prompted("u1", "Go"), busy, asked("p1")],
			answer("a1", "One")
		);
		expect(harness.openAsks(client.messages, client.loose)).toHaveLength(1);
	});

	it("closes what was answered while it was away", async () => {
		const s = await start();
		const client = await resume(
			s,
			[...prompted("u1", "Go"), busy, ...answer("a1", "One"), asked("p1")],
			[replied("p1"), delta("a1", "a1-t", " more")]
		);
		expect(harness.openAsks(client.messages, client.loose)).toEqual([]);
	});

	it("starts over while a question waits", async () => {
		const s = await start();
		const question: Step = {
			kind: "question.asked",
			request: {
				id: "q1",
				questions: [{ header: "h", question: "w?", options: [{ label: "A", description: "a" }] }],
			},
		};
		const client = await resume(
			s,
			[...prompted("u1", "Go"), busy, ...answer("a1", "One"), question],
			answer("a2", "Two")
		);
		expect(harness.openAsks(client.messages, client.loose)).toHaveLength(1);
	});
});

describe("thinking a turn ended on", () => {
	const thought: Step[] = [
		...prompted("u1", "Go"),
		busy,
		msg("a1"),
		part("a1", "r1", "reasoning", "Hm."),
	];
	const done = async (steps: Step[]) => {
		const s = await start();
		for (const step of steps) s.emit(step);
		return (await load(s)).messages.find((m) => m.id === "a1")?.parts[0].complete;
	};

	it("is finished while the next prompt waits for its answer", async () => {
		expect(await done([...thought, idle, ...prompted("u2", "Again"), busy])).toBe(true);
	});

	it("goes on under a message that steers the turn", async () => {
		expect(await done([...thought, ...prompted("u2", "Also")])).toBe(false);
	});
});

describe("a revert", () => {
	const turn = (n: number): Step[] => [
		...prompted(`u${n}`, `Prompt ${n}`),
		busy,
		msg(`a${n}`),
		part(`a${n}`, `t${n}`, "text"),
		delta(`a${n}`, `t${n}`, `Answer ${n}.`),
		idle,
	];
	const revertV3 = (s: Session, messageId: string | null) =>
		call(revert.POST, token, { body: { computerId: s.deviceId, agentId: s.agentId, messageId } });
	const revertOld = async (s: Session, handler: RequestHandler, body: object) =>
		(
			await testRequest(handler, {
				path: `/api/v2/code/v1/agents/${s.agentId}/revert?device=${s.deviceId}`,
				method: "POST",
				params: { id: s.agentId },
				headers: {
					cookie: owner.cookie,
					origin: "http://localhost:5173",
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			})
		).status;

	it.each(["v3", "panel"])("by the %s route reaches every open stream", async (api) => {
		const s = await start();
		for (const step of [...turn(1), ...turn(2)]) s.emit(step);
		const streams = [await connect(s), await connect(s)];
		const clients = [harness.v3Client(), harness.v3Client()];
		for (const i of [0, 1]) await read(streams[i], clients[i], ready);
		const cursor = clients[0].lastEventId;

		if (api === "v3") expect((await revertV3(s, "u2")).status).toBeLessThan(300);
		else expect(await revertOld(s, oldRevert.POST, { messageId: "u2" })).toBe(200);
		for (const i of [0, 1]) {
			await read(streams[i], clients[i], (e) => e.event === "reset");
			await read(streams[i], clients[i], ready);
			expect(clients[i].messages.map((m) => m.id)).toEqual(["u1", "a1"]);
		}
		for (const step of turn(3)) s.emit(step);
		mark(s);
		const fresh = await load(s);
		for (const i of [0, 1]) {
			await read(streams[i], clients[i], marked as never);
			streams[i].cancel();
			expect(harness.view(clients[i])).toEqual(harness.view(fresh));
		}

		// From a cursor of before the revert.
		const stream = await connect(s, cursor);
		const late = harness.v3Client();
		late.apply({ event: "reset", data: {} });
		await read(stream, late, ready);
		stream.cancel();
		expect(late.seen[0].event).toBe("reset");
		expect(harness.view(late)).toEqual(harness.view(fresh));
	});

	it("and its undo are not resumed past, though the sequence has not moved", async () => {
		const s = await start();
		for (const step of [...turn(1), ...turn(2)]) s.emit(step);
		const client = await load(s);
		for (const undo of [false, true]) {
			const cursor = client.lastEventId;
			if (undo) expect(await revertOld(s, oldUnrevert.POST, {})).toBe(200);
			else await revertV3(s, "u2");
			const stream = await connect(s, cursor);
			await read(stream, client, ready);
			stream.cancel();
			expect(client.messages.map((m) => m.id)).toEqual(
				undo ? ["u1", "a1", "u2", "a2"] : ["u1", "a1"]
			);
		}
	});

	it("shares one reset with the reverts that follow it within the window", async () => {
		const s = await start();
		for (const step of turn(1)) s.emit(step);
		const stream = await connect(s);
		const client = harness.v3Client();
		await read(stream, client, ready);
		const syncs = () => s.machine.opLog.filter((e) => e.op === "session.sync").length;
		const opened = syncs();
		const rung = async () => {
			ringReverted(s.deviceId, s.agentId);
			await new Promise((r) => setTimeout(r, 100));
		};
		await rung();
		expect(syncs()).toBe(opened + 1);
		await rung();
		await rung();
		expect(syncs()).toBe(opened + 1);
		for (let i = 0; i < 2; i++) {
			await read(stream, client, (e) => e.event === "reset");
			await read(stream, client, ready);
		}
		expect(syncs()).toBe(opened + 2);
		stream.cancel();
	}, 30_000);

	it("rings unless the computer refused it outright, and once more when it answers late", async () => {
		const { OpError, opDeadlineMs } = await import("#lib/types/machineProtocol.ts");
		const s = await start();
		const link = new MachineLink(s.deviceId);
		const rung = vi.fn();
		const off = onReverted(s.deviceId, s.agentId, rung);
		const revertIt = () =>
			link.sessionRevert({ sessionId: s.agentId, messageId: "u1" }).catch(() => undefined);
		const answers = (code?: "invalid" | "unsupported" | "not_found" | "forbidden" | "backend") =>
			s.machine.onOp("session.revert", () => {
				if (code) throw new OpError(code, "no");
				return {};
			});
		for (const code of ["invalid", "unsupported", "not_found", "forbidden"] as const) {
			answers(code);
			await revertIt();
		}
		// Never sent: there is no such connection.
		const elsewhere = onReverted("0".repeat(24), s.agentId, rung);
		await new MachineLink("0".repeat(24))
			.sessionRevert({ sessionId: s.agentId, messageId: "u1" })
			.catch(() => undefined);
		elsewhere();
		expect(rung).toHaveBeenCalledTimes(0);
		answers("backend");
		await revertIt();
		answers();
		await revertIt();
		expect(rung).toHaveBeenCalledTimes(2);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		try {
			for (const late of [true, false]) {
				rung.mockClear();
				let answer: (value: object) => void = () => undefined;
				s.machine.onOp("session.revert", () => new Promise((resolve) => (answer = resolve)));
				const sent = revertIt();
				await vi.advanceTimersByTimeAsync(opDeadlineMs("session.revert") + 1_000);
				await sent;
				expect(rung).toHaveBeenCalledTimes(1);
				if (late) {
					answer({});
					await vi.waitFor(() => expect(rung).toHaveBeenCalledTimes(2));
				} else await vi.advanceTimersByTimeAsync(31_000);
				expect(rung).toHaveBeenCalledTimes(2);
				await vi.advanceTimersByTimeAsync(31_000);
				expect(rung).toHaveBeenCalledTimes(2);
			}
		} finally {
			vi.useRealTimers();
			off();
		}
	});

	it("is not heard in the bus going and coming, unless another process rang meanwhile", async () => {
		const { Bus } = await import("#lib/server/bus/index.ts");
		const { FakeHub, FakeTransport } = await import("#lib/server/bus/fakeTransport.ts");
		const hub = new FakeHub();
		const mine = new FakeTransport(hub);
		const theirs = new FakeTransport(hub);
		setBusForTests(new Bus(mine));
		const other = new Bus(theirs);
		mine.setUp(true);
		theirs.setUp(true);
		try {
			const s = await start();
			for (const step of turn(1)) s.emit(step);
			const streams = [await connect(s), await connect(s), await connect(s)];
			const clients = streams.map(() => harness.v3Client());
			for (const i of [0, 1, 2]) await read(streams[i], clients[i], ready);
			const syncs = () => s.machine.opLog.filter((e) => e.op === "session.sync").length;
			const opened = syncs();

			mine.setUp(false);
			mine.setUp(true);
			mine.setUp(true);
			await new Promise((r) => setTimeout(r, 200));
			expect(syncs()).toBe(opened);

			const channel = `agent-reverted:${s.deviceId}:${s.agentId}`;
			const all = async () => {
				for (const i of [0, 1, 2]) {
					await read(streams[i], clients[i], (e) => e.event === "reset");
					await read(streams[i], clients[i], ready);
				}
			};
			other.publish(channel);
			await all();
			expect(syncs()).toBe(opened + 3);

			// Rung while this process could not hear.
			mine.setUp(false);
			await theirs.hashSet(`cerea:reverted:${channel}`, "mark", "theirs", 60_000);
			other.publish(channel);
			mine.setUp(true);
			await all();
			expect(syncs()).toBe(opened + 6);
			for (const stream of streams) stream.cancel();
		} finally {
			setBusForTests(undefined);
		}
	}, 30_000);

	it("is heard over the bus from another process", async () => {
		const { Bus } = await import("#lib/server/bus/index.ts");
		let deliver: (channel: string, from: string) => void = () => undefined;
		let channels = new Set<string>();
		setBusForTests(
			new Bus({
				isUp: () => true,
				publish: async () => undefined,
				subscribe: async (channel) => void channels.add(channel),
				unsubscribe: async () => undefined,
				onMessage: (handler) => (deliver = handler),
				onState: () => undefined,
				close: () => undefined,
				hashSet: async () => undefined,
				hashGetAll: async () => ({}),
				hashDelete: async () => undefined,
			})
		);
		try {
			const s = await start();
			for (const step of turn(1)) s.emit(step);
			const stream = await connect(s);
			const client = harness.v3Client();
			await read(stream, client, ready);
			const channel = [...channels].find((c) => c.includes("agent-reverted"));
			expect(channel).toBeDefined();
			s.transcript.messages.length = 0;
			deliver(channel as string, "another process");
			await read(stream, client, (e) => e.event === "reset");
			await read(stream, client, ready);
			stream.cancel();
			expect(client.messages).toEqual([]);
			channels = new Set();
		} finally {
			setBusForTests(undefined);
		}
	});
});

describe("a stream ends", () => {
	const drain = async (stream: Stream) => {
		while (await stream.next());
	};
	const follow = async (s: Session, as?: Record<string, string>) => {
		const stream = as
			? await harness.openStream(events.GET, {
					path: `/api/v3/agents/events?${query(s)}`,
					routeId: "/api/v3/agents/events" as never,
					headers: as,
				})
			: await connect(s);
		await read(stream, harness.v3Client(), ready);
		return stream;
	};
	beforeEach(() => void (followTimings.accessMs = 50));
	afterEach(() => void (followTimings.accessMs = 30_000));

	it.each([
		["the right to coding agents goes", async () => void (flags.access = false)],
		[
			"the computer is removed",
			async (s: Session) =>
				void (await database.collections.codeDevices.deleteOne({
					_id: new ObjectId(s.deviceId),
				})),
		],
		["the computer's link goes", async (s: Session) => s.machine.close()],
	])("when %s, and gives its place back", async (_name, lose) => {
		const s = await start();
		const streams = [];
		for (let i = 0; i < 8; i++) streams.push(await follow(s));
		await lose(s);
		for (const stream of streams) await drain(stream);
		flags.access = true;
		const other = await start();
		(await follow(other)).cancel();
	});

	it("when the web session is signed out, and not before", async () => {
		const s = await start();
		const stream = await follow(s, { cookie: owner.cookie });
		await new Promise((r) => setTimeout(r, 200));
		mark(s);
		const client = harness.v3Client();
		await read(stream, client, marked as never);
		await database.collections.sessions.deleteMany({ userId: owner.user._id });
		await drain(stream);
	});

	it("holds nothing for a HEAD", async () => {
		const s = await start();
		for (let i = 0; i < 9; i++) {
			const res = await testRequest(events.GET, {
				path: `/api/v3/agents/events?${query(s)}`,
				routeId: "/api/v3/agents/events" as never,
				method: "HEAD",
				headers: { authorization: `Bearer ${token.token}` },
			});
			expect(res.status).toBe(200);
		}
		(await follow(s)).cancel();
		expect(s.machine.opLog.filter((e) => e.op === "session.sync")).toHaveLength(1);
	});
});

describe("what the computer gets wrong", () => {
	it("costs that value, not the stream, and is logged once", async () => {
		const { logger } = await import("#lib/server/logger.ts");
		const warn = vi.spyOn(logger, "warn");
		const s = await start();
		const wrong: Step = {
			kind: "status",
			status: "retry",
			retry: { attempt: 1, message: "Busy", next: null as never },
		};
		const client = await joining(s, [], [busy, msg("a1"), wrong, wrong]);
		const states = client.seen.filter((e) => e.event === "state").map((e) => e.data);
		expect(states.filter((d) => d.retry)).toEqual([
			expect.objectContaining({ retry: { attempt: 1, message: "Busy" } }),
			expect.objectContaining({ retry: { attempt: 1, message: "Busy" } }),
		]);
		const logged = warn.mock.calls.filter(([fields]) =>
			JSON.stringify(fields).includes("event.state")
		);
		expect(logged).toHaveLength(1);
		expect(JSON.stringify(logged)).not.toContain("Busy");
		warn.mockRestore();
	});

	it("is a fault of the panel's stream, not an unreachable computer", async () => {
		const s = await start();
		s.machine.onOp("session.sync", () => ({ epoch: "e", seq: 0, snapshot: { messages: 5 } }));
		const outcome = await connectOld(s).then(
			(stream) => stream.res.status,
			() => 500
		);
		expect(outcome).toBe(500);
	});
});

describe("a tool call with nothing cut", () => {
	const long = "x".repeat(40_000);
	const toolQuery = (s: Session) => ({
		deviceId: s.deviceId,
		agentId: s.agentId,
		messageId: "a0",
		id: "c1",
	});
	const whole = (s: Session, messageId: string, id: string) =>
		call(toolUpdates.GET, token, { query: query(s, { messageId, id }) });

	it("is read from the computer, from an older page too", async () => {
		const s = await start({ backends: [paging(true)] });
		for (const step of [msg("a0"), toolPart("a0", "c1", { output: long })]) s.emit(step);
		for (let i = 0; i < 130; i++) s.emit(msg(`m${i}`));
		const page = await pages(s, { limit: "100" });
		const older = await pages(s, { limit: "100", before: page.before as string });
		expect(JSON.stringify(older.items)).toContain('"truncated":true');
		expect(JSON.stringify(older.items)).not.toContain(long);

		const res = await whole(s, "a0", "c1");
		expect(res.status).toBe(200);
		const updates = res.body.updates as { subtype: string; truncated?: boolean }[];
		expect(updates.map((u) => u.subtype)).toEqual(["call", "result"]);
		expect(updates.some((u) => u.truncated)).toBe(false);
		expect(JSON.stringify(updates)).toContain(long);
		expect((await whole(s, "a0", "c2")).body.code).toBe("not_found");
		expect((await whole(s, "nope", "c1")).body.code).toBe("not_found");
	});

	it("looks a bounded way back, and reaches an older message with its page's `before`", async () => {
		const s = await start({ backends: [paging(true)] });
		for (const step of [msg("a0"), toolPart("a0", "c1", { output: long })]) s.emit(step);
		for (let i = 0; i < 700; i++) s.emit(msg(`m${i}`));
		const asked = () => s.machine.opLog.filter((e) => e.op === "session.history").length;
		const far = await whole(s, "a0", "c1");
		expect([far.status, far.body.code]).toEqual([404, "not_found"]);
		expect(far.body.detail).toContain("before");
		expect(asked()).toBe(5);

		let before = (await pages(s, { limit: "100" })).before;
		let holding = before;
		while (before) {
			holding = before;
			const page = await pages(s, { limit: "100", before });
			before = page.before;
		}
		const sent = asked();
		const res = await call(toolUpdates.GET, token, {
			query: query(s, { messageId: "a0", id: "c1", before: holding as string }),
		});
		expect(res.status).toBe(200);
		expect(JSON.stringify(res.body.updates)).toContain(long);
		expect(asked()).toBe(sent + 1);
	}, 60_000);

	it("stops reading older pages that lead nowhere, too much, or to nobody", async () => {
		const s = await start({ backends: [paging(true)] });
		for (let i = 0; i < 300; i++) s.emit(msg(`m${i}`));
		let history = 0;
		const page = (text: string, next: string) => {
			history++;
			return {
				messages: [
					{
						message: { id: `h${history}`, role: "assistant", createdAt: harness.AT },
						parts: [{ id: "p", messageId: "h", role: "assistant", type: "text", text }],
					},
				],
				hasMore: true,
				before: next,
			};
		};
		s.machine.onOp("session.history", ({ before }: { before: string }) => page("", before));
		await whole(s, "a0", "c1");
		expect(history).toBe(1);

		history = 0;
		const huge = "y".repeat(12 * 1024 * 1024);
		s.machine.onOp("session.history", () => page(huge, `h${history}`));
		expect((await whole(s, "a0", "c1")).body.detail).toContain("before");
		expect(history).toBe(3);

		history = 0;
		s.machine.onOp("session.history", () => page("", `h${history}`));
		const gone = new AbortController();
		gone.abort();
		await agentToolUpdates({
			...toolQuery(s),
			device: (await database.collections.codeDevices.findOne({
				_id: new ObjectId(s.deviceId),
			})) as never,
			link: new MachineLink(s.deviceId),
			web: false,
			signal: gone.signal,
		}).catch(() => undefined);
		expect(history).toBe(0);
	}, 60_000);

	it("is the page's own update, apart from the values that were cut", async () => {
		const s = await start();
		for (const step of [
			msg("a1"),
			part("a1", "r1", "reasoning", "One."),
			part("a1", "r2", "reasoning", "Two."),
			part("a1", "t1", "text", "Then."),
			toolPart("a1", "c1", { output: long }),
		]) {
			s.emit(step);
		}
		type Shown = Record<string, unknown> & { tool?: { result?: { outputs?: unknown } } };
		const bare = (update: Shown) => {
			const copy = structuredClone(update);
			delete copy.truncated;
			delete (copy.tool as { truncated?: boolean } | undefined)?.truncated;
			if (copy.tool?.result) delete copy.tool.result.outputs;
			return copy;
		};
		const [message] = (await pages(s)).items as unknown as { updates: Shown[] }[];
		const updates = (await whole(s, "a1", "c1")).body.updates as Shown[];
		expect(updates.map(bare)).toEqual(message.updates.map(bare));
	});

	it("gives a background task's whole result", async () => {
		const s = await start();
		const done: Step = {
			kind: "part",
			part: {
				id: "syn",
				messageId: "u2",
				role: "user",
				type: "text",
				synthetic: true,
				text: `<task id="child-1" state="completed"><task_result>${long}</task_result></task>`,
			},
		};
		for (const step of [msg("a1"), part("a1", "t", "text", "Hi"), msg("u2", "user"), done]) {
			s.emit(step);
		}
		expect(JSON.stringify((await pages(s)).items)).not.toContain(long);
		const res = await whole(s, "a1", "child-1");
		expect(JSON.stringify(res.body.updates)).toContain(long);
	});
});

describe("an ask that belongs to no message", () => {
	it("is sent answered with the request it was, so that its card can still be drawn", async () => {
		const transcript = new AgentTranscript({ sessionId: "s1", web: true });
		const sent = async (update: Record<string, unknown>) =>
			(await transcript.apply([{ update: update as never }])).flatMap((e) =>
				e.event === "approval" ? [e.data.web] : []
			);
		const request = { elicitationId: "perm-9", childSessionId: "child", message: "Run it?" };
		await sent({ type: "elicitation", subtype: "request", request });
		const [web] = await sent({
			type: "elicitation",
			subtype: "resolved",
			elicitationId: "perm-9",
			action: "accept",
		});
		expect(web).toMatchObject({ subtype: "resolved", asked: request });
	});
});

describe("a turn that failed", () => {
	const reason = "Internal error";
	const failure: Step = { kind: "error", message: reason, code: "-32603" };
	const first: Step[] = [
		...prompted("u1", "Go"),
		busy,
		msg("a1"),
		part("a1", "t1", "text", "One."),
		idle,
		...prompted("u2", "Again"),
		busy,
	];
	const failures = (messages: { id: string; updates: { turnState?: { reason?: string } }[] }[]) =>
		messages.flatMap((m) =>
			m.updates.flatMap((u) => (u.turnState?.reason ? [[m.id, u.turnState.reason]] : []))
		);

	it("with nothing written leaves the earlier answer alone", async () => {
		const s = await start();
		const client = await joining(s, first, [failure, idle]);
		expect(failures(client.messages as never)).toEqual([]);
	});

	it("says its reason once, live and after a reload, when the message records it", async () => {
		const s = await start();
		const failedMessage: Step = {
			kind: "message",
			message: { id: "a2", role: "assistant", createdAt: harness.AT, error: reason },
		};
		const client = await joining(s, first, [failedMessage, failure, idle]);
		const framed = [["a2", `The model's provider refused the request: ${reason}`]];
		expect(failures(client.messages as never)).toEqual(framed);
		expect(failures((await load(s)).messages as never)).toEqual(framed);
	});
});

describe("attachments-only user messages in AgentTranscript", () => {
	it("publishes a user message with files and no text, and hides one with neither", async () => {
		const transcript = new AgentTranscript({ sessionId: "s1", web: true });
		await transcript.apply([
			{ update: { type: "messageBoundary", role: "user", messageId: "u-empty" } },
			{ update: { type: "user", text: "", messageId: "c-empty" } },
			{ update: { type: "messageBoundary", role: "user", messageId: "u-paste" } },
			{
				update: {
					type: "user",
					text: "",
					messageId: "c-paste",
					files: [
						{
							type: "hash",
							value: "h1",
							name: "Pasted Content",
							mime: "application/vnd.chatui.clipboard",
						},
					],
				},
			},
			{ update: { type: "historyDone" } },
		]);
		expect(transcript.messages()).toEqual([
			expect.objectContaining({
				id: "u-paste",
				role: "user",
				messageId: "c-paste",
				parts: [],
				files: [
					expect.objectContaining({
						fileId: "h1",
						name: "Pasted Content",
						mime: "application/vnd.chatui.clipboard",
					}),
				],
			}),
		]);
	});
});
