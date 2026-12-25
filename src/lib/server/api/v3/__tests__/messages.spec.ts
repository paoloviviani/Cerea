/**
 * A chat's messages and a reply's stream (ADR 0169, section 7), through the real request hook. The
 * turns are written as a running turn writes them: the same fold into the message, the same log.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

import { listMessagesEndpoint } from "#lib/api/v3/messages.ts";
import { streamEvents } from "#lib/api/v3/replyEvents.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageReasoningUpdateType,
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import type { Message } from "#lib/types/Message.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const { ready, collections } = await import("#lib/server/database.ts").then(async (database) => {
	await database.ready;
	return { ready: database.ready, collections: database.collections };
});
await ready;
const { createTestUser, createTestConversation, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { applyUpdateToMessage } = await import("#lib/server/generation/applyUpdate.ts");
const { createGenerationWriter } = await import("#lib/server/generation/writer.ts");
const { compressUpdatesForStorage } = await import("#lib/server/generation/compressUpdates.ts");
const { saveGrant, newGrantGeneration } = await import("#lib/server/schedules/grants.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { onAccessEnded, takeStreamSlot } = await import("../streams.ts");
const { conversationFileRefs } = await import("../serialize/files.ts");
const list = await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
const whole =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/tool-updates/+server.ts");
const events =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/events/+server.ts");

afterEach(async () => {
	await cleanupTestData();
	await Promise.all([
		collections.generationEvents.deleteMany({}),
		collections.generations.deleteMany({}),
		collections.turnStates.deleteMany({}),
		collections.scheduleGrants.deleteMany({}),
	]);
});

const LIST_ROUTE = "/api/v3/conversations/[id]/messages";
const EVENTS_ROUTE = "/api/v3/conversations/[id]/messages/[messageId]/events";

type Headers = Record<string, string>;

function request(
	handler: RequestHandler,
	routeId: string,
	params: Headers,
	headers: Headers,
	query = "",
	signal?: AbortSignal
) {
	const path = routeId.replace(/\[(\w+)\]/g, (_, name) => params[name]) + query;
	return testRequest(handler, {
		path,
		params,
		headers,
		signal,
		routeId: routeId as RequestEvent["route"]["id"],
	});
}

const getList = (id: string, headers: Headers, query = "") =>
	request(list.GET, LIST_ROUTE, { id }, headers, query);
const getEvents = (
	id: string,
	messageId: string,
	headers: Headers,
	query = "",
	signal?: AbortSignal
) => request(events.GET, EVENTS_ROUTE, { id, messageId }, headers, query, signal);

/** A chat with one question, and a reply that is about to be written. */
async function chat(reply: Partial<Message> = {}) {
	const owner = await createTestUser();
	const system: Message = { id: "s", from: "system", content: "", ancestors: [], children: ["u"] };
	const question: Message = {
		id: "u",
		from: "user",
		content: "A question",
		ancestors: ["s"],
		children: ["a"],
		createdAt: new Date(),
	};
	const answer: Message = {
		id: "a",
		from: "assistant",
		content: "",
		ancestors: ["s", "u"],
		children: [],
		createdAt: new Date(),
		...reply,
	};
	const conv = await createTestConversation(owner.locals, {
		rootMessageId: "s",
		messages: [system, question, answer],
	});
	return {
		...owner,
		conv,
		id: conv._id.toString(),
		answer,
		headers: { cookie: owner.cookie },
	};
}

/**
 * The same chat read as an app, which gets only what the contract publishes: the web's own
 * session also gets a `web` object with what its page keeps.
 */
async function asApp<C extends Awaited<ReturnType<typeof chat>>>(c: C): Promise<C> {
	await grant(c.user._id);
	const { accessToken } = await signIn(c.user._id);
	return { ...c, headers: { authorization: `Bearer ${accessToken}` } };
}

/** A turn's producer: each update is folded into the message and logged as its own event. */
async function producer(c: Awaited<ReturnType<typeof chat>>, generationId = crypto.randomUUID()) {
	const message = c.answer;
	const initialContent = message.content;
	const writer = await createGenerationWriter({
		generationId,
		initialContentLength: initialContent.length,
		conversationId: c.conv._id,
		messageId: message.id,
		userId: c.user._id,
		continueFromSeq: message.materializedSeq,
		snapshot: () => ({
			content: message.content,
			reasoning: message.reasoning,
			files: message.files,
			updates: compressUpdatesForStorage(message.updates),
		}),
	});
	return {
		writer,
		async write(...updates: MessageUpdate[]) {
			for (const update of updates) {
				const event = structuredClone(update);
				const applied = applyUpdateToMessage(event, { message, conv: c.conv, initialContent });
				if (applied.skipped) continue;
				writer.push(event);
				writer.currentSeq();
			}
			await vi.waitFor(async () =>
				expect(
					await collections.generationEvents.countDocuments({
						conversationId: c.conv._id,
						messageId: message.id,
						seq: writer.currentSeq(),
					})
				).toBe(1)
			);
		},
		end: (status: "completed" | "error" | "interrupted" = "completed") => writer.finish({ status }),
	};
}

const token = (text: string): MessageUpdate => ({ type: MessageUpdateType.Stream, token: text });

/** A turn with everything in it: reasoning, artifacts, a tool, a question, a final answer. */
function turn(): MessageUpdate[] {
	return [
		{ type: MessageUpdateType.Status, status: MessageUpdateStatus.Started },
		token(THINK_OPEN.slice(0, 3)),
		token(THINK_OPEN.slice(3) + "Let me "),
		token("think." + THINK_CLOSE + "Here is "),
		token('a page: <artifact identifier="p" type="ht'),
		token('ml" title="Page">\n<p>one'),
		token("</p>\n</art"),
		token("ifact> Now a tool"),
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "t1",
			call: { name: "search", parameters: { q: "x" } },
			argumentsRaw: '{"q":"x"}',
		},
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: "t1",
			result: {
				status: ToolResultStatus.Success,
				call: { name: "search", parameters: { q: "x" } },
				outputs: [{ text: "found" }],
			},
		},
		token('<artifact identifier="p" type="update"><old_str>one</old_str>'),
		token("<new_str>two</new_str></artifact>"),
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: { elicitationId: "e1", server: "s", mode: "form", message: "Go on?" },
		},
		token("Done. A < b"),
		{ type: MessageUpdateType.Title, title: "A title" },
		{
			type: MessageUpdateType.FinalAnswer,
			text: "Done. A < b",
			interrupted: false,
		},
	];
}

