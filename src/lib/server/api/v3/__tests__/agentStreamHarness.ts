/**
 * For the specs of the agent timeline: a fake computer that records and replays a session's events
 * as galopin does, recorded event sequences, and readers that fold each stream as its client would.
 */
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { WebSocketServer } from "ws";
import type { RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { acceptMachineConnection } from "#lib/server/code/machines.ts";
import { confirmPendingDevice } from "#lib/server/code/deviceActions.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import type { AgentMessage, AgentUpdate } from "#lib/api/v3/agentTimeline.ts";
import type { Envelope, NormalizedEvent, Part, Transcript } from "#lib/types/machineProtocol.ts";
import { consumeAgentUpdates } from "#lib/utils/consumeAgentUpdates.ts";
import type { Message } from "#lib/types/Message.ts";
import { ReplyParser } from "#lib/utils/replyParts.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import { FakeMachine } from "../../../../../../tests/fake-machine";
import type { TestUser } from "#lib/server/api/__tests__/testHelpers.ts";

export const AT = "2026-01-01T00:00:00.000Z";

let httpServer: Server;
let wss: WebSocketServer;
let port: number;
const principals = new Map<string, Parameters<typeof acceptMachineConnection>[2]>();
const open: FakeMachine[] = [];

export async function startServer() {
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
}

export async function stopServer() {
	wss.close();
	await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}

export function closeMachines() {
	for (const machine of open.splice(0)) machine.close();
	principals.clear();
}

export async function machineOf(
	user: TestUser,
	options: ConstructorParameters<typeof FakeMachine>[2] = {}
) {
	const id = randomUUID();
	principals.set(id, {
		userId: user.user._id,
		sub: user.user.hfUserId,
		iss: "http://fake-issuer.invalid",
		exp: Math.floor(Date.now() / 1000) + 3600,
		machineId: id,
		machineName: "Fake",
	});
	const machine = new FakeMachine(
		`ws://127.0.0.1:${port}/api/v2/code/machine`,
		{ "x-test-machine": id },
		options
	);
	open.push(machine);
	const { deviceId } = await machine.hello();
	const row = await collections.codeDevices.findOne({ _id: new ObjectId(deviceId) });
	if (row?.status === "pending") await confirmPendingDevice(row);
	if (options.machine?.mode !== "connectors") await machine.settled();
	return { machine, deviceId };
}

/** One step of a recording: an event of the session, or of its sub-agent `child`. */
export type Step = NormalizedEvent | { child: string; event: NormalizedEvent };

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
	createdAt: AT,
	updatedAt: AT,
	usage: null,
	...over,
});

/**
 * A session on the machine: what it is told (`emit`) is recorded as galopin's materializer records
 * it, kept in a ring, and sent. `session.sync` answers the missed events while the ring holds
 * them, else the transcript (its newest page when asked for one); `session.history` pages it.
 */
