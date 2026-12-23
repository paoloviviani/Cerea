/**
 * Sending, stopping and waking (ADR 0169, section 7), through the real request hook and MongoDB.
 * Only the model is scripted: the checks, the storing, the run and its log are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";

const model = vi.hoisted(() => ({
	/** Every run's context, in order. */
	runs: [] as TextGenerationContext[],
	script: undefined as unknown as (ctx: TextGenerationContext) => AsyncIterable<MessageUpdate>,
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: (ctx: TextGenerationContext) => {
		model.runs.push(ctx);
		return model.script(ctx);
	},
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { call, appToken, eventReader } = await import("./apiHarness.ts");
const { sendHooks, sendMessage, sendWait } = await import("../send.ts");
const { AbortRegistry } = await import("#lib/server/abortRegistry.ts");
const { usageLimits } = await import("#lib/server/usageLimits.ts");
const { createUpload, appendToUpload } = await import("#lib/server/uploads/userUploads.ts");
const { deleteConversationStorage } = await import("#lib/server/conversationStorage.ts");
const { turnRunning } = await import("#lib/server/generation/turnState.ts");

const messages =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
const stop =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/stop/+server.ts");
const wake =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/wake/+server.ts");
const events =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/events/+server.ts");
const webWake = await import("../../../../../routes/conversation/[id]/wake/+server.ts");
const { deleteConversation, deleteChatMessage } =
	await import("#lib/server/conversation/manage.ts");
const webStop = await import("../../../../../routes/conversation/[id]/stop-generating/+server.ts");
const web = await import("../../../../../routes/conversation/[id]/+server.ts");

const MODEL = "test-org/test-model";
type User = Awaited<ReturnType<typeof createTestUser>>;
type Body = Record<string, unknown>;

/** A run that answers at once. */
const answers = (text = "An answer") =>
	async function* (): AsyncIterable<MessageUpdate> {
		yield { type: MessageUpdateType.Stream, token: text };
		yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
	};

/** A run that says something, then waits to be let go or aborted. */
function gated(tokens: string[] = []) {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => (release = resolve));
	const script = async function* (ctx: TextGenerationContext): AsyncIterable<MessageUpdate> {
		for (const token of tokens) {
			yield { type: MessageUpdateType.Stream, token };
			// Past the writer's flush, so each token is its own event.
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (ctx.abortController.signal.aborted) return abort();
			ctx.abortController.signal.addEventListener("abort", abort);
			void gate.then(resolve);
		});
		yield { type: MessageUpdateType.FinalAnswer, text: tokens.join("") + "!", interrupted: false };
	};
	return { script, release };
}

const uuid = () => crypto.randomUUID();

let owner: User;
const releases: (() => void)[] = [];

beforeEach(async () => {
	owner = await createTestUser();
	model.runs.length = 0;
	model.script = answers();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	// The runs go on after their request: let them end before the next spec.
	await vi.waitFor(async () =>
		expect(await collections.generations.countDocuments({ status: "running" })).toBeLessThanOrEqual(
			hung
		)
	);
	hung = 0;
	sendHooks.reached = async () => {};
	sendWait.ms = 5_000;
	vi.restoreAllMocks();
	await Promise.all(
		[
			collections.messageSendClaims,
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
			collections.parkedCalls,
			collections.mcpElicitations,
			collections.transferTickets,
			collections.transferChunks,
		].map((collection) => collection.deleteMany({}))
	);
	await cleanupTestData();
});

/** Runs a spec left "running" on purpose: a simulated crash. */
let hung = 0;