interface Frame {
	id?: number;
	event: string;
	data: Record<string, unknown>;
	bytes: number;
}

function parseSse(text: string): Frame[] {
	return text.split("\n\n").flatMap((block) => {
		const field = (name: string) =>
			block
				.split("\n")
				.find((line) => line.startsWith(`${name}: `))
				?.slice(name.length + 2);
		const data = field("data");
		const event = field("event");
		if (!data || !event) return [];
		const id = field("id");
		return [
			{
				...(id ? { id: Number(id) } : {}),
				event,
				data: JSON.parse(data),
				bytes: Buffer.byteLength(data),
			},
		];
	});
}

type Json = Record<string, unknown>;

/** A client ignores the padding. */
function unpadded(data: Json): Json {
	const body = { ...data };
	delete body.pad;
	return body;
}

/** The state machine of docs/dev/public-api-stream.md. */
function client(initial: { parts?: Json[]; updates?: Json[] } = {}) {
	const state = {
		parts: structuredClone(initial.parts ?? []),
		updates: new Map<string, Json>(),
		lastId: undefined as number | undefined,
		status: undefined as string | undefined,
	};
	const key = (u: Json) => `${u.type}:${u.subtype ?? ""}:${u.id}`;
	const upsert = (update: Json) => {
		const before = state.updates.get(key(update));
		state.updates.set(key(update), {
			...update,
			...(before ? { afterPart: before.afterPart } : {}),
		});
	};
	for (const update of initial.updates ?? []) upsert(update);
	return {
		state,
		apply({ event, data, id }: Frame) {
			const body = unpadded(data);
			const part = () => state.parts.find((p) => p.id === body.id) as Json;
			if (event === "partReset") state.parts.length = body.from as number;
			else if (event === "partStart") {
				state.parts[body.index as number] = { ...(body.part as Json), text: "", complete: false };
			} else if (event === "partDelta") part().text = (part().text as string) + body.text;
			else if (event === "partEdit") {
				part().edits = [...((part().edits as unknown[]) ?? []), body.edit];
			} else if (event === "partEnd") {
				Object.assign(part(), { complete: body.complete });
				if (body.edits) part().edits = body.edits;
			} else if (event === "end") state.status = body.status as string;
			else if (event !== "events_expired" && event !== "caughtUp") upsert(body);
			if (id !== undefined) state.lastId = id;
		},
		result: () => ({
			parts: state.parts,
			updates: [...state.updates.values()],
			status: state.status,
		}),
	};
}

async function follow(
	c: Awaited<ReturnType<typeof chat>>,
	query = "",
	headers: Headers = {}
): Promise<Frame[]> {
	const res = await getEvents(c.id, "a", { ...c.headers, ...headers }, query);
	expect(res.status).toBe(200);
	const frames = parseSse(await res.text());
	for (const frame of frames) {
		const data = unpadded(frame.data);
		const schema = streamEvents[frame.event as keyof typeof streamEvents];
		expect(schema.parse(data), frame.event).toEqual(data);
	}
	return frames;
}

async function listed(c: Awaited<ReturnType<typeof chat>>, query = "") {
	const res = await getList(c.id, c.headers, query);
	expect(res.status).toBe(200);
	const body = await res.json();
	expect(listMessagesEndpoint.response.parse(body)).toEqual(body);
	return body;
}

const replay = (frames: Frame[], start = client()) => {
	for (const frame of frames) start.apply(frame);
	return start.result();
};

async function finished(updates = turn(), status: "completed" | "interrupted" = "completed") {
	const c = await chat();
	const p = await producer(c);
	await p.write(...updates);
	await p.end(status);
	return c;
}