export function recordedSession(machine: FakeMachine, agentId: string) {
	const ring: Envelope[] = [];
	const empty = (): Transcript => ({
		messages: [],
		permissions: [],
		questions: [],
		status: "idle",
		usage: null,
		todos: [],
	});
	const transcript = empty();
	const children = new Map<string, Transcript>();
	machine.model.sessions.push(session(agentId));

	const record = (to: Transcript, event: NormalizedEvent) => {
		const at = (id: string, role: "user" | "assistant") => {
			let entry = to.messages.find((m) => m.message.id === id);
			if (!entry) {
				entry = { message: { id, role, createdAt: AT }, parts: [] };
				to.messages.push(entry);
			}
			return entry;
		};
		switch (event.kind) {
			case "message":
				// A copy: the step is shared between sessions, and this one is stamped below.
				at(event.message.id, event.message.role).message = { ...event.message };
				break;
			case "part": {
				const { parts } = at(event.part.messageId, event.part.role as "assistant");
				const i = parts.findIndex((p) => p.id === event.part.id);
				parts[i < 0 ? parts.length : i] = structuredClone(event.part) as Part;
				break;
			}
			case "delta": {
				const part = at(event.messageId, event.role as "assistant").parts.find(
					(p) => p.id === event.partId
				);
				if (part && "text" in part) part.text += event.delta;
				break;
			}
			case "status":
				// An engine stamps its answers when their turn ends.
				if (event.status === "idle") {
					for (const { message } of to.messages) {
						if (message.role === "assistant") message.completedAt ??= AT;
					}
				}
				to.status = event.status;
				to.retry = event.retry;
				break;
			case "usage":
				to.usage = event.usage;
				break;
			case "todo":
				to.todos = event.todos;
				break;
			case "queue":
				to.queued = event.queued;
				break;
			case "permission.asked":
				to.permissions.push(event.request);
				break;
			case "permission.replied":
				to.permissions = to.permissions.filter((p) => p.id !== event.requestId);
				break;
			case "question.asked":
				(to.questions ??= []).push(event.request);
				break;
			case "question.resolved":
				to.questions = to.questions?.filter((q) => q.id !== event.requestId);
				break;
		}
	};

	const emit = (step: Step) => {
		if ("child" in step) {
			let to = children.get(step.child);
			if (!to) {
				to = empty();
				children.set(step.child, to);
				machine.model.sessions.push(session(step.child, { parentId: agentId, title: "Helper" }));
			}
			record(to, step.event);
			machine.pushEvent(step.child, step.event, agentId);
			return;
		}
		record(transcript, step);
		ring.push(machine.pushEvent(agentId, step));
	};

	const paged = (to: Transcript, limit?: number) => {
		if (!limit) return structuredClone(to);
		const messages = to.messages.slice(-limit);
		const hasMore = to.messages.length > limit;
		return structuredClone({
			...to,
			messages,
			hasMore,
			...(hasMore ? { before: messages[0].message.id } : {}),
		});
	};

	machine.onOp("session.sync", (args) => {
		const { sessionId, epoch, afterSeq, limit } = args as {
			sessionId: string;
			epoch?: string;
			afterSeq?: number;
			limit?: number;
		};
		const at = { epoch: machine.model.epoch, seq: machine.model.seq.get(sessionId) ?? 0 };
		if (sessionId !== agentId) {
			return { ...at, snapshot: paged(children.get(sessionId) ?? empty(), limit) };
		}
		const after = afterSeq ?? 0;
		const held =
			after === at.seq || (ring.length > 0 && after < at.seq && after + 1 >= ring[0].seq);
		return epoch === at.epoch && held
			? { ...at, events: ring.filter((e) => e.seq > after) }
			: { ...at, snapshot: paged(transcript, limit) };
	});
	machine.onOp("session.history", (args) => {
		const { sessionId, before, limit } = args as {
			sessionId: string;
			before: string;
			limit: number;
		};
		const whole = (sessionId === agentId ? transcript : (children.get(sessionId) ?? empty()))
			.messages;
		const end = whole.findIndex((m) => m.message.id === before);
		const start = Math.max(0, end - limit);
		return {
			messages: structuredClone(whole.slice(start, end)),
			hasMore: start > 0,
			...(start > 0 ? { before: whole[start].message.id } : {}),
		};
	});

	// As galopin's `Reseed`: the history changes, the ring empties, the sequence goes on.
	let undone: Transcript["messages"] = [];
	const reseed = () => {
		ring.length = 0;
		return {};
	};
	machine.onOp("session.revert", (args) => {
		const { messageId } = args as { messageId: string };
		const at = transcript.messages.findIndex((m) => m.message.id === messageId);
		undone = transcript.messages.splice(at);
		return reseed();
	});
	machine.onOp("session.unrevert", () => {
		transcript.messages.push(...undone.splice(0));
		return reseed();
	});

	return { emit, transcript };
}

// -- recordings ---------------------------------------------------------------------------------

type Role = "user" | "assistant";

const message = (id: string, role: Role, over: object = {}): NormalizedEvent => ({
	kind: "message",
	message: { id, role, createdAt: AT, ...over },
});
const textPart = (
	messageId: string,
	id: string,
	text = "",
	role: Role = "assistant"
): NormalizedEvent => ({ kind: "part", part: { id, messageId, role, type: "text", text } });
const thinking = (messageId: string, id: string, text = ""): NormalizedEvent => ({
	kind: "part",
	part: { id, messageId, role: "assistant", type: "reasoning", text },
});
const deltas = (messageId: string, partId: string, ...pieces: string[]): NormalizedEvent[] =>
	pieces.map((delta) => ({
		kind: "delta",
		messageId,
		partId,
		role: "assistant",
		field: "text",
		delta,
	}));
