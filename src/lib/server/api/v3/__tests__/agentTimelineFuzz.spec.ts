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
const { appToken, call, twoUsers } = await import("./apiHarness.ts");
const harness = await import("./agentStreamHarness.ts");

const events = await import("../../../../../routes/api/v3/agents/events/+server.ts");
const revert = await import("../../../../../routes/api/v3/agents/revert/+server.ts");

type Users = Awaited<ReturnType<typeof twoUsers>>;
type User = Users["owner"];
type Session = Awaited<ReturnType<typeof start>>;

let owner: User;
let token: { token: string };

beforeAll(async () => {
	await database.ready;
	await harness.startServer();
}, 30_000);
afterAll(() => harness.stopServer());

beforeEach(async () => {
	flags.access = true;
	({ owner } = await twoUsers());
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
let marks = 1000;
const mark = (s: Session) =>
	s.emit({
		kind: "usage",
		usage: {
			contextUsed: ++marks,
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
	e.event === "usage" && e.data.used === marks;

/** What a client that loads the session now holds. */
async function load(s: { deviceId: string; agentId: string }) {
	const stream = await connect(s);
	const client = harness.v3Client();
	await read(stream, client, ready);
	stream.cancel();
	return client;
}

/**
 * The session keeps one task plan, so a load has only the newest; a follower keeps each on the
 * message it was made in.
 */
function view(client: ReturnType<typeof harness.v3Client>) {
	const holder = client.messages.findLast((m) => m.updates.some((u) => u.type === "plan"));
	return harness.view({
		loose: client.loose,
		messages: client.messages.map((m) =>
			m === holder ? m : { ...m, updates: m.updates.filter((u) => u.type !== "plan") }
		),
	});
}

/**
 * Random turns, followed with the stream cut at random places: what the follower holds must be
 * what a client that loads the session then holds. Fixed seeds, so a failure repeats.
 */
type Step = import("./agentStreamHarness.ts").Step;
type NormalizedEvent = import("#lib/types/machineProtocol.ts").NormalizedEvent;

function random(seed: number) {
	let a = seed;
	const next = () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const below = (n: number) => Math.floor(next() * n);
	const pick = <T>(list: T[]) => list[below(list.length)];
	return { next, below, pick };
}
type Random = ReturnType<typeof random>;

const WORDS = [
	"one ",
	"two",
	" <",
	"> ",
	"\n```js\n",
	"\n```\n",
	"<artifact ",
	"</",
	"x",
	"\u{1f600}",
	". ",
];

/** One turn as an engine sends it, with what may happen beside it. */
function turn(r: Random, n: number): Step[] {
	const at = { kind: "message" as const };
	let ids = 0;
	const id = (kind: string) => `${kind}${n}-${++ids}`;
	const steps: Step[] = [];
	const ask = (request: string) => ({
		id: request,
		sessionId: "s",
		tool: "bash",
		title: "t",
		patterns: [],
		metadata: {},
		always: [],
	});
	const msg = (messageId: string, role: "user" | "assistant"): NormalizedEvent => ({
		...at,
		message: { id: messageId, role, createdAt: harness.AT },
	});
	const user = id("u");
	steps.push(msg(user, "user"), {
		kind: "part",
		part: { id: id("ut"), messageId: user, role: "user", type: "text", text: `Prompt ${n}` },
	});
	steps.push({ kind: "status", status: "busy" });
	const pending: Step[] = [];
	const after: Step[] = [];
	const settle = () => {
		if (pending.length && r.next() < 0.3) steps.push(pending.shift() as Step);
	};
	let answer = id("a");
	steps.push(msg(answer, "assistant"));
	for (let block = 2 + r.below(5); block > 0; block--) {
		settle();
		const what = r.below(9);
		if (what <= 2) {
			const type = what === 0 ? ("reasoning" as const) : ("text" as const);
			const partId = id("p");
			steps.push({
				kind: "part",
				part: { id: partId, messageId: answer, role: "assistant", type, text: "" },
			});
			for (let i = 1 + r.below(4); i > 0; i--) {
				const text = r.pick(WORDS) + r.pick(WORDS);
				steps.push({
					kind: "delta",
					messageId: answer,
					partId,
					role: "assistant",
					field: "text",
					delta: text,
				});
				// What happens beside the text, in the middle of it.
				if (r.next() < 0.2) {
					const request = id("c");
					steps.push({
						child: "child-1",
						event: { kind: "permission.asked", request: ask(request) },
					});
					pending.push({
						child: "child-1",
						event: { kind: "permission.replied", requestId: request, decision: "once", by: "user" },
					});
				}
				// A status or the message told again, or a prompt that steers the turn.
				if (r.next() < 0.05) steps.push({ kind: "status", status: "busy" });
				if (r.next() < 0.05) steps.push(msg(answer, "assistant"));
				if (r.next() < 0.03) {
					const steer = id("s");
					steps.push(msg(steer, "user"), {
						kind: "part",
						part: {
							id: id("st"),
							messageId: steer,
							role: "user",
							type: "text",
							text: "Also",
						},
					});
				}
				settle();
			}
		} else if (what <= 4) {
			const callId = id("call");
			const todo = what === 4;
			const tool = (status: "pending" | "running" | "completed", over: object = {}): Step => ({
				kind: "part",
				part: {
					id: callId,
					messageId: answer,
					role: "assistant",
					type: "tool",
					callId,
					tool: todo ? "todowrite" : "bash",
					status,
					input: status === "pending" ? {} : { command: "ls" },
					...over,
				},
			});
			steps.push(tool("pending"), tool("running"));
			if (r.next() < 0.3) {
				const request = id("q");
				steps.push({ kind: "permission.asked", request: ask(request) });
				const reply: Step = {
					kind: "permission.replied",
					requestId: request,
					decision: "once",
					by: "user",
				};
				if (r.next() < 0.5) steps.push(reply);
				else pending.push(reply);
			}
			if (r.next() < 0.15) {
				const request = id("ask");
				const options = [{ label: "A", description: "a" }];
				steps.push({
					kind: "question.asked",
					request: { id: request, questions: [{ header: "h", question: "w?", options }] },
				});
				const reply: Step = { kind: "question.resolved", requestId: request, answers: [["A"]] };
				if (r.next() < 0.5) steps.push(reply);
				else pending.push(reply);
			}
			steps.push(tool("completed", { output: "ok" }));
			if (todo) {
				steps.push({ kind: "todo", todos: [{ id: "1", content: id("todo"), status: "pending" }] });
			}
		} else if (what === 5) {
			answer = id("a");
			steps.push(msg(answer, "assistant"));
		} else if (what === 6) {
			steps.push({ child: "child-1", event: msg(id("h"), "assistant") });
		} else if (what === 7) {
			steps.push({
				kind: "usage",
				usage: {
					contextUsed: n,
					contextMax: 1000,
					input: 1,
					output: 2,
					cacheRead: 3,
					cacheWrite: 0,
					reasoning: 4,
					cost: 0,
				},
			});
		} else {
			const task = id("task");
			const xml = (state: string) =>
				`<task id="${task}" state="${state}"><task_result>r</task_result></task>`;
			steps.push({
				kind: "part",
				part: {
					id: task,
					messageId: answer,
					role: "assistant",
					type: "tool",
					callId: task,
					tool: "task",
					status: "completed",
					input: { background: true },
					output: xml("running"),
				},
			});
			// The engine tells the result in a message of its own, after the turn.
			const told = id("u");
			after.push(msg(told, "user"), {
				kind: "part",
				part: {
					id: id("syn"),
					messageId: told,
					role: "user",
					type: "text",
					synthetic: true,
					text: xml("completed"),
				},
			});
		}
	}
	// Some asks are left waiting past the turn.
	steps.push(...pending.filter(() => r.next() < 0.7), { kind: "status", status: "idle" }, ...after);
	return steps;
}

/** Raise to search further. */
const SEEDS = 12;
const FIRST = 1;

describe("random turns, cut at random places", () => {
	it("leaves a follower with what a load gives", async () => {
		const first = await start();
		let resumes = 0;
		let replayed = 0;
		let reverts = 0;
		for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
			const r = random(seed);
			const s = { ...first, ...first.another(`fuzz-${seed}`) };
			const client = harness.v3Client();
			let stream = await connect(s);
			await read(stream, client, ready);
			const check = async () => {
				mark(s);
				await read(stream, client, marked as never);
			};
			for (let n = 1; n <= 3; n++) {
				const steps = turn(r, n);
				let at = 0;
				while (at < steps.length) {
					const some = 1 + r.below(8);
					for (const step of steps.slice(at, (at += some))) s.emit(step);
					if (r.next() < 0.6) continue;
					// Cut somewhere in what is on its way, more happens, and back again.
					mark(s);
					let left = r.below(6);
					if (left) await read(stream, client, (e) => --left === 0 || marked(e as never));
					stream.cancel();
					const away = r.below(5);
					for (const step of steps.slice(at, (at += away))) s.emit(step);
					const resets = client.state.resets;
					stream = await connect(s, client.lastEventId);
					await read(stream, client, ready);
					resumes++;
					if (client.state.resets === resets) replayed++;
					await check();
					expect(view(client), `seed ${seed}, step ${at}`).toEqual(view(await load(s)));
				}
				// Taken back, sometimes, before the next one.
				if (r.next() < 0.3) {
					const messageId = `u${n}-1`;
					const body = { computerId: s.deviceId, agentId: s.agentId, messageId };
					expect((await call(revert.POST, token, { body })).status).toBeLessThan(300);
					await read(stream, client, (e) => e.event === "reset");
					await read(stream, client, ready);
					reverts++;
				}
			}
			await check();
			stream.cancel();
			const fresh = await load(s);
			expect(view(client), `seed ${seed}, at the end`).toEqual(view(fresh));
		}
		// Not by starting over alone, and past reverts too.
		expect(resumes).toBeGreaterThan(0);
		expect(replayed).toBeGreaterThan(0);
		expect(reverts).toBeGreaterThan(0);
	}, 150_000);
});