describe("GET messages", () => {
	it("publishes the reply as typed parts and updates, with nothing internal", async () => {
		const c = await finished();
		const body = await listed(await asApp(c));
		expect(body.items.map((m: Json) => m.id)).toEqual(["a", "u", "s"]);
		const [reply, question, root] = body.items;
		expect(question).toMatchObject({ role: "user", parentId: "s", children: ["a"] });
		expect(root.parentId).toBeUndefined();
		expect(reply.status).toBe("done");
		expect(reply.eventNumber).toBeUndefined();
		expect(reply.parts.map((p: Json) => [p.type, p.text, p.complete, p.operation])).toEqual([
			["reasoning", "Let me think.", true, undefined],
			["text", "Here is a page: ", true, undefined],
			["artifact", "<p>one</p>", true, "create"],
			["text", " Now a tool", true, undefined],
			["artifact", "", true, "update"],
			["text", expect.stringContaining("Done. A < b"), true, undefined],
		]);
		expect(reply.parts[4].edits).toEqual([{ old: "one", new: "two" }]);
		expect(reply.updates.map((u: Json) => [u.type, u.afterPart])).toEqual([
			["status", 0],
			["tool", 4],
			["tool", 4],
			["elicitation", 5],
			["title", 6],
			["finalAnswer", 6],
		]);
		const wire = JSON.stringify(body);
		for (const hidden of ["argumentsRaw", "materializedSeq", "generationId", "ancestors"]) {
			expect(wire).not.toContain(hidden);
		}
		expect(wire).not.toContain(THINK_CLOSE);
		expect(wire).not.toContain("<artifact");
	});

	it("gives an unfinished reply the number its content includes", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("So far"), token(" so"));
		await p.writer.isSuperseded();
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{ $set: { "messages.$.content": "So far so", "messages.$.materializedSeq": 2 } }
		);
		const [reply] = (await listed(c)).items;
		expect(reply).toMatchObject({ status: "running", eventNumber: 2 });
		expect(reply.parts).toEqual([{ type: "text", id: "p0", text: "So far so", complete: false }]);
		await p.end();
	});

	it("pages from the newest, over the tree or one branch", async () => {
		const c = await chat({ content: "one" });
		await collections.conversations.updateOne(
			{ _id: c.conv._id },
			{
				$push: {
					messages: {
						id: "b",
						from: "assistant",
						content: "two",
						ancestors: ["s", "u"],
						children: [],
					},
				},
			}
		);
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "u" },
			{ $push: { "messages.$.children": "b" } }
		);
		const ids = async (query: string) => {
			const body = await listed(c, query);
			return { ids: body.items.map((m: Json) => m.id), next: body.nextCursor };
		};
		const first = await ids("?limit=3");
		expect(first.ids).toEqual(["b", "a", "u"]);
		expect(await ids(`?limit=3&cursor=${first.next}`)).toEqual({ ids: ["s"], next: null });
		expect((await ids("?leaf=a")).ids).toEqual(["a", "u", "s"]);
		expect((await listed(c)).items[2].children).toEqual(["a", "b"]);
		expect((await getList(c.id, c.headers, `?leaf=a&cursor=${first.next}`)).status).toBe(400);
		expect((await getList(c.id, c.headers, "?leaf=nope")).status).toBe(404);
	});

	it("shows no content of a version the user deleted", async () => {
		const c = await finished([token('<artifact identifier="x" type="code">gone</artifact>')]);
		await collections.conversations.updateOne(
			{ _id: c.conv._id },
			{ $set: { prunedArtifactVersions: ["a:0"] } }
		);
		const [reply] = (await listed(c)).items;
		expect(reply.parts).toMatchObject([{ type: "artifact", text: "", deleted: true }]);
	});

	it("gives an app the whole text of a version made on a deleted one", async () => {
		const update = (from: string, to: string) =>
			`<artifact identifier="x" type="update"><old_str>${from}</old_str><new_str>${to}</new_str></artifact>`;
		const c = await finished([
			token('<artifact identifier="x" type="code">one two three</artifact>'),
		]);
		const answer = (id: string, content: string, ancestors: string[]) => ({
			id,
			from: "assistant",
			content,
			ancestors,
			children: [],
		});
		await collections.conversations.updateOne({ _id: c.conv._id }, {
			$set: { prunedArtifactVersions: ["a:0", "b:0"] },
			$push: {
				messages: {
					$each: [
						answer("b", update("one", "1"), ["s", "u", "a"]),
						answer("c", update("two", "2"), ["s", "u", "a", "b"]),
						answer("d", update("three", "3"), ["s", "u", "a", "b", "c"]),
						// Stopped after its first replacement.
						answer("f", update("two", "2").replace("</artifact>", "<old_str>thr"), [
							"s",
							"u",
							"a",
							"b",
						]),
						// Another branch, on the first version.
						answer("e", update("one", "uno"), ["s", "u", "a"]),
					],
				},
			},
		} as never);
		const parts = async (headers: { cookie: string }, query = "") =>
			Object.fromEntries(
				(await listed({ ...c, headers }, query)).items.map((m: Json) => [
					m.id,
					(m.parts as Json[])[0],
				])
			);
		const app = await parts((await asApp(c)).headers);
		expect(app.b).toMatchObject({ text: "", deleted: true });
		expect(app.b.whole).toBeUndefined();
		expect(app.c).toMatchObject({ operation: "update", whole: "1 2 three" });
		expect(app.d.whole).toBeUndefined();
		expect(app.d.edits).toEqual([{ old: "three", new: "3" }]);
		expect(app.e.whole).toBe("uno two three");
		expect(app.f).toMatchObject({ complete: false, whole: "1 2 three" });
		// In pages too, with the versions before on another page.
		const paged = await parts((await asApp(c)).headers, "?leaf=d&limit=2");
		expect(Object.keys(paged).sort()).toEqual(["c", "d"]);
		expect(paged.c.whole).toBe("1 2 three");
	});

	it("names files by their stable ids, with no hash and no bytes", async () => {
		const c = await chat();
		const { conversationFileId } = await import("#lib/server/files/fileIds.ts");
		const data = Buffer.from("secret bytes").toString("base64");
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "u" },
			{
				$set: {
					"messages.$.files": [{ type: "base64", name: "n.txt", value: data, mime: "text/plain" }],
				},
			}
		);
		const question = (await listed(await asApp(c))).items[1];
		expect(question.files).toEqual([
			{
				fileId: conversationFileId(c.id, "n.txt"),
				versionId: expect.stringMatching(/^fver_/),
				name: "n.txt",
				mime: "text/plain",
				size: 12,
				available: true,
			},
		]);
		expect(JSON.stringify(question)).not.toContain(data);
	});
});

describe("a turn that ends or begins while the messages are read", () => {
	afterEach(() => void vi.restoreAllMocks());

	/** Runs `between` once, right after the chat's content was read. */
	function afterContentRead(between: () => Promise<void>) {
		const real = collections.conversations.findOne.bind(collections.conversations);
		let done = false;
		vi.spyOn(collections.conversations, "findOne").mockImplementation((async (
			...args: Parameters<typeof real>
		) => {
			const found = await real(...args);
			if (!done && found?.messages) {
				done = true;
				await between();
			}
			return found;
		}) as typeof real);
	}

	it("lists a turn that ended as unfinished, with the number to follow it from", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("So far"));
		afterContentRead(async () => {
			await p.write(token(" and the rest"));
			await p.end();
		});
		const [reply] = (await listed(c)).items;
		expect(reply.status).toBe("running");
		const seen = replay(await follow(c, `?after=${reply.eventNumber}`), client(reply));
		expect(seen.status).toBe("done");
		expect(seen.parts).toMatchObject([{ text: "So far and the rest" }]);
	});

	it("reads again a reply whose whole run fell in between", async () => {
		const c = await chat();
		afterContentRead(async () => {
			const p = await producer(c);
			await p.write(token("All of it"));
			await p.end();
		});
		const [reply] = (await listed(c)).items;
		expect(reply.status).toBe("done");
		expect(reply.parts).toMatchObject([{ text: "All of it" }]);
	});
});