const tool = (
	messageId: string,
	callId: string,
	status: "pending" | "running" | "completed" | "error",
	over: object = {}
): NormalizedEvent => ({
	kind: "part",
	part: {
		id: callId,
		messageId,
		role: "assistant",
		type: "tool",
		callId,
		tool: "bash",
		status,
		input: status === "pending" ? {} : { command: "ls" },
		...over,
	},
});
const status = (value: "busy" | "idle" | "retry", retry?: object): NormalizedEvent => ({
	kind: "status",
	status: value,
	...(retry ? { retry: retry as { attempt: number; message: string } } : {}),
});
const usage = (used: number): NormalizedEvent => ({
	kind: "usage",
	usage: {
		contextUsed: used,
		contextMax: 1000,
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 0,
		reasoning: 4,
		cost: 0,
	},
});
const prompt = (id: string, text: string, over: object = {}): NormalizedEvent[] => [
	message(id, "user", { clientMessageId: `client-${id}`, ...over }),
	textPart(id, `${id}-text`, text, "user"),
];
const permission = (id: string, sessionId: string) => ({
	id,
	sessionId,
	tool: "bash",
	title: "run tests",
	patterns: [],
	metadata: { command: "make" },
	always: [],
});
const question = {
	id: "question-1",
	questions: [
		{ header: "Pick", question: "Which one?", options: [{ label: "A", description: "a" }] },
	],
};

/** Thinking and answers in pieces, tools, a task plan, a failed call. */
export const THINKING_AND_TOOLS: Step[] = [
	...prompt("u1", "List the files"),
	status("busy"),
	message("a1", "assistant"),
	thinking("a1", "r1"),
	...deltas("a1", "r1", "Let me ", "think ", "<about> it"),
	textPart("a1", "t1"),
	...deltas("a1", "t1", "I will ", "look. 1 <", " 2 and \ud83d", "\ude00."),
	tool("a1", "c1", "pending"),
	tool("a1", "c1", "running"),
	tool("a1", "c1", "completed", { output: "a.txt\nb.txt" }),
	thinking("a1", "r2"),
	...deltas("a1", "r2", "Two ", "files."),
	textPart("a1", "t2"),
	...deltas("a1", "t2", "There are ", "two."),
	tool("a1", "c2", "completed", { tool: "todowrite", output: "ok" }),
	{ kind: "todo", todos: [{ id: "1", content: "Read them", status: "pending" }] },
	tool("a1", "c3", "error", { error: "no such file" }),
	usage(120),
	textPart("a1", "t3"),
	...deltas("a1", "t3", "Done."),
	status("idle"),
];

/** A sub-agent with its own asks, an approval, a question and a background task. */
export const APPROVALS_AND_SUBAGENTS: Step[] = [
	...prompt("u1", "Research it"),
	status("busy"),
	message("a1", "assistant"),
	textPart("a1", "t1"),
	...deltas("a1", "t1", "Asking ", "a helper."),
	tool("a1", "task1", "running", { tool: "task", input: { description: "Read" } }),
	{ child: "child-1", event: message("h1", "assistant") },
	{ child: "child-1", event: textPart("h1", "h1t", "Reading") },
	{ kind: "permission.asked", request: permission("perm-1", "s") },
	{ kind: "permission.replied", requestId: "perm-1", decision: "once", by: "user" },
	{ kind: "question.asked", request: question },
	{ kind: "question.resolved", requestId: "question-1", answers: [["A"]] },
	{ child: "child-1", event: { kind: "permission.asked", request: permission("perm-2", "c") } },
	{
		child: "child-1",
		event: { kind: "permission.replied", requestId: "perm-2", decision: "reject", by: "user" },
	},
	tool("a1", "task1", "completed", {
		tool: "task",
		input: { description: "Read", background: true },
		output: '<task id="child-1" state="running"><summary>Started</summary></task>',
	}),
	thinking("a1", "r1"),
	...deltas("a1", "r1", "Waiting ", "for it."),
	textPart("a1", "t2"),
	...deltas("a1", "t2", "The helper ", "is working."),
	status("idle"),
	message("u2", "user"),
	{
		kind: "part",
		part: {
			id: "u2-s",
			messageId: "u2",
			role: "user",
			type: "text",
			synthetic: true,
			text: '<task id="child-1" state="completed"><task_result>Found it.</task_result></task>',
		},
	},
	status("busy"),
	message("a2", "assistant"),
	textPart("a2", "t3"),
	...deltas("a2", "t3", "It found ", "it."),
	status("idle"),
];