async function chat(user: User = owner, extra: object = {}) {
	const _id = new ObjectId();
	const root = uuid();
	await collections.conversations.insertOne({
		_id,
		userId: user.user._id,
		title: "Chat",
		model: MODEL,
		rootMessageId: root,
		messages: [
			{
				id: root,
				from: "system",
				content: "",
				ancestors: [],
				children: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		],
		createdAt: new Date(),
		updatedAt: new Date(),
		...extra,
	} as never);
	return { id: _id.toString(), _id, root };
}

const newSend = (extra: Body = {}) => ({
	mode: "send",
	messageId: uuid(),
	replyId: uuid(),
	text: "Hello",
	...extra,
});

const send = (id: string, body: Body, as: Parameters<typeof call>[1] = owner) =>
	call(messages.POST as RequestHandler, as, { params: { id }, body });

const stopReply = (
	id: string,
	messageId: string,
	body: Body = {},
	as: Parameters<typeof call>[1] = owner
) => call(stop.POST as RequestHandler, as, { params: { id, messageId }, body });

async function conversation(id: string) {
	const found = await collections.conversations.findOne({ _id: new ObjectId(id) });
	if (!found) throw new Error("no such chat");
	return found;
}
async function messageOf(id: string, messageId: string) {
	const found = (await conversation(id)).messages.find((message) => message.id === messageId);
	if (!found) throw new Error("no such message");
	return found;
}

const turnStatus = async (messageId: string) =>
	(await collections.turnStates.findOne({ messageId }))?.status;

const ended = (messageId: string, status = "done") =>
	vi.waitFor(async () => {
		expect(await turnStatus(messageId)).toBe(status);
		expect(await collections.generations.countDocuments({ messageId, status: "running" })).toBe(0);
	});

/** One user message and one reply, one run, whatever was repeated. */
async function onePair(id: string, body: { messageId: string; replyId: string }) {
	const conv = await conversation(id);
	const ids = conv.messages.map((message) => message.id);
	expect(ids.filter((m) => m === body.messageId)).toHaveLength(1);
	expect(ids.filter((m) => m === body.replyId)).toHaveLength(1);
	expect(conv.messages).toHaveLength(3);
	expect(await collections.generations.countDocuments({ messageId: body.replyId })).toBe(1);
	expect(await collections.turnStates.countDocuments({ messageId: body.replyId })).toBe(1);
}

async function upload(user: User, content: string) {
	const bytes = Buffer.from(content);
	const { id } = await createUpload(user.user._id, {
		name: "a.txt",
		type: "text/plain",
		size: bytes.length,
		metadata: "",
	});
	await appendToUpload(user.user._id, id, 0, new Blob([bytes]).stream(), bytes.length);
	return id;
}

describe("sending", () => {
	it("answers 202 once the messages, the run, its state and its log are stored", async () => {
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		const { id, root } = await chat();
		const body = newSend({ parentId: root, abilities: ["python", "telepathy"] });

		const res = await send(id, body);

		expect(res.status, JSON.stringify(res.body)).toBe(202);
		expect(res.body).toEqual({ messageId: body.messageId, replyId: body.replyId, eventNumber: 0 });
		const reply = await messageOf(id, body.replyId);
		expect(reply.ancestors).toEqual([root, body.messageId]);
		expect(reply.clientAbilities).toEqual(["python"]);
		expect((await messageOf(id, body.messageId)).origin).toBe("typed");
		expect(await collections.generations.findOne({ messageId: body.replyId })).toMatchObject({
			status: "running",
			generationId: reply.generationId,
		});
		expect(await turnStatus(body.replyId)).toBe("running");
		expect(
			(await collections.generationEvents.findOne({ messageId: body.replyId }))?.event
		).toMatchObject({ type: "turnState", state: "running" });
		await vi.waitFor(() => expect(model.runs).toHaveLength(1));
		expect(model.runs[0].clientAbilities).toEqual(["python"]);
		// A client that follows at once, from the number it was given, finds the reply.
		const stream = await call(events.GET as RequestHandler, owner, {
			params: { id, messageId: body.replyId },
			query: `after=${res.body.eventNumber}`,
		});
		const reader = eventReader(stream.res);
		expect(await reader.next()).toMatchObject({ event: "partReset" });

		gate.release();
		let next = await reader.next();
		while (next !== "closed" && next.event !== "end") next = await reader.next();
		expect(next).toMatchObject({ event: "end", data: { status: "done" } });
		await ended(body.replyId);
		expect((await messageOf(id, body.replyId)).content).toBe("!");
	});

	it("marks a reply of a client that says nothing as able to run nothing", async () => {
		const { id } = await chat();
		const body = newSend();

		expect((await send(id, body)).status).toBe(202);

		await ended(body.replyId);
		expect((await messageOf(id, body.replyId))?.clientAbilities).toEqual([]);
		expect(model.runs[0].clientAbilities).toEqual([]);
	});

	it("marks the web's replies as able to run python", async () => {
		const { id, _id, root } = await chat();
		const form = new FormData();
		form.set("data", JSON.stringify({ inputs: "hi", id: root }));

		const response = await web.POST({
			request: new Request(`http://localhost/conversation/${_id}`, { method: "POST", body: form }),
			locals: owner.locals,
			params: { id },
			getClientAddress: () => "127.0.0.1",
		} as never);
		const reader = (response.body as ReadableStream).getReader();
		while (!(await reader.read()).done);

		expect((await conversation(id)).messages.at(-1)?.clientAbilities).toEqual(["python"]);
		expect(model.runs[0].clientAbilities).toEqual(["python"]);
	});

	it("is the user's alone, and an app's token acts as the user", async () => {
		const stranger = await createTestUser();
		const { id } = await chat();

		expect((await send(id, newSend(), stranger)).status).toBe(404);
		expect((await send(id, newSend(), await appToken(stranger))).status).toBe(404);
		expect((await send(id, newSend(), "signedOut")).status).toBe(401);
		expect((await conversation(id)).messages).toHaveLength(1);
		expect(await collections.messageSendClaims.countDocuments()).toBe(0);

		const body = newSend();
		expect((await send(id, body, await appToken(owner))).status).toBe(202);
		await ended(body.replyId);
		expect(model.runs[0].locals?.isAdmin).toBe(false);
	});

	it("needs a parent except in an empty chat, and only one the chat has", async () => {
		const { id } = await chat();
		const first = newSend();
		expect((await send(id, first)).status).toBe(202);
		await ended(first.replyId);

		const none = await send(id, newSend());
		expect(none.body.code).toBe("invalid_request");
		expect(none.body.fields).toEqual(["body.parentId"]);
		const unknown = await send(id, newSend({ parentId: uuid() }));
		expect([unknown.status, unknown.body.code]).toEqual([404, "message_not_found"]);
		expect((await conversation(id)).messages).toHaveLength(3);
		expect(await collections.messageSendClaims.countDocuments()).toBe(1);
	});

	it.each([
		["an id that is no v4 UUID", { replyId: "r" }],
		[
			"the same id twice",
			{
				messageId: "8a5f0e4e-7a1d-4a2e-9a59-0d3a2f9a1b11",
				replyId: "8a5f0e4e-7a1d-4a2e-9a59-0d3a2f9a1b11",
			},
		],
		["no text and no file", { text: "" }],
		["a target on a send", { targetId: "x" }],
		["text on a retry", { mode: "retry", messageId: undefined, targetId: "x" }],
		["an edit with no text", { mode: "edit", targetId: "x", text: undefined }],
	])("refuses %s", async (_name, extra) => {
		const { id } = await chat();

		const res = await send(id, newSend(extra), await appToken(owner));

		expect([res.status, res.body.code]).toEqual([400, "invalid_request"]);
		expect(await collections.messageSendClaims.countDocuments()).toBe(0);
	});

	it("edits a user's message and asks a reply again, as branches, also while it runs", async () => {
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		const { id, root } = await chat();
		const first = newSend({ text: "one" });
		await send(id, first);

		const edit = {
			mode: "edit",
			targetId: first.messageId,
			messageId: uuid(),
			replyId: uuid(),
			text: "two",
		};
		expect((await send(id, edit)).body).toMatchObject({ messageId: edit.messageId });
		const retry = { mode: "retry", targetId: first.replyId, replyId: uuid() };
		expect((await send(id, retry)).body).toEqual({
			messageId: first.messageId,
			replyId: retry.replyId,
			eventNumber: 0,
		});

		expect((await messageOf(id, edit.messageId)).ancestors).toEqual([root]);
		expect((await messageOf(id, edit.messageId)).content).toBe("two");
		expect((await messageOf(id, retry.replyId)).ancestors).toEqual([root, first.messageId]);
		await vi.waitFor(() => expect(model.runs).toHaveLength(3));
		const retried = model.runs.find((run) => run.messageId === retry.replyId);
		expect(retried?.messages.map((message) => message.id)).toEqual([root, first.messageId]);
	});

	it("refuses to go on from a reply that is running, waiting or asking", async () => {
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		const { id, _id, root } = await chat();
		const app = await appToken(owner);
		const first = newSend();
		await send(id, first, app);

		const running = await send(id, newSend({ parentId: first.replyId }), app);
		expect([running.status, running.body.code]).toEqual([409, "reply_running"]);
		// Another branch from the same parent is fine.
		expect((await send(id, newSend({ parentId: root }), app)).status).toBe(202);
		gate.release();
		await ended(first.replyId);
		for (const status of ["waiting", "awaiting_input"] as const) {
			await collections.turnStates.updateOne(
				{ conversationId: _id, messageId: first.replyId },
				{ $set: { status } }
			);
			expect((await send(id, newSend({ parentId: first.replyId }), app)).body.code).toBe(
				"reply_running"
			);
		}
		await collections.turnStates.updateOne(
			{ messageId: first.replyId },
			{ $set: { status: "done" } }
		);
		expect((await send(id, newSend({ parentId: first.replyId }), app)).status).toBe(202);
	});

	it("takes the web's send under a reply that runs, waits or asks, as the web always did", async () => {
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		const { id, _id } = await chat();
		const first = newSend();
		await send(id, first);

		expect((await send(id, newSend({ parentId: first.replyId }))).status).toBe(202);
		gate.release();
		await ended(first.replyId);
		await collections.turnStates.updateOne(
			{ conversationId: _id, messageId: first.replyId },
			{ $set: { status: "awaiting_input" } }
		);
		expect((await send(id, newSend({ parentId: first.replyId }))).status).toBe(202);
	});

	it("takes the web's send of nothing but the empty files it left out", async () => {
		const { id } = await chat();
		const body = newSend({ text: undefined });

		expect((await send(id, body)).status).toBe(202);
		await ended(body.replyId);
		expect((await messageOf(id, body.messageId)).content).toBe("");
	});

	it("names a model that is gone apart from a reply that is gone", async () => {
		const { id } = await chat(owner, { model: "test-org/gone" });

		const res = await send(id, newSend());

		expect([res.status, res.body.code]).toEqual([410, "model_gone"]);
		expect(res.body.detail).toBe("Model not available anymore");
	});

	it("lets two sends at once on one parent both become branches", async () => {
		const { id, root } = await chat();
		const both = [newSend({ parentId: root }), newSend({ parentId: root })];

		const res = await Promise.all(both.map((body) => send(id, body)));

		expect(res.map((r) => r.status)).toEqual([202, 202]);
		await Promise.all(both.map((body) => ended(body.replyId)));
		expect((await messageOf(id, root)).children).toHaveLength(2);
	});

	it("attaches an upload, and a file the chat already has", async () => {
		const { id } = await chat();
		const uploadId = await upload(owner, "file text");
		const first = newSend({ uploads: [uploadId], text: undefined });
		expect((await send(id, first)).status).toBe(202);
		await ended(first.replyId);
		const [file] = (await messageOf(id, first.messageId)).files ?? [];
		expect(file).toMatchObject({ name: "a.txt", type: "hash" });
		const row = await collections.transferTickets.findOne({ userUpload: { $exists: true } });
		expect(row?.userUpload?.claim?.sentAt).toBeInstanceOf(Date);

		const { listConversationFiles } = await import("#lib/server/files/conversationFiles.ts");
		const [listed] = await listConversationFiles({ _id: new ObjectId(id) });
		const ref = { fileId: listed.id, versionId: listed.versions[0].id };
		const second = newSend({ parentId: first.replyId, files: [ref] });
		expect((await send(id, second)).status).toBe(202);
		await ended(second.replyId);
		expect((await messageOf(id, second.messageId)).files).toMatchObject([
			{ name: "a.txt", value: file.value },
		]);

		const unknown = await send(
			id,
			newSend({ parentId: second.replyId, files: [{ ...ref, versionId: `ver_${"a".repeat(32)}` }] })
		);
		expect(unknown.status).toBe(404);
	});

	it("attaches a file the assistant made", async () => {
		const { id, _id, root } = await chat();
		const { storeDeliverable } = await import("#lib/server/execution/deliverables.ts");
		const { listConversationFiles } = await import("#lib/server/files/conversationFiles.ts");
		await storeDeliverable({
			conversationId: _id,
			name: "report.txt",
			mime: "text/plain",
			bytes: Buffer.from("made here"),
		});
		const [listed] = await listConversationFiles({ _id });
		const body = newSend({
			parentId: root,
			files: [{ fileId: listed.id, versionId: listed.versions[0].id }],
		});

		const res = await send(id, body);

		expect(res.status, JSON.stringify(res.body)).toBe(202);
		await ended(body.replyId);
		expect((await messageOf(id, body.messageId)).files).toMatchObject([
			{ name: "report.txt", type: "hash" },
		]);
	});

	it.each([
		["messages a minute", { messagesPerMinute: 0 }, 429, "rate_limited"],
		["messages in a chat", { messages: 0 }, 409, "limit_reached"],
		["characters in a message", { messageLength: 2 }, 400, "invalid_request"],
	])("keeps the web's limit on %s", async (_name, limit, status, code) => {
		const { id } = await chat();
		const limits = usageLimits as unknown as Record<string, number>;
		const was = { ...limits };
		// A limit of 0 reads as none.
		for (const [key, value] of Object.entries(limit)) limits[key] = value || 0.5;
		try {
			const res = await send(id, newSend());
			expect([res.status, res.body.code]).toEqual([status, code]);
			expect(await collections.messageSendClaims.countDocuments()).toBe(0);
		} finally {
			for (const key of Object.keys(limit)) limits[key] = was[key];
		}
	});

	it("does not run without its event log", async () => {
		const { id } = await chat();
		vi.spyOn(collections.generationEvents, "insertMany").mockRejectedValue(new Error("no disk"));
		const body = newSend();

		const res = await send(id, body);

		expect(res.status).toBe(500);
		expect(model.runs).toHaveLength(0);
		expect((await conversation(id)).messages).toHaveLength(1);
		vi.restoreAllMocks();
		expect((await send(id, body)).status).toBe(202);
		await ended(body.replyId);
		await onePair(id, body);
	});
});

describe("repeating a send", () => {
	it("answers the same, and refuses other content", async () => {
		const { id } = await chat();
		const body = newSend({ text: "a\r\nb" });
		const first = await send(id, body);
		await ended(body.replyId);

		const again = await send(id, { ...body, text: "a\nb" });
		const other = await send(id, { ...body, text: "something else" });

		expect([again.status, again.body]).toEqual([202, first.body]);
		expect([other.status, other.body.code]).toEqual([409, "send_mismatch"]);
		expect(model.runs).toHaveLength(1);
		await onePair(id, body);
	});

	it("makes one pair and one run of twenty at once", async () => {
		const { id } = await chat();
		const body = newSend();

		const all = await Promise.all(Array.from({ length: 20 }, () => send(id, body)));

		expect(all.map((res) => res.status)).toEqual(Array(20).fill(202));
		expect(new Set(all.map((res) => JSON.stringify(res.body))).size).toBe(1);
		await ended(body.replyId);
		expect(model.runs).toHaveLength(1);
		await onePair(id, body);
	});

	it("tells a repeat to come back while the first is still storing", async () => {
		const { id } = await chat();
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		sendHooks.reached = async (step) => {
			if (step === "stored") await held;
		};
		const body = newSend();
		const first = send(id, body);
		await vi.waitFor(async () => expect((await conversation(id)).messages).toHaveLength(3));
		sendWait.ms = 200;

		const meanwhile = await send(id, body);

		expect([meanwhile.status, meanwhile.body.code]).toEqual([503, "unavailable"]);
		expect(meanwhile.res.headers.get("retry-after")).toBe("5");
		release();
		expect((await first).status).toBe(202);
		await ended(body.replyId);
	});

	const STEPS = [
		"claimed",
		"uploaded",
		"stored",
		"confirmed",
		"generation",
		"running",
		"logged",
	] as const;

	it.each(STEPS)("finishes a send whose process died after '%s'", async (died) => {
		const { id } = await chat();
		const body = newSend({ uploads: [await upload(owner, "file text")] });
		let dead = false;
		sendHooks.reached = async (step) => {
			if (step !== died || dead) return;
			dead = true;
			// Nothing more of this call ever happens.
			await new Promise(() => {});
		};
		void send(id, body);
		await vi.waitFor(() => expect(dead).toBe(true));
		await collections.messageSendClaims.updateMany({}, { $set: { leaseAt: new Date(0) } });
		// The upload's own claim runs out too.
		await collections.transferTickets.updateMany(
			{ "userUpload.claim.file": { $exists: false }, "userUpload.claim": { $exists: true } },
			{ $set: { "userUpload.claim.at": new Date(0) } }
		);

		const res = await send(id, body);

		expect(res.status, JSON.stringify(res.body)).toBe(202);
		await ended(body.replyId);
		await onePair(id, body);
		expect(model.runs).toHaveLength(1);
		expect((await messageOf(id, body.replyId)).content).toBe("An answer");
		expect((await messageOf(id, body.messageId)).files).toHaveLength(1);
		const row = await collections.transferTickets.findOne({ userUpload: { $exists: true } });
		expect(row?.userUpload?.claim?.sentAt).toBeInstanceOf(Date);
	});

	it("answers a repeat of a send whose process died after it was recorded as started", async () => {
		const { id } = await chat();
		const body = newSend();
		let dead = false;
		sendHooks.reached = async (step) => {
			if (step !== "started") return;
			dead = true;
			await new Promise(() => {});
		};
		void send(id, body);
		await vi.waitFor(() => expect(dead).toBe(true));
		hung = 1;

		const res = await send(id, body);

		expect(res.body).toMatchObject({ replyId: body.replyId });
		await onePair(id, body);
	});

	it.each([...STEPS])(
		"leaves nothing that blocks a repeat when it fails after '%s'",
		async (failed) => {
			const { id } = await chat();
			const uploadId = await upload(owner, "file text");
			const body = newSend({ uploads: [uploadId] });
			sendHooks.reached = async (step) => {
				if (step === failed) throw new Error("failed");
			};

			expect((await send(id, body)).status).toBe(500);

			expect((await conversation(id)).messages).toHaveLength(1);
			for (const collection of [
				collections.messageSendClaims,
				collections.generations,
				collections.generationEvents,
				collections.turnStates,
			]) {
				expect(await collection.countDocuments()).toBe(0);
			}
			expect(model.runs).toHaveLength(0);
			sendHooks.reached = async () => {};
			expect((await send(id, body)).status).toBe(202);
			await ended(body.replyId);
			await onePair(id, body);
			expect((await messageOf(id, body.messageId)).files).toHaveLength(1);
		}
	);

	it("refuses the ids once the claim has expired", async () => {
		const { id } = await chat();
		const body = newSend();
		await send(id, body);
		await ended(body.replyId);
		await collections.messageSendClaims.deleteMany({});

		const res = await send(id, body);

		expect([res.status, res.body.code]).toEqual([409, "id_in_use"]);
		await onePair(id, body);
		expect(await collections.messageSendClaims.countDocuments()).toBe(0);
		const indexes = await collections.messageSendClaims.indexes();
		expect(indexes).toContainEqual(
			expect.objectContaining({ key: { createdAt: 1 }, expireAfterSeconds: 30 * 24 * 60 * 60 })
		);
	});

	it("forgets the claims of a deleted chat", async () => {
		const { id, _id } = await chat();
		const body = newSend();
		await send(id, body);
		await ended(body.replyId);

		await deleteConversationStorage(_id);

		expect(await collections.messageSendClaims.countDocuments()).toBe(0);
	});
});

/** Holds the first call that reaches `step`, until it is let go. */
function pause() {
	const held = new Map<string, () => void>();
	const reached = new Set<string>();
	const taken: string[] = [];
	sendHooks.reached = async (step) => {
		const at = taken.indexOf(step);
		if (at < 0) return;
		taken.splice(at, 1);
		await new Promise<void>((resolve) => {
			held.set(`${step}:${reached.size}`, resolve);
			reached.add(`${step}:${reached.size}`);
		});
	};
	return {
		/** The next call to reach `step` stops there. */
		async next(step: string, call: () => ReturnType<typeof send>) {
			const before = reached.size;
			taken.push(step);
			const answer = call();
			await vi.waitFor(() => expect(reached.size).toBe(before + 1));
			const key = [...reached][before];
			return { answer, go: () => held.get(key)?.() };
		},
	};
}

const expireClaim = () =>
	collections.messageSendClaims.updateMany({}, { $set: { leaseAt: new Date(0) } });

const RECORDS = () => [
	collections.messageSendClaims,
	collections.generations,
	collections.generationEvents,
	collections.turnStates,
];

describe("a send that lost its claim and then goes on", () => {
	const PAUSES = [
		"claimed",
		"uploaded",
		"storing",
		"stored",
		"confirmed",
		"generation",
		"running",
		"logged",
	] as const;

	/** One run, its answer saved, and nothing left of the call that was held. */
	async function answeredOnce(id: string, body: ReturnType<typeof newSend>) {
		await ended(body.replyId);
		await onePair(id, body);
		expect(model.runs).toHaveLength(1);
		const reply = await messageOf(id, body.replyId);
		expect(reply.content).toBe("An answer");
		expect(await turnStatus(body.replyId)).toBe("done");
		const events = await collections.generationEvents.find({ messageId: body.replyId }).toArray();
		expect(new Set(events.map((event) => event.generationId))).toEqual(
			new Set([reply.generationId])
		);
		expect((await messageOf(id, body.messageId)).files).toHaveLength(1);
	}

	it.each(PAUSES)("writes nothing more after '%s', and answers the same", async (step) => {
		const { id } = await chat();
		const body = newSend({ uploads: [await upload(owner, "file text")] });
		const held = pause();
		const first = await held.next(step, () => send(id, body));
		await expireClaim();
		// Before its files were taken the first call holds no upload; after, the repeat shares it.
		const second = await send(id, body);
		expect(second.status, JSON.stringify(second.body)).toBe(202);
		await ended(body.replyId);

		first.go();
		const late = await first.answer;

		expect([late.status, late.body]).toEqual([202, second.body]);
		await answeredOnce(id, body);
	});

	it.each(PAUSES)("answers 503 after '%s' while the other is still storing", async (step) => {
		const { id } = await chat();
		const body = newSend({ uploads: [await upload(owner, "file text")] });
		const held = pause();
		const first = await held.next(step, () => send(id, body));
		await expireClaim();
		const second = await held.next("logged", () => send(id, body));

		first.go();
		const late = await first.answer;
		second.go();

		expect([late.status, late.body.code]).toEqual([503, "unavailable"]);
		expect((await second.answer).status).toBe(202);
		await answeredOnce(id, body);
	});

	it("lets the repeat go on with the messages the first call stored meanwhile", async () => {
		const { id } = await chat();
		const body = newSend({ uploads: [await upload(owner, "file text")] });
		const held = pause();
		const first = await held.next("storing", () => send(id, body));
		await expireClaim();
		// The repeat has read the chat without the messages.
		const second = await held.next("storing", () => send(id, body));

		first.go();
		const late = await first.answer;
		second.go();
		const res = await second.answer;

		expect([late.status, late.body.code]).toEqual([503, "unavailable"]);
		expect(res.status, JSON.stringify(res.body)).toBe(202);
		await answeredOnce(id, body);
	});

	it("removes what it stored once the call that took over has given up", async () => {
		const { id } = await chat();
		const body = newSend();
		const held = pause();
		const first = await held.next("storing", () => send(id, body));
		await expireClaim();
		vi.spyOn(collections.generationEvents, "insertMany").mockRejectedValueOnce(
			new Error("no disk")
		);
		expect((await send(id, body)).status).toBe(500);

		first.go();

		expect((await first.answer).status).toBe(503);
		await nothingStored(id);
		expect(model.runs).toHaveLength(0);
	});

	/** Nothing of a send that failed, but the claim left for a repeat to take at once. */
	async function nothingStored(id: string) {
		expect((await conversation(id)).messages).toHaveLength(1);
		const [claims, ...records] = RECORDS();
		for (const collection of records) expect(await collection.countDocuments()).toBe(0);
		expect(await claims.findOne({})).toMatchObject({ holder: "", state: "starting" });
	}

	/** Runs `act` once, just before the failing call lets its claim go, and `after` just after. */
	function whenLetGo(act: () => Promise<void>, after = async () => {}) {
		const claims = collections.messageSendClaims;
		const update = claims.updateOne.bind(claims);
		const spy = vi.spyOn(claims, "updateOne").mockImplementation(async (filter, change, o) => {
			if ((change as { $set?: { holder?: string } }).$set?.holder !== "") {
				return update(filter, change, o);
			}
			spy.mockImplementation(update);
			await act();
			const result = await update(filter, change, o);
			await after();
			return result;
		});
	}

	/** A first call held before it stores, and the one that took over about to fail. */
	async function takenOver(id: string, body: ReturnType<typeof newSend>) {
		const held = pause();
		const first = await held.next("storing", () => send(id, body));
		await expireClaim();
		vi.spyOn(collections.generationEvents, "insertMany").mockRejectedValueOnce(
			new Error("no disk")
		);
		return first;
	}

	it("removes what the first call stored while the one that took over was giving up", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await takenOver(id, body);
		// The first call goes on just before the second lets the claim go: after the second looked
		// for messages, and while its claim still stands.
		const late: Awaited<ReturnType<typeof send>>[] = [];
		whenLetGo(async () => {
			first.go();
			late.push(await first.answer);
		});

		expect((await send(id, body)).status).toBe(500);

		expect(late.map((answer) => answer.status)).toEqual([503]);
		await nothingStored(id);
		// Nothing is left in the way of a repeat.
		expect((await send(id, body)).status).toBe(202);
		await ended(body.replyId);
		await onePair(id, body);
	});

	it("lets a repeat that comes before the second clean-up go on with those messages", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await takenOver(id, body);
		const repeat: Awaited<ReturnType<typeof send>>[] = [];
		whenLetGo(
			async () => {
				first.go();
				await first.answer;
			},
			async () => {
				repeat.push(await send(id, body));
			}
		);

		expect((await send(id, body)).status).toBe(500);

		expect(repeat.map((answer) => answer.status)).toEqual([202]);
		await ended(body.replyId);
		await onePair(id, body);
		expect(model.runs).toHaveLength(1);
	});

	it("recovers on a repeat when the second clean-up fails", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await takenOver(id, body);
		whenLetGo(async () => {
			first.go();
			await first.answer;
			vi.spyOn(collections.conversations, "updateOne").mockRejectedValueOnce(new Error("no disk"));
		});

		expect((await send(id, body)).status).toBe(500);
		expect((await conversation(id)).messages).toHaveLength(3);

		const repeat = await send(id, body);
		expect(repeat.status, JSON.stringify(repeat.body)).toBe(202);
		await ended(body.replyId);
		await onePair(id, body);
		expect(model.runs).toHaveLength(1);
	});

	it("lets a repeat go on with messages stored after the claim was let go", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await takenOver(id, body);
		expect((await send(id, body)).status).toBe(500);
		let stored: () => void = () => {};
		let go: () => void = () => {};
		const reached = new Promise<void>((resolve) => (stored = resolve));
		const held = new Promise<void>((resolve) => (go = resolve));
		sendHooks.reached = async (step) => {
			if (step !== "stored") return;
			sendHooks.reached = async () => {};
			stored();
			await held;
		};
		first.go();
		await reached;

		// The messages are there and no call holds them: the repeat takes them, not a 409.
		const repeat = await send(id, body);
		go();

		expect(repeat.status, JSON.stringify(repeat.body)).toBe(202);
		const late = await first.answer;
		expect([late.status, late.body]).toEqual([202, repeat.body]);
		await ended(body.replyId);
		await onePair(id, body);
		expect(model.runs).toHaveLength(1);
	});

	/** A send that failed after taking over, leaving its claim; the first call still held. */
	async function claimLeft(id: string, body: ReturnType<typeof newSend>) {
		const first = await takenOver(id, body);
		expect((await send(id, body)).status).toBe(500);
		return first;
	}

	it("takes other content under the ids of a send that sent nothing", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await claimLeft(id, body);

		const corrected = await send(id, { ...body, text: "Corrected" });

		expect(corrected.status, JSON.stringify(corrected.body)).toBe(202);
		await ended(body.replyId);
		// The first call goes on: its ids are taken, and what answers them is not its own.
		first.go();
		const late = await first.answer;
		expect([late.status, late.body.code]).toEqual([409, "send_mismatch"]);
		await onePair(id, body);
		expect((await messageOf(id, body.messageId)).content).toBe("Corrected");
		expect(model.runs).toHaveLength(1);
	});

	it("says the ids are in use when the first call's messages are there by then", async () => {
		const { id } = await chat();
		const body = newSend();
		const first = await claimLeft(id, body);
		let stored: () => void = () => {};
		let go: () => void = () => {};
		const reached = new Promise<void>((resolve) => (stored = resolve));
		const held = new Promise<void>((resolve) => (go = resolve));
		sendHooks.reached = async (step) => {
			if (step !== "stored") return;
			sendHooks.reached = async () => {};
			stored();
			await held;
		};
		first.go();
		await reached;

		const corrected = await send(id, { ...body, text: "Corrected" });

		expect([corrected.status, corrected.body.code]).toEqual([409, "id_in_use"]);
		expect(await collections.messageSendClaims.countDocuments()).toBe(0);
		// The first call then removes its own messages, and the ids are free.
		go();
		expect((await first.answer).status).toBe(503);
		expect((await conversation(id)).messages).toHaveLength(1);
		expect((await send(id, { ...body, text: "Corrected" })).status).toBe(202);
		await ended(body.replyId);
		await onePair(id, body);
	});

	it.each(PAUSES)("leaves no record of a chat deleted after '%s'", async (step) => {
		const { id, _id } = await chat();
		const body = newSend({ uploads: [await upload(owner, "file text")] });
		const held = pause();
		const first = await held.next(step, () => send(id, body));
		await deleteConversation(owner.locals, _id);

		first.go();
		const res = await first.answer;

		expect([res.status, res.body.code]).toEqual([404, "not_found"]);
		for (const collection of RECORDS()) expect(await collection.countDocuments()).toBe(0);
		expect(model.runs).toHaveLength(0);
	});

	it("takes the same send whatever changed about the client, and says when its reply is gone", async () => {
		const { id } = await chat();
		const body = newSend({ abilities: ["python"], timezone: "Europe/Rome" });
		const first = await send(id, body);
		await ended(body.replyId);

		const moved = await send(id, {
			...body,
			abilities: [],
			timezone: "Asia/Tokyo",
			location: { latitude: 1, longitude: 2 },
		});
		expect([moved.status, moved.body]).toEqual([202, first.body]);
		expect((await messageOf(id, body.replyId)).clientAbilities).toEqual(["python"]);

		await deleteChatMessage(await conversation(id), body.replyId);
		const gone = await send(id, body);
		expect([gone.status, gone.body.code]).toEqual([410, "gone"]);
		expect(model.runs).toHaveLength(1);
	});

	it("leaves a scheduled run's reply without the browser's abilities", async () => {
		const { id, _id, root } = await chat();
		const form = new FormData();
		form.set("data", JSON.stringify({ inputs: "hi", id: root }));

		const response = await web.POST({
			request: new Request(`http://localhost/conversation/${_id}`, { method: "POST", body: form }),
			locals: { ...owner.locals, scheduledRun: { permissionMode: "allow", turnKind: "wake" } },
			params: { id },
			getClientAddress: () => "127.0.0.1",
		} as never);
		const reader = (response.body as ReadableStream).getReader();
		while (!(await reader.read()).done);

		expect((await conversation(id)).messages.at(-1)?.clientAbilities).toBeUndefined();
		expect(model.runs[0].clientAbilities).toBeUndefined();
	});
});