describe("GET a reply's events", () => {
	it("says once, with no number, where the replay ends", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("Old "));
		const following = follow(c);
		// Written after the stream has read the log to its end.
		await new Promise((resolve) => setTimeout(resolve, 500));
		await p.write(token("new"));
		await p.end();
		const frames = await following;
		const at = frames.findIndex((frame) => frame.event === "caughtUp");
		expect(frames.filter((frame) => frame.event === "caughtUp")).toHaveLength(1);
		expect(frames[at].id).toBeUndefined();
		const text = (some: Frame[]) =>
			some
				.filter((frame) => frame.event === "partDelta")
				.map((frame) => frame.data.text)
				.join("");
		expect(text(frames.slice(0, at))).toBe("Old ");
		expect(text(frames.slice(at))).toBe("new");
	});

	it("says it just before the end of a reply already over, after all its text", async () => {
		const c = await finished([token("All of it")]);
		// What is stored says more than the log: it follows the parts read from the log.
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{ $set: { "messages.$.content": "Stored instead", "messages.$.materializedSeq": 1 } }
		);
		const events = (await follow(c)).map((frame) => frame.event);
		expect(events.filter((event) => event === "caughtUp")).toHaveLength(1);
		expect(events.indexOf("caughtUp")).toBe(events.length - 2);
		expect(events.at(-1)).toBe("end");
		expect(events.lastIndexOf("partDelta")).toBeGreaterThan(events.indexOf("partEnd"));
	});

	it("sends a heartbeat every couple of seconds while nothing happens", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("Waiting"));
		const stop = new AbortController();
		const res = await getEvents(c.id, "a", c.headers, "", stop.signal);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		let seen = "";
		const deadline = Date.now() + 8_000;
		while (seen.split(": heartbeat").length < 3 && Date.now() < deadline) {
			const { value, done } = await reader.read();
			if (done) break;
			seen += new TextDecoder().decode(value);
		}
		stop.abort();
		await p.end();
		expect(seen.split(": heartbeat").length).toBeGreaterThanOrEqual(3);
	}, 20_000);

	it("sends a heartbeat while what happens publishes nothing", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token('<artifact identifier="p" type="update"><old_str>'));
		const stop = new AbortController();
		const res = await getEvents(c.id, "a", c.headers, "", stop.signal);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		let writing = true;
		// A replacement being written: logged all the time, published when it is complete.
		const written = (async () => {
			while (writing) await p.write(token("a"));
		})();
		let gap = 0;
		let last = Date.now();
		const until = last + 7_000;
		let pending = reader.read();
		while (Date.now() < until) {
			const got = await Promise.race([
				pending,
				new Promise<undefined>((resolve) => setTimeout(resolve, 100)),
			]);
			gap = Math.max(gap, Date.now() - last);
			if (!got) continue;
			if (got.done) break;
			last = Date.now();
			pending = reader.read();
		}
		writing = false;
		await written;
		stop.abort();
		await p.end();
		// Every 2 seconds, with room for a busy machine.
		expect(gap).toBeLessThan(3_500);
	}, 20_000);

	it("marks the chat read with its first page, unless asked not to", async () => {
		const c = await chat();
		const unread = () =>
			collections.conversations.countDocuments({ _id: c.conv._id, scheduledUnread: true });
		await collections.conversations.updateOne(
			{ _id: c.conv._id },
			{ $set: { scheduledUnread: true } }
		);
		await listed(c, "?markRead=false");
		expect(await unread()).toBe(1);
		await listed(c);
		expect(await unread()).toBe(0);
	});
	it("gives an artifact update's replacements as each is completed", async () => {
		const c = await finished([
			token('<artifact identifier="p" type="update"><old_str>a</old_str><new_str>b</new_str>'),
			token("<old_str>c</old_str><new_str>d</new_str></artifact>"),
		]);
		const frames = await follow(c);
		const edits = frames.filter((f) => f.event === "partEdit").map((f) => unpadded(f.data).edit);
		expect(edits).toEqual([
			{ old: "a", new: "b" },
			{ old: "c", new: "d" },
		]);
		const at = (event: string) => frames.findIndex((f) => f.event === event);
		expect(at("partEdit")).toBeLessThan(at("partEnd"));
		expect(replay(frames).parts[0]).toMatchObject({ edits, complete: true });
	});

	it("ends where the message ends, whole", async () => {
		const c = await finished();
		const frames = await follow(c);
		const [reply] = (await listed(c)).items;
		const seen = replay(frames);
		expect(seen.status).toBe("done");
		expect(seen.parts).toEqual(reply.parts);
		expect(seen.updates).toEqual(replay([], client({ updates: reply.updates })).updates);
		expect(frames.at(-1)).toMatchObject({ event: "end" });
	});

	it.each([
		["a turn with tools", turn, "completed" as const],
		[
			"a final answer that replaces the text",
			(): MessageUpdate[] => [
				token("draft "),
				token("words"),
				{ type: MessageUpdateType.FinalAnswer, text: "Another answer", interrupted: false },
			],
			"completed" as const,
		],
		[
			"a stop inside an artifact, clamped to what was seen",
			(): MessageUpdate[] => [
				{
					type: MessageUpdateType.Reasoning,
					subtype: MessageReasoningUpdateType.Stream,
					token: "why ",
				},
				token('Text <artifact identifier="x" type="code">abc'),
				token("def"),
				{
					type: MessageUpdateType.FinalAnswer,
					text: 'Text <artifact identifier="x" type="code">ab',
					interrupted: true,
				},
			],
			"interrupted" as const,
		],
	])("resumes exactly after a cut at any event: %s", async (_, updates, status) => {
		const c = await finished(updates(), status);
		const full = await follow(c);
		const whole = replay(full);
		const [reply] = (await listed(c)).items;
		expect(whole.parts).toEqual(reply.parts);

		for (let cut = 0; cut <= full.length - 1; cut++) {
			const state = client();
			for (const frame of full.slice(0, cut)) state.apply(frame);
			const { lastId } = state.state;
			const rest = await follow(
				c,
				"",
				lastId === undefined ? {} : { "last-event-id": String(lastId) }
			);
			expect(replay(rest, state), `cut after ${cut} events`).toEqual(whole);
		}
	});

	it("follows a running reply from the number the message gave", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token(`${THINK_OPEN}hm${THINK_CLOSE}Half`));
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{ $set: { "messages.$.content": c.answer.content, "messages.$.materializedSeq": 1 } }
		);
		const [reply] = (await listed(c)).items;
		const following = follow(c, `?after=${reply.eventNumber}`);
		await p.write(token(" and the rest"));
		await p.end();
		const seen = replay(await following, client(reply));
		const [after] = (await listed(c)).items;
		expect(seen.parts).toEqual(after.parts);
		expect(seen.status).toBe("done");
	});

	it("says failed, or stopped, and closes the open part", async () => {
		const c = await finished([token("part of an ans")], "interrupted");
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{ $set: { "messages.$.interrupted": true } }
		);
		const seen = replay(await follow(c));
		expect(seen.status).toBe("stopped");
		expect(seen.parts).toEqual([
			{ type: "text", id: "p0", text: "part of an ans", complete: false },
		]);
	});

	it("sends every event's data in whole blocks, so its length hides the text", async () => {
		const sizes = async (text: string) => {
			const c = await finished([token(text)]);
			const frames = await follow(c);
			expect(frames.every((frame) => frame.bytes % 128 === 0)).toBe(true);
			return frames.map((frame) => [frame.event, frame.bytes]);
		};
		expect(await sizes("a")).toEqual(await sizes('a longer "quoted"\nanswer é 😀'));
	});

	it("answers events_expired when the log is gone", async () => {
		const c = await finished();
		await collections.generationEvents.deleteMany({});
		expect((await follow(c)).map((f) => f.event)).toEqual(["events_expired"]);
	});

	it("goes on from the stored reply when only the start of the log is gone", async () => {
		const c = await finished([token("early "), token("late")]);
		await collections.generationEvents.deleteMany({ seq: 1 });
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{
				$set: {
					"messages.$.content": "early ",
					"messages.$.materializedSeq": 1,
					"messages.$.updates": [],
				},
			}
		);
		expect((await follow(c)).map((f) => f.event)).toEqual(["events_expired"]);
		const seen = replay(await follow(c, "?after=1"));
		expect(seen.parts).toMatchObject([{ text: "early late" }]);
	});

	it("limits the streams one user holds open", async () => {
		const c = await finished();
		const held = [];
		for (let i = 0; i < 24; i++) held.push(takeStreamSlot(c.locals));
		const res = await getEvents(c.id, "a", c.headers);
		expect(res.status).toBe(429);
		expect((await res.json()).code).toBe("rate_limited");
		held.forEach((release) => release());
		expect((await getEvents(c.id, "a", c.headers)).status).toBe(200);
		const app = { ...c.locals, appSignIn: { id: "one-app" } } as App.Locals;
		const apps = Array.from({ length: 8 }, () => takeStreamSlot(app));
		expect(() => takeStreamSlot(app)).toThrow(/Too many streams/);
		apps.forEach((release) => release());
	});

	it("counts what the web follows out of sight apart from what is open", async () => {
		const c = await finished();
		// Five tabs, ten sessions waiting: each tab follows two of them beside what it shows.
		const behind = Array.from({ length: 10 }, () => takeStreamSlot(c.locals, true));
		const shown = Array.from({ length: 5 }, () => takeStreamSlot(c.locals));
		expect(() => takeStreamSlot(c.locals, true)).toThrow(/Too many streams/);
		for (let i = shown.length; i < 24; i++) shown.push(takeStreamSlot(c.locals));
		[...behind, ...shown].forEach((release) => release());
	});
});

