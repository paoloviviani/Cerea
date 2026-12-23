/**
 * A timeline stream that drops and reconnects must end with the transcript the
 * machine holds: nothing missing, nothing twice. Driven end to end against a
 * fake machine, through the web's own fold, with a stand-in for EventSource
 * that keeps the last event id it saw, as the browser's does.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import superjson from "superjson";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { ready } from "#lib/server/database.ts";
import {
	createTestUser,
	cleanupTestData,
	type TestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest, TEST_ORIGIN } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import type { MachinePrincipal } from "#lib/server/code/machineAuth.ts";
import type { Envelope, Transcript } from "#lib/types/machineProtocol.ts";
import { consumeAgentUpdates } from "#lib/utils/consumeAgentUpdates.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import type { Message } from "#lib/types/Message.ts";
import { FakeMachine } from "../../../../../../tests/fake-machine";
import { GET as forwarderGET, POST as forwarderPOST } from "./forwarder";
import { PATCH as devicesPATCH } from "../devices/+server";
import { GET as streamGET } from "../agents/[id]/stream/+server";

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
let principal: MachinePrincipal;
let user: TestUser;

beforeAll(async () => {
	await ready;
	wss = new WebSocketServer({ noServer: true });
	httpServer = createServer();
	httpServer.on("upgrade", (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			acceptMachineConnection(ws, req, principal, "test-token");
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
	user = await createTestUser();
	principal = {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: randomUUID(),
		machineName: "fake machine",
	};
});

let openMachines: FakeMachine[] = [];

afterEach(async () => {
	for (const machine of openMachines) machine.close();
	openMachines = [];
	await cleanupTestData();
});

async function parse<T>(res: Response): Promise<T> {
	return superjson.parse(await res.text()) as T;
}

async function forwarder(
	handler: typeof forwarderGET,
	urlPath: string,
	opts: { method?: string; body?: string; json?: boolean; locals: App.Locals; signal?: AbortSignal }
): Promise<Response> {
	const restPath = urlPath.replace(/^\/api\/v2\/code\//, "").split("?")[0];
	return testRequest(handler, {
		method: opts.method,
		path: urlPath,
		body: opts.body,
		headers: opts.json === false ? { origin: TEST_ORIGIN } : { "content-type": "application/json" },
		locals: opts.locals,
		signal: opts.signal,
		params: { path: restPath },
	});
}

async function connectAndPair(): Promise<FakeMachine> {
	const machine = new FakeMachine(`ws://127.0.0.1:${port}/api/v2/code/machine`, {});
	openMachines.push(machine);
	const { deviceId, status } = await machine.hello();
	expect(status).toBe("pending");

	const res = await testRequest(devicesPATCH, {
		method: "PATCH",
		path: `/api/v2/code/devices?id=${deviceId}`,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "confirm" }),
		locals: user.locals,
	});
	expect(res.status).toBe(200);
	await machine.waitForPaired();
	return machine;
}

async function createWorkspace(
	deviceId: string
): Promise<{ workspace: { id: string; name: string; path: string } }> {
	const res = await forwarder(forwarderPOST, `/api/v2/code/v1/workspaces?device=${deviceId}`, {
		method: "POST",
		body: JSON.stringify({ path: "/repo", title: "repo" }),
		locals: user.locals,
	});
	return parse(res);
}

async function createSession(
	deviceId: string,
	workspaceId: string
): Promise<{ agent: { id: string } }> {
	const res = await forwarder(forwarderPOST, `/api/v2/code/v1/agents?device=${deviceId}`, {
		method: "POST",
		body: JSON.stringify({ workspaceId, provider: "opencode", posture: "plan" }),
		locals: user.locals,
	});
	return parse(res);
}

const AT = "2026-01-01T00:00:00.000Z";

/** galopin's `session.sync`: the missed events while its ring holds them, else
 * the whole transcript under the same epoch. */