/** A steer, queued prompts, compaction, a retry, a refusal, a command and another session's words. */
export const STEERING_AND_RETRIES: Step[] = [
	...prompt("u1", "Refactor"),
	status("busy"),
	message("a1", "assistant"),
	thinking("a1", "r1"),
	...deltas("a1", "r1", "Planning ", "it."),
	textPart("a1", "t1"),
	...deltas("a1", "t1", "Starting. "),
	{ kind: "queue", queued: [{ id: "client-u2", text: "Also the tests" }] },
	...prompt("u2", "Also the tests"),
	{ kind: "queue", queued: [] },
	...deltas("a1", "t1", "Still on the first step."),
	message("a2", "assistant"),
	textPart("a2", "t2"),
	...deltas("a2", "t2", "Tests ", "too."),
	{
		kind: "part",
		part: { id: "k1", messageId: "a2", role: "assistant", type: "compaction", auto: true },
	},
	status("retry", { attempt: 1, message: "Overloaded" }),
	status("busy"),
	textPart("a2", "t3"),
	...deltas("a2", "t3", " After the ", "retry."),
	{ kind: "error", message: "No credit", code: "402" },
	message("a2", "assistant", { error: "No credit" }),
	status("idle"),
	...prompt("u3", "Run the review", {
		command: { name: "review", arguments: "all" },
		sentBy: { sessionId: "other", title: "Lead", hop: 1 },
	}),
	status("busy"),
	message("a3", "assistant"),
	thinking("a3", "r3"),
	...deltas("a3", "r3", "Reviewing."),
	textPart("a3", "t4"),
	...deltas("a3", "t4", "All good."),
	usage(300),
	status("idle"),
];

// -- clients ------------------------------------------------------------------------------------

export interface SseEvent {
	id?: string;
	event: string;
	data: Record<string, unknown>;
}

/** Reads a stream event by event, keeping what `EventSource` keeps: the last id seen. */
export async function openStream(
	handler: RequestHandler,
	options: Parameters<typeof testRequest>[1]
) {
	const controller = new AbortController();
	const res = await testRequest(handler, { ...options, signal: controller.signal });
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	async function next(): Promise<SseEvent | null> {
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end === -1) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const chunk = await Promise.race([
					reader.read(),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("no event in time")), 8_000);
					}),
				]);
				clearTimeout(timer);
				if (chunk.done) return null;
				buffer += decoder.decode(chunk.value, { stream: true });
				continue;
			}
			const raw = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			if (raw.startsWith(":")) continue;
			const line = (name: string) =>
				raw
					.split("\n")
					.find((l) => l.startsWith(`${name}: `))
					?.slice(name.length + 2);
			const data = line("data") as string;
			if (Buffer.byteLength(data) % 128 !== 0) throw new Error("a frame is not padded");
			const parsed = JSON.parse(data) as Record<string, unknown>;
			delete parsed.pad;
			return { id: line("id"), event: line("event") ?? "message", data: parsed };
		}
	}
	return { res, next, cancel: () => controller.abort() };
}