const grant = (id: ObjectId) =>
	saveGrant(id, {
		access_token: `gateway-${id}`,
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});

describe("who may read", () => {
	it("is the owner, on the web or through an app; 404 for another user, 401 signed out", async () => {
		const c = await finished();
		const other = await createTestUser();
		for (const read of [
			(headers: Headers) => getList(c.id, headers),
			(headers: Headers) => getEvents(c.id, "a", headers),
		]) {
			expect((await read(c.headers)).status).toBe(200);
			expect((await read({ cookie: other.cookie })).status).toBe(404);
			expect((await read({})).status).toBe(401);
		}
		await grant(c.user._id);
		await grant(other.user._id);
		const mine = await signIn(c.user._id);
		const theirs = await signIn(other.user._id);
		const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
		expect((await getList(c.id, bearer(mine.accessToken))).status).toBe(200);
		expect((await getEvents(c.id, "a", bearer(mine.accessToken))).status).toBe(200);
		expect((await getList(c.id, bearer(theirs.accessToken))).status).toBe(404);
		expect((await getEvents(c.id, "a", bearer(theirs.accessToken))).status).toBe(404);
		// Not a reply, and not in this chat.
		expect((await getEvents(c.id, "u", c.headers)).status).toBe(404);
		expect((await getEvents(c.id, "nope", c.headers)).status).toBe(404);
		expect((await getList("nope", c.headers)).status).toBe(404);
	});

	it("closes an app's stream when its sign-in ends", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("running"));
		await grant(c.user._id);
		const tokens = await signIn(c.user._id);
		const res = await getEvents(c.id, "a", { authorization: `Bearer ${tokens.accessToken}` });
		const text = res.text();
		await endAppSignIn(new ObjectId(tokens.signInId), "removed_by_user");
		expect(await text).not.toContain("event: end");
		await p.end();
	});

	it("notices a background grant that is gone", async () => {
		const c = await chat();
		await grant(c.user._id);
		const tokens = await signIn(c.user._id);
		const lost = vi.fn();
		const app = { ...c.locals, appSignIn: { id: tokens.signInId } } as App.Locals;
		const off = onAccessEnded(app, lost, 20);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(lost).not.toHaveBeenCalled();
		await newGrantGeneration(c.user._id);
		await vi.waitFor(() => expect(lost).toHaveBeenCalled());
		off();
	});
});