function galopin(machine: FakeMachine, agentId: string) {
	const ring: Envelope[] = [];
	const transcript: Transcript = {
		messages: [],
		permissions: [],
		status: "idle",
		usage: null,
		todos: [],
	};
	let capacity = 2000;
	/** Runs once, between the sync's cursor being read and its answer leaving. */
	let during: (() => void) | undefined;
	machine.onOp("session.sync", (args) => {
		const { sessionId, epoch, afterSeq } = args as {
			sessionId: string;
			epoch?: string;
			afterSeq?: number;
		};
		if (sessionId !== agentId) {
			const snapshot = machine.model.transcripts.get(sessionId);
			return { epoch: machine.model.epoch, seq: 0, snapshot };
		}
		const seq = machine.model.seq.get(agentId) ?? 0;
		const kept = ring.slice(-capacity);
		const after = afterSeq ?? 0;
		const held = after === seq || (kept.length > 0 && after < seq && after + 1 >= kept[0].seq);
		const answer =
			epoch === machine.model.epoch && held
				? { epoch: machine.model.epoch, seq, events: kept.filter((e) => e.seq > after) }
				: { epoch: machine.model.epoch, seq, snapshot: structuredClone(transcript) };
		during?.();
		during = undefined;
		return answer;
	});
	const push = (event: Envelope["event"]) => {
		ring.push(machine.pushEvent(agentId, event));
	};
	/** A whole message: the record, the events, and the ring agree. */
	const say = (id: string, role: "user" | "assistant", ...texts: string[]) => {
		const message = { id, role, createdAt: AT };
		const parts = texts.map((text, i) => ({
			id: `${id}-p${i}`,
			messageId: id,
			role,
			type: "text" as const,
			text,
		}));
		transcript.messages.push({ message, parts });
		push({ kind: "message", message });
		for (const part of parts) {
			// As a backend streams an answer: the part opens empty, its text follows.
			const streamed = role === "assistant";
			push({ kind: "part", part: streamed ? { ...part, text: "" } : part });
			if (!streamed) continue;
			push({
				kind: "delta",
				messageId: id,
				partId: part.id,
				role,
				field: "text",
				delta: part.text,
			});
		}
	};
	const tool = (messageId: string, callId: string) =>
		push({
			kind: "part",
			part: {
				id: callId,
				messageId,
				role: "assistant",
				type: "tool",
				callId,
				tool: "bash",
				status: "completed",
				input: {},
				output: "done",
			},
		});
	/** A subagent of the session, waiting on an approval. */
	const child = (id: string, permissionId: string) => {
		machine.model.sessions.push({
			...machine.model.sessions[0],
			id,
			title: "Researcher",
			parentId: agentId,
		});
		machine.model.transcripts.set(id, {
			...transcript,
			messages: [],
			permissions: [
				{
					id: permissionId,
					sessionId: id,
					tool: "bash",
					title: "run tests",
					patterns: [],
					metadata: {},
					always: [],
				},
			],
		});
	};
	return {
		say,
		tool,
		child,
		setCapacity: (n: number) => (capacity = n),
		duringNextSync: (fn: () => void) => (during = fn),
	};
}

interface Frame {
	id?: string;
	update: AgentStreamUpdate;
}

/** One transcript, fed by as many connections as it takes. */
function browser(agentId: string, deviceId: string) {
	let lastEventId = "";
	const messages: Message[] = [];
	const seen: Frame[] = [];
	let feed: AgentStreamUpdate[] = [];

	/** Read one connection until `until` says enough, then cut it. */
	async function connect(until: (frame: Frame) => boolean): Promise<Frame[]> {
		const controller = new AbortController();
		const res = await testRequest(streamGET, {
			path: `/api/v2/code/agents/${agentId}/stream?device=${deviceId}`,
			params: { id: agentId },
			locals: user.locals,
			signal: controller.signal,
			headers: lastEventId ? { "last-event-id": lastEventId } : {},
		});
		expect(res.status).toBe(200);
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no body");
		const decoder = new TextDecoder();
		const frames: Frame[] = [];
		let buffer = "";
		for (;;) {
			const sep = buffer.indexOf("\n\n");
			if (sep === -1) {
				const { value, done } = await reader.read();
				if (done) throw new Error("the stream ended early");
				buffer += decoder.decode(value, { stream: true });
				continue;
			}
			const raw = buffer.slice(0, sep);
			buffer = buffer.slice(sep + 2);
			if (raw.startsWith(":")) continue;
			let id: string | undefined;
			let data = "";
			for (const line of raw.split("\n")) {
				if (line.startsWith("id: ")) id = line.slice(4);
				else if (line.startsWith("data: ")) data = line.slice(6);
			}
			// The id outlives frames that carry none.
			if (id !== undefined) lastEventId = id;
			const update = JSON.parse(data) as AgentStreamUpdate & { pad?: string };
			expect(Buffer.byteLength(data) % 128).toBe(0);
			delete update.pad;
			const frame = { id, update };
			frames.push(frame);
			seen.push(frame);
			feed.push(update);
			if (until(frame)) break;
		}
		controller.abort();
		return frames;
	}

	/** What the view shows after every frame so far. */
	async function shown(): Promise<string[]> {
		async function* replay() {
			yield* feed;
		}
		messages.length = 0;
		await consumeAgentUpdates(replay(), messages, {
			isAborted: () => false,
			onAbort: () => {},
			onTurnEvent: () => {},
		});
		return messages.map((m) => `${m.from}: ${m.content}`);
	}

	return {
		agentId,
		connect,
		shown,
		get lastEventId() {
			return lastEventId;
		},
		forget: () => (feed = []),
	};
}