describe("the web's stop marker", () => {
	async function stoppedBoth(otherRuns: boolean) {
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		const { id, _id } = await chat();
		const body = newSend();
		await send(id, body);
		if (otherRuns) {
			await collections.generations.insertOne({
				_id: new ObjectId(),
				generationId: uuid(),
				conversationId: _id,
				messageId: uuid(),
				status: "running",
			} as never);
			hung = 1;
		}
		await collections.abortedGenerations.updateOne(
			{ conversationId: _id },
			{ $set: { updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
			{ upsert: true }
		);
		await stopReply(id, body.replyId);
		await ended(body.replyId);
		// The marker goes after the turn has ended.
		await new Promise((resolve) => setTimeout(resolve, 300));
		return collections.abortedGenerations.countDocuments({ conversationId: _id });
	}

	it("is taken with a reply's own stop when nothing else is running", async () => {
		expect(await stoppedBoth(false)).toBe(0);
	});

	it("is left to another reply that is running", async () => {
		expect(await stoppedBoth(true)).toBe(1);
		await collections.generations.deleteMany({});
		hung = 0;
	});
});

describe("stopping a reply", () => {
	async function running(tokens: string[] = [], user = owner) {
		const gate = gated(tokens);
		releases.push(gate.release);
		model.script = gate.script;
		const target = await chat(user);
		const body = newSend();
		await send(target.id, body, user);
		return { ...target, ...body, gate };
	}

	it("reaches a reply at once after the 202, before its run has begun", async () => {
		const { id } = await chat();
		const gate = gated();
		releases.push(gate.release);
		model.script = gate.script;
		let free: () => void = () => {};
		const held = new Promise<void>((resolve) => (free = resolve));
		const store = await import("#lib/server/settingsStore.ts");
		const findSettings = store.findSettings;
		vi.spyOn(store, "findSettings").mockImplementation(async (...args) => {
			await held;
			return findSettings(...args);
		});
		const body = newSend();
		// An app: the web's send reads the settings for its language, which are held here.
		await send(id, body, await appToken(owner));

		expect((await stopReply(id, body.replyId)).status).toBe(200);
		free();

		await ended(body.replyId);
		expect(model.runs).toHaveLength(0);
		expect((await messageOf(id, body.replyId)).interrupted).toBe(true);
	});

	it("stops a running reply, cut where the user had seen it, and may be repeated", async () => {
		const { id, replyId } = await running(["Once ", "upon ", "a time"]);
		await vi.waitFor(async () =>
			expect(
				await collections.generationEvents.countDocuments({ "event.type": "stream" })
			).toBeGreaterThanOrEqual(3)
		);
		const first = await collections.generationEvents.findOne(
			{ "event.type": "stream" },
			{ sort: { seq: 1 } }
		);

		const res = await stopReply(id, replyId, { lastEvent: first?.seq });

		expect([res.status, res.body]).toEqual([200, {}]);
		await ended(replyId);
		const reply = await messageOf(id, replyId);
		expect(reply.content).toBe("Once ");
		expect(reply.interrupted).toBe(true);

		const after = await conversation(id);
		expect((await stopReply(id, replyId, { lastEvent: 0 })).status).toBe(200);
		expect(await conversation(id)).toEqual(after);
	});

	it("reaches a reply that runs in another process", async () => {
		const { id, replyId } = await running();
		// The stop's process has its own registry, which knows nothing of the run.
		const here = vi
			.spyOn(AbortRegistry, "getInstance")
			.mockReturnValue(new (AbortRegistry as unknown as { new (): never })());

		expect((await stopReply(id, replyId)).status).toBe(200);
		here.mockRestore();

		await ended(replyId);
		expect((await messageOf(id, replyId)).interrupted).toBe(true);
	});

	it("stops that reply alone, while the web's stop still ends them all", async () => {
		const one = await running();
		const other = newSend({ parentId: one.root });
		await send(one.id, other);

		await stopReply(one.id, one.replyId);
		await ended(one.replyId);
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(await turnStatus(other.replyId)).toBe("running");

		await webStop.POST({
			request: new Request("http://localhost", { method: "POST" }),
			locals: owner.locals,
			params: { id: one.id },
		} as never);
		await ended(other.replyId);
		expect((await messageOf(one.id, other.replyId)).interrupted).toBe(true);
	});

	it("ends a parked reply for that message only", async () => {
		const { id, _id, root } = await chat();
		const bodies = [newSend({ parentId: root }), newSend({ parentId: root })];
		for (const body of bodies) {
			await send(id, body);
			await ended(body.replyId);
			await turnRunning({ conversationId: _id, messageId: body.replyId, producerId: "p" });
			await collections.turnStates.updateOne(
				{ messageId: body.replyId },
				{ $set: { status: "waiting" } }
			);
			await collections.parkedCalls.insertOne(parked(_id, body.replyId));
		}

		expect((await stopReply(id, bodies[0].replyId)).status).toBe(200);

		expect(await turnStatus(bodies[0].replyId)).toBe("failed");
		expect((await messageOf(id, bodies[0].replyId)).interrupted).toBe(true);
		expect(await collections.parkedCalls.findOne({ messageId: bodies[0].replyId })).toMatchObject({
			status: "abandoned",
		});
		expect(await turnStatus(bodies[1].replyId)).toBe("waiting");
		expect(await collections.parkedCalls.findOne({ messageId: bodies[1].replyId })).toMatchObject({
			status: "waiting",
		});
	});

	it("marks a parked reply as stopped only when the reply itself was stopped", async () => {
		const { id, _id, root } = await chat();
		const stopped = async (stopIt: (messageId: string) => Promise<unknown>) => {
			const body = newSend({ parentId: root });
			await send(id, body);
			await ended(body.replyId);
			await collections.turnStates.updateOne(
				{ messageId: body.replyId },
				{ $set: { status: "waiting" } }
			);
			await collections.parkedCalls.insertOne(parked(_id, body.replyId));
			await stopIt(body.replyId);
			expect(await turnStatus(body.replyId)).toBe("failed");
			return (await messageOf(id, body.replyId)).interrupted;
		};

		expect(await stopped((messageId) => stopReply(id, messageId))).toBe(true);
		expect(
			await stopped(async () =>
				webStop.POST({
					request: new Request("http://localhost", { method: "POST" }),
					locals: owner.locals,
					params: { id },
				} as never)
			)
		).not.toBe(true);
	});

	it("is the user's alone, and only for a reply", async () => {
		const stranger = await createTestUser();
		const { id, replyId, messageId } = await running();

		expect((await stopReply(id, replyId, {}, stranger)).status).toBe(404);
		expect((await stopReply(id, replyId, {}, await appToken(stranger))).status).toBe(404);
		expect((await stopReply(id, replyId, {}, "signedOut")).status).toBe(401);
		expect((await stopReply(id, messageId)).status).toBe(404);
		expect((await stopReply(id, uuid())).status).toBe(404);
		expect(await turnStatus(replyId)).toBe("running");
		expect((await stopReply(id, replyId, {}, await appToken(owner))).status).toBe(200);
		await ended(replyId);
	});
});

function parked(conversationId: ObjectId, messageId: string) {
	return {
		_id: new ObjectId(),
		parkedCallId: uuid(),
		conversationId,
		messageId,
		toolCallId: "call",
		toolUuid: "tool",
		kind: "timer" as const,
		status: "waiting" as const,
		resumeAt: new Date(Date.now() + 3_600_000),
		reason: "wait",
		attempts: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}

describe("waking a reply", () => {
	const wakeReply = (id: string, messageId: string, as: Parameters<typeof call>[1] = owner) =>
		call(wake.POST as RequestHandler, as, { params: { id, messageId } });

	it("ends the timer of a waiting reply, which goes on with its abilities", async () => {
		const { id, _id } = await chat();
		const body = newSend({ abilities: ["python"], timezone: "Europe/Rome" });
		await send(id, body);
		await ended(body.replyId);
		await collections.turnStates.updateOne(
			{ messageId: body.replyId },
			{ $set: { status: "waiting" } }
		);
		await collections.parkedCalls.insertOne({
			...parked(_id, body.replyId),
			userId: owner.user._id,
		} as never);

		const res = await wakeReply(id, body.replyId, await appToken(owner));

		expect([res.status, res.body]).toEqual([200, {}]);
		await vi.waitFor(() => expect(model.runs).toHaveLength(2));
		expect(model.runs[1].clientAbilities).toEqual(["python"]);
		expect(model.runs[1].locals?.timezone).toBe("Europe/Rome");
		const listed = await call(messages.GET as RequestHandler, owner, {
			params: { id },
		});
		expect(listed.status).toBe(200);
		expect(JSON.stringify(listed.body)).not.toContain("Europe/Rome");
		await ended(body.replyId);
		await vi.waitFor(async () =>
			expect((await collections.parkedCalls.findOne({}))?.status).toBe("resumed")
		);
	});

	it("does not cut short a wait for code", async () => {
		const { id, _id } = await chat();
		const body = newSend();
		await send(id, body);
		await ended(body.replyId);
		await collections.parkedCalls.insertOne({ ...parked(_id, body.replyId), kind: "code" });

		const res = await wakeReply(id, body.replyId);
		const fromWeb = webWake.POST({
			request: new Request("http://localhost", {
				method: "POST",
				body: JSON.stringify({ messageId: body.replyId }),
			}),
			locals: owner.locals,
			params: { id },
		} as never);

		expect([res.status, res.body.code]).toEqual([409, "no_longer_waiting"]);
		await expect(fromWeb).rejects.toMatchObject({ status: 409 });
		const row = await collections.parkedCalls.findOne({ messageId: body.replyId });
		expect(row?.resumeAt.getTime()).toBeGreaterThan(Date.now());
		expect(row?.wokeEarlyAt).toBeUndefined();
	});

	it("refuses a reply that is not waiting, and another user's", async () => {
		const stranger = await createTestUser();
		const { id } = await chat();
		const body = newSend();
		await send(id, body);
		await ended(body.replyId);

		const res = await wakeReply(id, body.replyId);

		expect([res.status, res.body.code]).toEqual([409, "no_longer_waiting"]);
		expect((await wakeReply(id, body.replyId, stranger)).status).toBe(404);
		expect((await wakeReply(id, body.replyId, "signedOut")).status).toBe(401);
	});
});

describe("a stop that comes before the send is answered", () => {
	it.each(["claimed", "stored"] as const)(
		"is kept from when the send is %s, and the model is not asked",
		async (step) => {
			const { id } = await chat();
			const body = newSend();
			let stopped: Awaited<ReturnType<typeof stopReply>> | undefined;
			sendHooks.reached = async (at) => {
				if (at === step) stopped = await stopReply(id, body.replyId, { lastEvent: 0 });
			};

			expect((await send(id, body)).status).toBe(202);

			expect(stopped?.status).toBe(200);
			await ended(body.replyId);
			expect(model.runs).toHaveLength(0);
			expect((await messageOf(id, body.replyId)).interrupted).toBe(true);
		}
	);

	it("is still a 404 for a reply no send has named, or in another's chat", async () => {
		const { id } = await chat();
		expect((await stopReply(id, uuid())).status).toBe(404);
		const body = newSend();
		let other: number | undefined;
		sendHooks.reached = async (step) => {
			if (step !== "claimed") return;
			other = (await stopReply(id, body.replyId, {}, await createTestUser())).status;
		};

		await send(id, body);
		await ended(body.replyId);

		expect(other).toBe(404);
		expect(model.runs).toHaveLength(1);
	});
});

describe("how many files a message takes", () => {
	it("is 50 for an app", async () => {
		const { id } = await chat();
		const uploads = Array.from({ length: 51 }, () => new ObjectId().toString());

		await expect(
			sendMessage({ ...owner.locals, webSession: false }, "::1", id, newSend({ uploads }) as never)
		).rejects.toMatchObject({ code: "invalid_request" });
	});

	it("is more for the web interface, which sends them and edits the message", async () => {
		const { id, _id } = await chat();
		const uploads: string[] = [];
		for (let i = 0; i < 51; i++) uploads.push(await upload(owner, `file ${i}`));
		const body = newSend({ uploads });

		const sent = await send(id, body);
		expect([sent.status, sent.body.detail]).toEqual([202, undefined]);
		await ended(body.replyId);
		expect((await messageOf(id, body.messageId)).files).toHaveLength(51);

		const { listConversationFiles } = await import("#lib/server/files/conversationFiles.ts");
		const files = (await listConversationFiles({ _id })).flatMap((file) =>
			file.versions.map((version) => ({ fileId: file.id, versionId: version.id }))
		);
		expect(files).toHaveLength(51);
		const edit = newSend({ mode: "edit", targetId: body.messageId, files });
		const res = await send(id, edit);
		expect([res.status, res.body.detail]).toEqual([202, undefined]);
		await ended(edit.replyId);
		expect((await messageOf(id, edit.messageId)).files).toHaveLength(51);
	}, 60000);
});