/** `/api/v3/agents/events` folded as `docs/dev/public-api-agent-timeline.md` says a client does. */
export function v3Client() {
	let lastEventId = "";
	let messages: AgentMessage[] = [];
	let loose = new Map<string, AgentUpdate>();
	const seen: SseEvent[] = [];
	const state: { usage?: unknown; queued?: unknown; state?: unknown; resets: number } = {
		resets: 0,
	};

	const holderOf = (id: string) =>
		messages
			.flatMap((m) => m.updates.map((u, i) => ({ m, u, i })))
			.find(({ u }) => u.type === "approval" && u.id === id);

	function apply({ id, event, data }: SseEvent) {
		if (id !== undefined) lastEventId = id;
		const d = data as never as {
			message: AgentMessage;
			messageId: string;
			from: number;
			index: number;
			part: { id: string };
			id: string;
			text: string;
			complete: boolean;
			edit: unknown;
		};
		const of = () => {
			const found = messages.find((m) => m.id === d.messageId);
			if (!found) throw new Error(`${event} for a message not held: ${d.messageId}`);
			return found;
		};
		const part = () => {
			const found = of().parts.find((p) => p.id === d.id);
			if (!found) throw new Error(`${event} for a part not held: ${d.id}`);
			return found;
		};
		switch (event) {
			case "reset":
				messages = [];
				loose = new Map();
				state.queued = undefined;
				state.resets++;
				break;
			case "message": {
				const i = messages.findIndex((m) => m.id === d.message.id);
				if (i < 0) messages.push(structuredClone(d.message));
				else messages[i] = structuredClone(d.message);
				break;
			}
			case "partReset":
				of().parts.length = d.from;
				break;
			case "partStart":
				of().parts[d.index] = { ...(d.part as object), text: "", complete: false } as never;
				break;
			case "partDelta":
				part().text += d.text;
				break;
			case "partEnd":
				part().complete = d.complete;
				break;
			case "tool":
			case "plan":
			case "turnState":
			case "backgroundTask":
			case "compaction":
			case "approval": {
				const { messageId, ...update } = data as never as AgentUpdate & { messageId?: string };
				if (update.type === "approval") {
					const held = holderOf(update.id);
					if (held) {
						held.m.updates[held.i] = { ...update, afterPart: held.u.afterPart };
						break;
					}
					if (!messageId) {
						loose.set(update.id, update);
						break;
					}
				}
				const target = messages.find((m) => m.id === messageId);
				if (!target) throw new Error(`${event} for a message not held: ${messageId}`);
				const i = target.updates.findIndex(
					(u) => u.type === update.type && u.subtype === update.subtype && u.id === update.id
				);
				if (i < 0) target.updates.push(update);
				else target.updates[i] = { ...update, afterPart: target.updates[i].afterPart };
				break;
			}
			case "usage":
				state.usage = data;
				break;
			case "queued":
				state.queued = data.queued;
				break;
			case "state":
				state.state = data.state;
				break;
		}
	}

	return {
		apply,
		state,
		seen,
		get messages() {
			return messages;
		},
		get loose() {
			return [...loose.values()];
		},
		get lastEventId() {
			return lastEventId;
		},
	};
}

/** The panel's stream folded by the panel's own code. */
export async function oldFold(updates: AgentStreamUpdate[]): Promise<Message[]> {
	const messages: Message[] = [];
	let feed: AgentStreamUpdate[] = [];
	for (const update of updates) {
		if (update.type === "reset") feed = [];
		feed.push(update);
	}
	async function* replay() {
		yield* feed;
	}
	await consumeAgentUpdates(replay(), messages, {
		isAborted: () => false,
		onAbort: () => {},
		onTurnEvent: () => {},
	});
	return messages;
}

/** Text as its typed pieces, adjacent ones of a kind joined. */
function typed(pieces: { type: string; text: string }[]) {
	const out: [string, string][] = [];
	for (const { type, text } of pieces) {
		const last = out.at(-1);
		if (last?.[0] === type) last[1] += text;
		else if (text) out.push([type, text]);
	}
	return out;
}

interface Turn {
	from: string;
	text: [string, string][];
	tools: Record<string, unknown>;
	approvals: Record<string, string>;
	tasks: Record<string, unknown>;
	plan: unknown;
	failed: string[];
	files: string[];
	command?: unknown;
	sentBy?: unknown;
}

const emptyTurn = (from: string): Turn => ({
	from,
	text: [],
	tools: {},
	approvals: {},
	tasks: {},
	plan: undefined,
	failed: [],
	files: [],
});

/** Both representations as turns: what a person sees of each. */
export function turnsOfOld(messages: Message[]): Turn[] {
	return (
		messages
			.map((message) => {
				const turn = emptyTurn(message.from);
				const parser = new ReplyParser();
				if (message.from === "user") turn.text = typed([{ type: "text", text: message.content }]);
				else {
					parser.push(message.content);
					parser.finish();
					turn.text = typed(parser.parts.map((p) => ({ type: p.kind, text: p.text })));
				}
				for (const u of message.updates ?? []) {
					if (u.type === "tool") {
						const tool = (turn.tools[u.uuid] ??= {}) as Record<string, unknown>;
						if (u.subtype === "call") tool.parameters = u.call.parameters;
						if (u.subtype === "result" && u.result.status === "success")
							tool.outputs = u.result.outputs;
						if (u.subtype === "error") tool.error = u.message;
					} else if (u.type === "elicitation") {
						const id = u.subtype === "request" ? u.request.elicitationId : u.elicitationId;
						if (u.subtype === "resolved") turn.approvals[id] = "closed";
						else turn.approvals[id] ??= "open";
					} else if (u.type === "backgroundTask") {
						turn.tasks[u.taskId] = [u.state, u.summary, u.text];
					} else if (u.type === "plan") {
						turn.plan = u.steps.map((s) => [s.step, s.status]);
					} else if (u.type === "turnState" && u.state === "failed") {
						turn.failed = [u.reason ?? ""];
					}
				}
				turn.files = (message.files ?? []).map((f) => f.name);
				turn.command = message.command;
				if (message.sentBy) turn.sentBy = message.sentBy.title;
				return turn;
			})
			// The panel opens a bubble for a turn that is running before it holds anything.
			.filter(
				(turn) =>
					turn.from === "user" || JSON.stringify(turn) !== JSON.stringify(emptyTurn("assistant"))
			)
	);
}