const done = (frame: Frame) => frame.update.type === "historyDone";
const after = (n: number) => {
	let count = 0;
	return () => ++count === n;
};
const types = (frames: Frame[]) => frames.map((f) => f.update.type);

async function setUp() {
	principal = { ...principal, machineId: randomUUID() };
	const machine = await connectAndPair();
	const { workspace } = await createWorkspace(machine.deviceId as string);
	const { agent } = await createSession(machine.deviceId as string, workspace.id);
	return {
		machine,
		host: galopin(machine, agent.id),
		client: browser(agent.id, machine.deviceId as string),
	};
}

const FULL = ["user: one", "assistant: two", "user: three", "assistant: four"];

function conversation(host: ReturnType<typeof galopin>) {
	host.say("m1", "user", "one");
	host.say("m2", "assistant", "two");
	host.say("m3", "user", "three");
	host.say("m4", "assistant", "four");
}

describe("a timeline stream that reconnects", () => {
	it("loses nothing when cut in the middle of the first snapshot", async () => {
		const { host, client } = await setUp();
		conversation(host);

		await client.connect(after(3));
		const frames = await client.connect(done);

		expect(types(frames)[0]).toBe("reset");
		expect(await client.shown()).toEqual(FULL);
	});

	it("resumes a complete snapshot with only what was missed, and no reset", async () => {
		const { host, client } = await setUp();
		host.say("m1", "user", "one");
		host.say("m2", "assistant", "two");
		await client.connect(done);

		host.say("m3", "user", "three");
		host.say("m4", "assistant", "four");
		const frames = await client.connect(done);

		expect(types(frames)).not.toContain("reset");
		expect(await client.shown()).toEqual(FULL);
	});

	it("loses and repeats nothing when cut at any frame of a replay", async () => {
		for (let cut = 1; cut <= 6; cut++) {
			const { host, client } = await setUp();
			host.say("m1", "user", "one");
			await client.connect(done);
			host.say("m2", "assistant", "two");
			host.say("m3", "user", "three");
			host.say("m4", "assistant", "four");

			await client.connect(after(cut));
			await client.connect(done);

			expect(await client.shown(), `cut after ${cut}`).toEqual(FULL);
		}
	}, 60_000);

	it("replaces the transcript when too much was missed for a replay", async () => {
		const { host, client } = await setUp();
		host.say("m1", "user", "one");
		host.say("m2", "assistant", "two");
		await client.connect(done);

		host.say("m3", "user", "three");
		host.say("m4", "assistant", "four");
		host.setCapacity(1);
		const frames = await client.connect(done);

		expect(types(frames)[0]).toBe("reset");
		expect(await client.shown()).toEqual(FULL);
	});

	it("does not repeat what arrived while the stream was opening", async () => {
		const { host, client } = await setUp();
		host.say("m1", "user", "one");
		host.duringNextSync(() => host.say("m2", "assistant", "two"));

		await client.connect(done);
		await client.connect(done);

		expect(await client.shown()).toEqual(["user: one", "assistant: two"]);
	});

	it("gives an event's id to its last frame only", async () => {
		const { host, client } = await setUp();
		host.say("m1", "assistant", "one");
		await client.connect(done);
		// A finished tool is two frames: the call and its result.
		host.tool("m1", "tool-1");

		const frames = await client.connect(done);
		const [call, result] = frames.filter((f) => f.update.type === "tool");

		expect(call.id).toBeUndefined();
		expect(result.id).toBeDefined();
	});

	it("brings a subagent's waiting card back with a snapshot sent again", async () => {
		const { machine, host, client } = await setUp();
		host.say("m1", "user", "one");
		host.child("child-1", "perm-1");

		await client.connect(after(1));
		const frames = await client.connect(done);

		expect(types(frames)[0]).toBe("reset");
		expect(JSON.stringify(frames.map((f) => f.update))).toContain("perm-1");
		machine.close();
	});

	it("loses nothing when cut in the middle of a correcting reset", async () => {
		const { machine, host, client } = await setUp();
		conversation(host);
		let cutNext = false;
		const open = client.connect((frame) => {
			if (frame.update.type === "reset") cutNext = true;
			return cutNext;
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		// The backend replaced text already sent: the stream resets and re-sends.
		machine.pushEvent(client.agentId, {
			kind: "part",
			part: { id: "m4-p0", messageId: "m4", role: "assistant", type: "text", text: "other" },
		});
		await open;
		const frames = await client.connect(done);

		expect(types(frames)[0]).toBe("reset");
		expect(await client.shown()).toEqual(FULL);
	});
});