/** Writes a turn's log as it is after many flushes of small pieces, without a producer. */
async function logged(c: Awaited<ReturnType<typeof chat>>, count: number, size: number) {
	const generationId = crypto.randomUUID();
	const pieces = Array.from({ length: count }, (_, i) =>
		i === 0 ? '<artifact identifier="big" type="code">'.padEnd(size, "x") : "word ".repeat(size / 5)
	);
	for (let at = 0; at < pieces.length; at += 2_000) {
		await collections.generationEvents.insertMany(
			pieces.slice(at, at + 2_000).map((text, i) => ({
				_id: new ObjectId(),
				generationId,
				conversationId: c.conv._id,
				messageId: "a",
				seq: at + i + 1,
				event: token(text),
				createdAt: new Date(),
			}))
		);
	}
	await collections.conversations.updateOne(
		{ _id: c.conv._id, "messages.id": "a" },
		{ $set: { "messages.$.content": pieces.join(""), "messages.$.materializedSeq": count } }
	);
	return pieces.join("").length;
}

describe("a long reply", () => {
	const PIECE = 40;

	async function replayTime(bytes: number) {
		const c = await chat();
		const length = await logged(c, bytes / PIECE, PIECE);
		expect(length).toBe(bytes);
		const started = performance.now();
		const res = await getEvents(c.id, "a", c.headers, `?after=${bytes / PIECE / 2}`);
		const frames = parseSse(await res.text());
		const took = performance.now() - started;
		expect(replay(frames).parts).toMatchObject([{ type: "artifact" }]);
		expect((replay(frames).parts[0].text as string).length).toBeGreaterThan(bytes - 100);
		return took;
	}

	it("is replayed from its log in time that grows with its length, not with its square", async () => {
		const small = await replayTime(200_000);
		const large = await replayTime(800_000);
		expect(large).toBeLessThan(10_000);
		// Four times the text: linear is about 4, comparing every part at every event about 16.
		expect(large / small).toBeLessThan(9);
	}, 120_000);

	it("lets other requests in while it replays", async () => {
		const c = await chat();
		await logged(c, 10_000, PIECE);
		let worst = 0;
		let last = performance.now();
		const beat = setInterval(() => {
			worst = Math.max(worst, performance.now() - last);
			last = performance.now();
		}, 5);
		await (await getEvents(c.id, "a", c.headers)).text();
		clearInterval(beat);
		expect(worst).toBeLessThan(500);
	}, 60_000);
});

describe("a reply rebuilt from what is stored while it is written", () => {
	async function resumed(length: "recorded" | "not recorded") {
		const c = await chat();
		const generationId = crypto.randomUUID();
		const p = await producer(c, generationId);
		await p.write(token("The answer"));
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{ $set: { "messages.$.content": "The answer", "messages.$.materializedSeq": 1 } }
		);
		if (length === "not recorded") {
			await collections.generations.updateOne(
				{ generationId },
				{ $unset: { initialContentLength: "" } }
			);
		}
		// The start of the log is gone, as after a day.
		await collections.generationEvents.deleteMany({ seq: 1 });
		const following = follow(c, "?after=1");
		await p.write(
			{ type: MessageUpdateType.FinalAnswer, text: "The answer", interrupted: false },
			{ type: MessageUpdateType.Title, title: "T" }
		);
		await p.end();
		return following;
	}

	it.each(["recorded", "not recorded"] as const)(
		"does not show the final answer twice, with the run's start %s",
		async (length) => {
			const frames = await resumed(length);
			const state = client();
			const texts: string[] = [];
			for (const frame of frames) {
				state.apply(frame);
				texts.push(state.state.parts.map((part) => part.text).join(""));
			}
			expect(texts.filter((text) => text.length > "The answer".length)).toEqual([]);
			expect(texts.at(-1)).toBe("The answer");
		}
	);

	it("records the length of the content each run starts from", async () => {
		const c = await chat({ content: "before" });
		const writer = await createGenerationWriter({
			generationId: "run",
			conversationId: c.conv._id,
			messageId: "a",
			initialContentLength: 6,
			snapshot: () => ({ content: "before" }),
		});
		const run = await collections.generations.findOne({ generationId: "run" });
		expect(run?.initialContentLength).toBe(6);
		await writer.finish({ status: "completed" });
	});
});

describe("stored data that is not what its type says", () => {
	it("costs its own field, not the page", async () => {
		const c = await finished();
		await collections.conversations.updateOne(
			{ _id: c.conv._id, "messages.id": "a" },
			{
				$set: {
					"messages.$.createdAt": "not a date",
					"messages.$.stats": { model: null, inputTokens: 3 },
					"messages.$.routerMetadata": { model: "m", route: null },
					"messages.$.artifactEdits": [{ id: null, identifier: "p", content: "x", at: null }, null],
					"messages.$.files": [null, { type: "hash", name: null, value: "v", mime: null }],
					"messages.$.updates": [
						null,
						{ type: "title", title: null },
						{ type: "title", title: "Kept", source: 7 },
						{ type: "codeExecution", subtype: "outputs", runKey: "k", files: [null] },
					],
				},
			}
		);
		await collections.conversations.updateOne(
			{ _id: c.conv._id },
			{
				$set: {
					"messages.0.children": ["u", null],
					"messages.0.content": null,
					prunedArtifactVersions: ["a:0"],
				} as never,
			}
		);
		const body = await listed(c);
		expect(body.items.map((m: Json) => m.id)).toEqual(["a", "u", "s"]);
		expect((await listed(await asApp(c))).items).toHaveLength(3);
		const [reply, , root] = body.items;
		expect(reply.parts.length).toBeGreaterThan(0);
		expect(reply.stats).toEqual({ inputTokens: 3 });
		expect(reply.updates).toContainEqual(
			expect.objectContaining({ type: "title", title: { title: "Kept" } })
		);
		expect(root.children).toEqual(["u"]);
		expect((await follow(c)).at(-1)?.event).toBe("end");
	});

	it("says in the list what the stream says of a run that failed without a word", async () => {
		const c = await finished([token("half")]);
		await collections.generations.updateMany({}, { $set: { status: "error" } });
		const [reply] = (await listed(c)).items;
		expect(reply.status).toBe("failed");
		expect(replay(await follow(c)).status).toBe("failed");
	});
});