export function turnsOfV3(messages: AgentMessage[]): Turn[] {
	const turns: Turn[] = [];
	for (const message of messages) {
		let turn = turns.at(-1);
		if (message.role === "user" || turn?.from !== "assistant") {
			turn = emptyTurn(message.role);
			turns.push(turn);
		}
		turn.text = typed([...turn.text.map(([type, text]) => ({ type, text })), ...message.parts]);
		for (const u of message.updates) {
			if (u.type === "tool") {
				const tool = (turn.tools[u.id] ??= {}) as Record<string, unknown>;
				const payload = u.tool as unknown as {
					call?: { parameters: unknown };
					result?: { outputs: unknown };
					message?: string;
				};
				if (u.subtype === "call") tool.parameters = payload.call?.parameters;
				if (u.subtype === "result") tool.outputs = payload.result?.outputs;
				if (u.subtype === "error") tool.error = payload.message;
			} else if (u.type === "approval") {
				turn.approvals[u.id] = u.approval?.state ?? "";
			} else if (u.type === "backgroundTask") {
				const task = u.backgroundTask;
				turn.tasks[u.id] = [task?.state, task?.summary, task?.text];
			} else if (u.type === "plan") {
				turn.plan = u.plan?.steps.map((s) => [s.step, s.status]);
			} else if (u.type === "turnState" && u.turnState?.state === "failed") {
				turn.failed = [u.turnState.reason ?? ""];
			}
		}
		turn.files = message.files.map((f) => f.name);
		turn.command = message.command;
		if (message.sentBy) turn.sentBy = message.sentBy.title;
	}
	return turns.filter(
		(turn) =>
			turn.from === "user" || JSON.stringify(turn) !== JSON.stringify(emptyTurn("assistant"))
	);
}

/**
 * What two ways of reading a transcript must agree on: not the clocks, nor where a plan stands,
 * which live is where it last changed and loaded is after its message. Asks are `openAsks`.
 */
export const comparable = (messages: AgentMessage[]) =>
	JSON.parse(
		JSON.stringify(
			messages
				.map((m) => ({
					...m,
					updates: [
						...m.updates.filter((u) => u.type !== "plan" && u.type !== "approval"),
						...m.updates.filter((u) => u.type === "plan"),
					].map((u) => (u.type === "plan" ? { ...u, afterPart: 0 } : u)),
				}))
				.filter((m) => m.parts.length || m.updates.length || m.files.length),
			(key, value) =>
				key === "serverNow" || key === "version"
					? undefined
					: typeof value === "string" && value.startsWith("agent-plan-")
						? "plan"
						: value
		)
	) as AgentMessage[];

/**
 * The asks still to answer, wherever they stand: each as often as it is held, so that a second
 * copy shows. An answered one is not history, so it is not compared. `checking` is the reviewer
 * still looking, which ends at a time of its own.
 */
export const openAsks = (messages: AgentMessage[], loose: AgentUpdate[] = []) =>
	[...messages.flatMap((m) => m.updates), ...loose]
		.filter((u) => u.type === "approval" && u.approval?.state !== "closed")
		.map((u) => `${u.id} ${u.approval?.agentId}`)
		.sort();

/** A transcript and its open asks. */
export const view = ({ messages, loose }: { messages: AgentMessage[]; loose?: AgentUpdate[] }) => ({
	messages: comparable(messages),
	asks: openAsks(messages, loose),
});

export const wrapThinking = (text: string) => THINK_OPEN + text + THINK_CLOSE;
