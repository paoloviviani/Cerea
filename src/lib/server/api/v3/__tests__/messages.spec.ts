/**
 * A chat's messages and a reply's stream (ADR 0169, section 7), through the real request hook. The
 * turns are written as a running turn writes them: the same fold into the message, the same log.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

import { listMessagesEndpoint } from "#lib/api/v3/messages.ts";
import { streamEvents } from "#lib/api/v3/events.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import {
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
const { onAppGrantLost } = await import("#lib/server/appSignIn/ended.ts");
const { takeStream } = await import("../streamLimit.ts");
const list = await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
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

/** A turn's producer: each update is folded into the message and logged as its own event. */
async function producer(c: Awaited<ReturnType<typeof chat>>, generationId = crypto.randomUUID()) {
	const message = c.answer;
	const initialContent = message.content;
	const writer = await createGenerationWriter({
		generationId,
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
				expect(await collections.generationEvents.countDocuments({ messageId: message.id })).toBe(
					writer.currentSeq()
				)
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
			else if (event === "partEnd") {
				Object.assign(part(), { complete: body.complete });
				if (body.edits) part().edits = body.edits;
			} else if (event === "end") state.status = body.status as string;
			else if (event !== "events_expired") upsert(body);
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
		const body = await listed(c);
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
		const question = (await listed(c)).items[1];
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

describe("GET a reply's events", () => {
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
		for (let i = 0; i < 24; i++) held.push(takeStream(c.user._id.toString(), undefined));
		const res = await getEvents(c.id, "a", c.headers);
		expect(res.status).toBe(429);
		expect((await res.json()).code).toBe("rate_limited");
		held.forEach((release) => release?.());
		expect((await getEvents(c.id, "a", c.headers)).status).toBe(200);
		const apps = Array.from({ length: 9 }, () => takeStream("other", "one-app"));
		expect(apps.at(-1)).toBeNull();
		apps.forEach((release) => release?.());
	});
});

describe("who may read", () => {
	const grant = (id: ObjectId) =>
		saveGrant(id, {
			access_token: `gateway-${id}`,
			refresh_token: "idp-refresh",
			expires_at: Math.floor(Date.now() / 1000) + 3600,
			claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
		});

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
		const off = onAppGrantLost(tokens.signInId, lost, 20);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(lost).not.toHaveBeenCalled();
		await newGrantGeneration(c.user._id);
		await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
		off();
	});
});