describe("large and binary tool values", () => {
	const bytes = Buffer.from(Array.from({ length: 6_000 }, (_, i) => (i * 7) % 256));
	const data = bytes.toString("base64");

	const result = (outputs: Record<string, unknown>[]): MessageUpdate => ({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid: "t1",
		result: {
			status: ToolResultStatus.Success,
			call: { name: "shot", parameters: {} },
			outputs,
		},
	});

	const toolUpdates = (c: Awaited<ReturnType<typeof chat>>, headers: Headers) =>
		request(
			whole.GET,
			`${LIST_ROUTE}/[messageId]/tool-updates`,
			{ id: c.id, messageId: "a" },
			headers
		);

	it("sends no bytes, in the list, on the stream or whole", async () => {
		const c = await finished([
			result([
				{
					content: [
						{ type: "image", mimeType: "image/png", data },
						{ type: "resource", resource: { uri: "u", blob: data } },
						{ type: "text", text: `see data:image/png;base64,${data}` },
					],
					structured: { download: data },
				},
			]),
			{
				type: MessageUpdateType.Elicitation,
				subtype: MessageElicitationUpdateType.Request,
				request: {
					elicitationId: "e",
					server: "s",
					mode: "form",
					message: "Click?",
					browse: { sentence: "Click", site: "x", screenshot: { mime: "image/png", base64: data } },
				},
			},
		]);
		const app = await asApp(c);
		const body = await listed(app);
		const stream = JSON.stringify(await follow(app));
		for (const wire of [JSON.stringify(body), stream]) {
			expect(wire).not.toContain(data.slice(0, 80));
		}
		const [image, resource] = body.items[0].updates[0].tool.result.outputs[0].content;
		expect(image).toEqual({ type: "image", mimeType: "image/png", omitted: true, size: 6000 });
		expect(resource.resource).toEqual({ uri: "u", omitted: true, size: 6000 });
		expect(body.items[0].updates[0].tool.truncated).toBe(true);
	});

	it("gives whole what a tool printed, and names by id only the bytes of a stored file", async () => {
		const stored = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 11) % 256));
		const printed = [{ text: data }, { text: `see data:image/png;base64,${data}` }];
		const c = await finished([
			result([
				...printed,
				{ type: "image", mimeType: "image/png", data },
				{ type: "image", mimeType: "image/png", data: stored.toString("base64") },
			]),
		]);
		await store(c, stored);
		const [full] = (await (await toolUpdates(c, c.headers)).json()).updates;
		const [bare, url, unstored, named] = full.tool.result.outputs;
		expect([bare, url]).toEqual(printed);
		expect(unstored.data).toBe(data);
		expect(named).toMatchObject({ omitted: true, size: 900, fileId: expect.any(String) });
		expect(named.data).toBeUndefined();
		const [short] = (await listed(await asApp(c))).items[0].updates;
		expect(short.tool.truncated).toBe(true);
		expect(short.tool.result.outputs[0].text).toBe("[binary data left out]");
	});

	const store = (c: Awaited<ReturnType<typeof chat>>, content: Buffer) =>
		collections.codeExecutionOutputs.insertOne({
			_id: new ObjectId(),
			conversationId: c.conv._id,
			name: `${content.length}.bin`,
			sha256: createHash("sha256").update(content).digest("hex"),
			mime: "image/png",
			size: content.length,
			tool: "shot",
			version: 1,
			createdAt: new Date(),
		} as never);

	it("keeps what is not base64 under a key that usually holds bytes", async () => {
		const prose = "not base64, a sentence. ".repeat(20);
		const values = [
			{ type: "text", mimeType: "text/plain", data: prose },
			{ mimeType: "text/plain", data: "hello" },
			{ blob: "a short note" },
			{ base64: prose },
		];
		const c = await finished([
			result([{ content: values }, { mimeType: "image/png", data, size: 3 }]),
		]);
		const [reply] = (await listed(await asApp(c))).items;
		const [first, second] = reply.updates[0].tool.result.outputs;
		expect(first.content).toEqual(values);
		expect(second).toMatchObject({ omitted: true, size: 6000 });
	});

	it("finds bytes under a data URL with parameters", async () => {
		const c = await finished([
			result([{ text: `<img src="data:text/plain;charset=utf-8;base64,${data}">` }]),
		]);
		const [reply] = (await listed(await asApp(c))).items;
		expect(reply.updates[0].tool.result.outputs[0].text).toBe(
			'<img src="data:text/plain;charset=utf-8;base64,[binary data left out]">'
		);
	});

	it("looks for a file again when it was stored after the list was read", async () => {
		const c = await chat();
		const files = conversationFileRefs(c.conv);
		expect(await files.holding("0".repeat(64))).toEqual({});
		await store(c, bytes);
		expect(await files.holding(createHash("sha256").update(bytes).digest("hex"))).toMatchObject({
			fileId: expect.any(String),
		});
		await collections.codeExecutionOutputs.deleteMany({});
	});

	/** What a user is asked to approve, and a call that holds the same. */
	const asked = (args: Record<string, unknown>): MessageUpdate[] => [
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "t1",
			call: { name: "send", parameters: args as never },
		},
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: {
				elicitationId: "e",
				server: "s",
				mode: "form",
				message: "Send?",
				toolApproval: { tool: "send", args },
			},
		},
	];

	it("never empties what the user is asked to approve", async () => {
		const args = { mimeType: "image/png", data, url: `data:image/png;base64,${data}` };
		const c = await finished(asked(args));
		const [reply] = (await listed(await asApp(c))).items;
		const [call, ask] = reply.updates;
		expect(call.tool.call.parameters).toEqual(args);
		expect(ask.elicitation.request.toolApproval.args).toEqual(args);
		expect(call.tool.truncated).toBeUndefined();
		expect(ask.elicitation.truncated).toBeUndefined();
	});

	it("cuts approval arguments openly, and gives them whole on request", async () => {
		const args = { data: "QUJD".repeat(10_000), mimeType: "image/png" };
		const c = await finished(asked(args));
		const [reply] = (await listed(await asApp(c))).items;
		const [call, ask] = reply.updates;
		for (const [payload, sent] of [
			[call.tool, call.tool.call.parameters],
			[ask.elicitation, ask.elicitation.request.toolApproval.args],
		]) {
			expect(payload.truncated).toBe(true);
			expect(args.data.startsWith(sent.data)).toBe(true);
			expect(sent.data.length).toBeLessThan(17_000);
		}
		const whole = (await (await toolUpdates(c, c.headers)).json()).updates;
		expect(whole[1].elicitation.request.toolApproval.args).toEqual(args);
	});

	it("bounds code, helpers' steps and background results, and counts empty values", async () => {
		const long = "a line\n".repeat(20_000);
		const note = "n".repeat(3_000);
		const c = await finished([
			{
				type: MessageUpdateType.CodeExecution,
				subtype: MessageCodeExecutionUpdateType.Request,
				executionId: "x",
				code: long,
			},
			{
				type: MessageUpdateType.SubAgent,
				uuid: "s1",
				title: "t",
				model: "m",
				status: "done",
				steps: Array.from({ length: 500 }, (_, i) => ({
					tool: "search",
					label: `step ${i} ${note}`,
					outcome: "ok",
				})),
			},
			{
				type: MessageUpdateType.Browse,
				uuid: "b1",
				goal: "g",
				model: "m",
				status: "done",
				steps: Array.from({ length: 500 }, (_, i) => ({
					id: i,
					action: "click",
					state: "done",
					note,
				})),
			},
			{
				type: MessageUpdateType.BackgroundTask,
				taskId: "k",
				state: "completed",
				text: long,
			},
			result([{ list: Array.from({ length: 100_000 }, () => "") }]),
		] as MessageUpdate[]);
		const body = await listed(await asApp(c));
		const by = Object.fromEntries(
			body.items[0].updates.map((u: Json) => [u.type, u[u.type as string]])
		);
		for (const kind of ["codeExecution", "subAgent", "browse", "backgroundTask", "tool"]) {
			expect(by[kind].truncated, kind).toBe(true);
			expect(JSON.stringify(by[kind]).length, kind).toBeLessThan(20_000);
		}
		expect(by.subAgent.steps.at(-1).label).toContain("step 499 ");
		expect(by.browse.steps.at(-1)).toMatchObject({ id: 499, action: "click", state: "done" });
		const whole = (await (await toolUpdates(c, c.headers)).json()).updates;
		const full = Object.fromEntries(whole.map((u: Json) => [u.type, u[u.type as string]]));
		expect(full.codeExecution.code).toBe(long);
		expect(full.backgroundTask.text).toBe(long);
		expect(full.subAgent.steps).toHaveLength(500);
		expect(full.browse.steps[0].note).toBe(note);
	});

	it("gives a result the stream has sent and the message does not hold yet", async () => {
		const c = await chat();
		const p = await producer(c);
		await p.write(token("Looking"), {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "t1",
			call: { name: "shot", parameters: {} },
		});
		await p.write(result([{ text: "found" }]));
		const stored = await collections.conversations.findOne({ _id: c.conv._id });
		expect(JSON.stringify(stored?.messages)).not.toContain("found");
		const { updates } = await (await toolUpdates(c, c.headers)).json();
		expect(updates.map((u: Json) => [u.subtype, u.afterPart])).toEqual([
			["call", 1],
			["result", 1],
		]);
		expect(updates[1].tool.result.outputs).toEqual([{ text: "found" }]);
		await p.end();
		const after = await (await toolUpdates(c, c.headers)).json();
		expect(after.updates).toEqual(updates);
	});

	it("names the chat's file that holds the bytes", async () => {
		const c = await finished([result([{ content: [{ type: "image", mimeType: "x/y", data }] }])]);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		await collections.codeExecutionOutputs.insertOne({
			_id: new ObjectId(),
			conversationId: c.conv._id,
			name: "shot.png",
			sha256,
			mime: "image/png",
			size: bytes.length,
			tool: "shot",
			version: 1,
			createdAt: new Date(),
		} as never);
		const [reply] = (await listed(await asApp(c))).items;
		expect(reply.updates[0].tool.result.outputs[0].content[0]).toMatchObject({
			fileId: expect.stringMatching(/^file_/),
			versionId: expect.stringMatching(/^fver_/),
		});
		await collections.codeExecutionOutputs.deleteMany({});
	});

	it("cuts what is too long for a page, says so, and gives it whole on request", async () => {
		const long = "a line of output\n".repeat(20_000);
		const c = await finished([result([{ text: long }])]);
		const body = await listed(await asApp(c));
		const [update] = body.items[0].updates;
		expect(update.tool.truncated).toBe(true);
		expect(update.tool.result.outputs[0].text.length).toBeLessThan(17_000);
		expect(JSON.stringify(body).length).toBeLessThan(40_000);

		const res = await toolUpdates(c, c.headers);
		expect(res.status).toBe(200);
		const [full] = (await res.json()).updates;
		expect(full.tool.truncated).toBeUndefined();
		expect(full.tool.result.outputs[0].text).toBe(long);

		const other = await createTestUser();
		expect((await toolUpdates(c, { cookie: other.cookie })).status).toBe(404);
		expect((await toolUpdates(c, {})).status).toBe(401);
		await grant(c.user._id);
		await grant(other.user._id);
		const mine = await signIn(c.user._id);
		const theirs = await signIn(other.user._id);
		const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
		expect((await toolUpdates(c, bearer(mine.accessToken))).status).toBe(200);
		expect((await toolUpdates(c, bearer(theirs.accessToken))).status).toBe(404);
	});
});
