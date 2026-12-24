/**
 * Messages sent while a reply runs (ADR 0172), through the real request hook and MongoDB. Only the
 * model is scripted: the waiting, the delivery, the send and its run are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";

const model = vi.hoisted(() => ({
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
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { createUpload, appendToUpload } = await import("#lib/server/uploads/userUploads.ts");
const { deleteConversation, deleteChatMessage } =
	await import("#lib/server/conversation/manage.ts");
const { USER_KEYED_COLLECTIONS } = await import("#lib/server/identity/userKeyedCollections.ts");
const { deliver, sweepWaitingMessages, waitingHooks, hasWaitingMessage } =
	await import("#lib/server/generation/waitingMessages.ts");

const messages =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
const stop =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/stop/+server.ts");
const webStop = await import("../../../../../routes/conversation/[id]/stop-generating/+server.ts");
const waitingList =
	await import("../../../../../routes/api/v3/conversations/[id]/waiting-messages/+server.ts");
const waitingOne =
	await import("../../../../../routes/api/v3/conversations/[id]/waiting-messages/[messageId]/+server.ts");
const content = await import("../../../../../routes/api/v3/uploads/[id]/content/+server.ts");
const events = await import("../../../../../routes/api/v3/events/+server.ts");

const MODEL = "test-org/test-model";
type User = Awaited<ReturnType<typeof createTestUser>>;
type Caller = Parameters<typeof call>[1];
type Body = Record<string, unknown>;

const answers = () =>
	async function* (): AsyncIterable<MessageUpdate> {
		yield { type: MessageUpdateType.Stream, token: "An answer" };
		yield { type: MessageUpdateType.FinalAnswer, text: "An answer", interrupted: false };
	};

/** A run that waits to be let go, to fail, or to be aborted. */
function gated() {
	let release: (failed?: boolean) => void = () => {};
	const gate = new Promise<boolean | undefined>((resolve) => (release = resolve));
	const script = async function* (ctx: TextGenerationContext): AsyncIterable<MessageUpdate> {
		const failed = await new Promise<boolean | undefined>((resolve, reject) => {
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (ctx.abortController.signal.aborted) return abort();
			ctx.abortController.signal.addEventListener("abort", abort);
			void gate.then(resolve);
		});
		if (failed) throw new Error("the model broke");
		yield { type: MessageUpdateType.FinalAnswer, text: "Done", interrupted: false };
	};
	return { script, release };
}

const uuid = () => crypto.randomUUID();

let owner: User;
const releases: (() => void)[] = [];
const claimed = waitingHooks.claimed;

beforeEach(async () => {
	owner = await createTestUser();
	model.runs.length = 0;
	model.script = answers();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	waitingHooks.claimed = claimed;
	// The runs, and what they deliver, go on after their request.
	await collections.waitingMessages.updateMany({ state: "waiting" }, { $set: { state: "held" } });
	await vi.waitFor(async () => {
		expect(await collections.generations.countDocuments({ status: "running" })).toBe(0);
		expect(await collections.waitingMessages.countDocuments({ state: "sending" })).toBe(0);
	});
	await Promise.all(
		[
			collections.waitingMessages,
			collections.messageSendClaims,
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
			collections.parkedCalls,
		].map((collection) => collection.deleteMany({}))
	);
	await cleanupTestData();
});

async function chat() {
	const _id = new ObjectId();
	const root = uuid();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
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
	} as never);
	return { id: _id.toString(), _id, root };
}

const send = (id: string, extra: Body = {}, as: Caller = owner) => {
	const body = { mode: "send", messageId: uuid(), replyId: uuid(), text: "First", ...extra };
	return call(messages.POST as RequestHandler, as, { params: { id }, body }).then((res) => ({
		...res,
		replyId: body.replyId,
	}));
};

const add = (id: string, waitsFor: string, extra: Body = {}, as: Caller = owner) =>
	call(waitingList.POST as RequestHandler, as, {
		params: { id },
		body: { messageId: uuid(), waitsFor, text: "Then this", ...extra },
	});

const list = async (id: string, as: Caller = owner) =>
	(await call(waitingList.GET as RequestHandler, as, { params: { id } })).body.items as {
		id: string;
		state: string;
		waitsFor: string;
	}[];

const withdraw = (id: string, messageId: string, as: Caller = owner) =>
	call(waitingOne.DELETE as RequestHandler, as, { params: { id, messageId } });

const conversation = async (id: string) =>
	(await collections.conversations.findOne({ _id: new ObjectId(id) }))?.messages ?? [];
const userTexts = async (id: string) =>
	(await conversation(id)).filter((m) => m.from === "user").map((m) => m.content);

const over = (messageId: string, status = "done") =>
	vi.waitFor(async () => {
		expect((await collections.turnStates.findOne({ messageId }))?.status).toBe(status);
		expect(await collections.generations.countDocuments({ messageId, status: "running" })).toBe(0);
	});

/** A chat whose first reply runs until released. */
async function running(as: Caller = owner) {
	const gate = gated();
	releases.push(() => gate.release());
	model.script = gate.script;
	const made = await chat();
	const { replyId } = await send(made.id, {}, as);
	await vi.waitFor(() => expect(model.runs).toHaveLength(1));
	model.script = answers();
	return { ...made, replyId, release: gate.release };
}

/** A chat whose first reply is over, and a row as it would be had nobody delivered it. */
async function left(extra: Body = {}) {
	const made = await chat();
	const { replyId } = await send(made.id);
	await over(replyId);
	const now = new Date();
	const id = uuid();
	await collections.waitingMessages.insertOne({
		_id: new ObjectId(),
		conversationId: made._id,
		id,
		userId: owner.user._id,
		sessionId: owner.locals.sessionId,
		waitsFor: replyId,
		state: "waiting",
		fingerprint: "f",
		text: "Then this",
		uploads: [],
		files: [],
		abilities: [],
		createdAt: now,
		updatedAt: now,
		...extra,
	});
	return { ...made, replyId, messageId: id };
}

describe("a message sent while a reply runs", () => {
	it("waits, and goes when the reply ends: consecutive ones as one message, in order", async () => {
		const { id, _id, replyId, release } = await running();

		const one = await add(id, replyId, { text: "One", abilities: ["python"] });
		expect(one.status, JSON.stringify(one.body)).toBe(201);
		expect(one.body.state).toBe("waiting");
		expect((await add(id, replyId, { text: "Two", abilities: ["python"] })).status).toBe(201);
		expect(await list(id)).toHaveLength(2);
		expect(await hasWaitingMessage(_id, replyId)).toBe(true);
		expect(model.runs).toHaveLength(1);

		release();

		await vi.waitFor(async () => expect(await userTexts(id)).toEqual(["First", "One\n\nTwo"]));
		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		const sent = (await conversation(id)).find((m) => m.content === "One\n\nTwo");
		expect(sent?.origin).toBe("typed");
		expect(sent?.ancestors?.at(-1)).toBe(replyId);
		await vi.waitFor(() => expect(model.runs).toHaveLength(2));
		expect(model.runs[1].clientAbilities).toEqual(["python"]);
		expect(model.runs[1].locals?.scheduledRun).toBeFalsy();
	});

	it("is sent once when it is added as the reply ends", async () => {
		const { id, replyId, release } = await running();

		release();
		const added = await add(id, replyId);
		expect(added.status).toBe(201);

		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		expect(await userTexts(id)).toEqual(["First", "Then this"]);
	});

	it("is added once however often it is repeated, and not again after it went", async () => {
		const { id, replyId, release } = await running();
		const messageId = uuid();

		expect((await add(id, replyId, { messageId })).status).toBe(201);
		expect((await add(id, replyId, { messageId })).status).toBe(201);
		expect((await add(id, replyId, { messageId, text: "Other" })).body.code).toBe("send_mismatch");
		expect(await list(id)).toHaveLength(1);
		release();
		await vi.waitFor(async () => expect(await list(id)).toEqual([]));

		expect((await add(id, replyId, { messageId })).body.state).toBe("sent");
		expect(await userTexts(id)).toEqual(["First", "Then this"]);
	});

	it("is withdrawn by exactly one caller", async () => {
		const { id, replyId, release } = await running();
		const { body } = await add(id, replyId);

		const both = await Promise.all([withdraw(id, body.id), withdraw(id, body.id)]);

		expect(both.map((res) => res.status).sort()).toEqual([200, 404]);
		expect(both.find((res) => res.status === 200)?.body.text).toBe("Then this");
		release();
		await over(replyId);
		await sweepWaitingMessages();
		expect(await userTexts(id)).toEqual(["First"]);
	});

	it("is the user's alone, and only for a reply the chat has", async () => {
		const stranger = await createTestUser();
		const { id, replyId } = await running();

		expect((await add(id, replyId, {}, stranger)).status).toBe(404);
		expect((await add(id, uuid())).body.code).toBe("message_not_found");
		expect((await add(id, replyId, { text: "" })).body.code).toBe("invalid_request");
		const { body } = await add(id, replyId);
		expect((await withdraw(id, body.id, stranger)).status).toBe(404);
		expect(await list(id)).toHaveLength(1);
	});

	it("is one of at most ten", async () => {
		const { id, replyId } = await running();
		for (let i = 0; i < 10; i++) expect((await add(id, replyId)).status).toBe(201);

		expect((await add(id, replyId)).body.code).toBe("limit_reached");
		expect(await list(id)).toHaveLength(10);
	});

	it.each([
		[
			"stopped over the API",
			async (id: string, replyId: string) => {
				await call(stop.POST as RequestHandler, owner, {
					params: { id, messageId: replyId },
					body: {},
				});
			},
		],
		[
			"stopped by the conversation's stop",
			async (id: string) => {
				await webStop.POST({ params: { id }, locals: owner.locals } as never);
			},
		],
	])("is held when the reply is %s", async (_name, end) => {
		const { id, replyId } = await running();
		await add(id, replyId);

		await end(id, replyId);

		expect((await list(id))[0].state).toBe("held");
		await vi.waitFor(async () =>
			expect(await collections.generations.countDocuments({ status: "running" })).toBe(0)
		);
		await sweepWaitingMessages();
		expect(await userTexts(id)).toEqual(["First"]);
		expect((await list(id))[0].state).toBe("held");
	});

	it("is held when the reply fails", async () => {
		const { id, replyId, release } = await running();
		await add(id, replyId);

		release(true);

		await vi.waitFor(async () => expect((await list(id))[0].state).toBe("held"));
		expect(await userTexts(id)).toEqual(["First"]);
	});

	it("is held when its send is refused", async () => {
		const { id, _id, replyId, release } = await running();
		await add(id, replyId);
		await collections.conversations.updateOne({ _id }, { $set: { model: "gone/model" } });

		release();

		await vi.waitFor(async () => expect((await list(id))[0].state).toBe("held"));
		expect(await userTexts(id)).toEqual(["First"]);
		expect((await withdraw(id, (await list(id))[0].id)).body.text).toBe("Then this");
	});

	it("waits while the reply is parked", async () => {
		const { id, _id, replyId, messageId } = await left();
		await collections.turnStates.updateOne({ messageId: replyId }, { $set: { status: "waiting" } });
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: uuid(),
			conversationId: _id,
			messageId: replyId,
			toolCallId: "call",
			toolUuid: "tool",
			kind: "timer",
			status: "waiting",
			resumeAt: new Date(Date.now() + 3_600_000),
			reason: "wait",
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		await sweepWaitingMessages();

		expect(await list(id)).toEqual([expect.objectContaining({ id: messageId, state: "waiting" })]);
		expect(model.runs).toHaveLength(1);
	});

	it("is sent once by deliverers that run at once", async () => {
		const { id, _id } = await left();

		await Promise.all([deliver(_id), deliver(_id), sweepWaitingMessages()]);

		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		expect(await userTexts(id)).toEqual(["First", "Then this"]);
		await vi.waitFor(() => expect(model.runs).toHaveLength(2));
	});

	it("is sent with the same ids after a call that died before sending it", async () => {
		const { id, _id, messageId } = await left();
		let chosen: { messageId?: string; replyId?: string } | null = null;
		waitingHooks.claimed = async () => {
			chosen = await collections.waitingMessages.findOne({ id: messageId });
			throw new Error("the process dies here");
		};
		await deliver(_id);
		waitingHooks.claimed = claimed;
		expect((await list(id))[0].state).toBe("sending");
		expect((await withdraw(id, messageId)).body.code).toBe("conflict");
		// Its lease still runs: nobody else sends it.
		await sweepWaitingMessages();
		expect(await userTexts(id)).toEqual(["First"]);

		await collections.waitingMessages.updateMany({}, { $set: { leaseUntil: new Date(0) } });
		await sweepWaitingMessages();

		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		const ids = (await conversation(id)).map((m) => m.id);
		const { messageId: sent, replyId } = chosen as unknown as Record<string, string>;
		expect(ids).toEqual(expect.arrayContaining([sent, replyId]));
		expect(await userTexts(id)).toEqual(["First", "Then this"]);
	});

	it("runs as the user who typed it, not as the scheduled run it waited for", async () => {
		const { id, _id } = await left();

		await deliver(_id, {
			locals: {
				...owner.locals,
				webSession: true,
				scheduledRun: { permissionMode: "allow", turnKind: "schedule" },
				forSchedule: true,
			},
		});

		await vi.waitFor(() => expect(model.runs).toHaveLength(2));
		expect(model.runs[1].locals?.scheduledRun).toBeFalsy();
		expect(model.runs[1].locals?.forSchedule).toBeFalsy();
		expect(model.runs[1].locals?.user?._id.equals(owner.user._id)).toBe(true);
		expect((await conversation(id)).find((m) => m.content === "Then this")?.origin).toBe("typed");
	});

	it("goes as the session that sent it, another session's in the turn after", async () => {
		const app = await appToken(owner);
		const { id, replyId, release } = await running();

		expect((await add(id, replyId, { text: "From the web" })).status).toBe(201);
		expect((await add(id, replyId, { text: "From the app" }, app)).status).toBe(201);
		release();

		await vi.waitFor(async () =>
			expect(await userTexts(id)).toEqual(["First", "From the web", "From the app"])
		);
		await vi.waitFor(() => expect(model.runs).toHaveLength(3));
		expect(model.runs[1].locals?.appSignIn).toBeUndefined();
		expect(model.runs[2].locals?.appSignIn).toBeDefined();
	});

	it("keeps its upload alive until it is sent, and gives its bytes back", async () => {
		const bytes = Buffer.from("the file");
		const upload = await createUpload(owner.user._id, {
			name: "a.txt",
			type: "text/plain",
			size: bytes.length,
			metadata: "",
		});
		await appendToUpload(owner.user._id, upload.id, 0, new Blob([bytes]).stream(), bytes.length);
		const expiry = async () =>
			(
				await collections.transferTickets.findOne({ _id: new ObjectId(upload.id) })
			)?.expiresAt?.getTime();
		const { id, replyId, release } = await running();

		const res = await add(id, replyId, { text: undefined, uploads: [upload.id] });
		expect(res.status, JSON.stringify(res.body)).toBe(201);
		expect(res.body.uploads).toEqual([
			{ id: upload.id, name: "a.txt", type: "text/plain", size: bytes.length },
		]);
		expect(await expiry()).toBeGreaterThan(Date.now() + 86_400_000);
		const read = await testRequest(content.GET as RequestHandler, {
			path: `/api/v3/uploads/${upload.id}/content`,
			method: "GET",
			routeId: "/api/v3/uploads/[id]/content" as RequestEvent["route"]["id"],
			params: { id: upload.id },
			headers: { cookie: owner.cookie },
		});
		expect(await read.text()).toBe("the file");

		release();
		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		const sent = (await conversation(id)).filter((m) => m.from === "user").at(-1);
		expect(sent?.files?.map((file) => file.name)).toEqual(["a.txt"]);
	});

	it("goes with its chat, and with the reply it waits for", async () => {
		const first = await left();
		await deleteConversation(owner.locals, first._id);
		expect(await collections.waitingMessages.countDocuments()).toBe(0);

		const second = await left();
		const found = await collections.conversations.findOne({ _id: second._id });
		await deleteChatMessage(found as NonNullable<typeof found>, second.replyId);
		expect(await collections.waitingMessages.countDocuments()).toBe(0);
	});

	it("moves with a merged account and is erased with its user", async () => {
		const { _id, messageId } = await left();
		const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === "waitingMessages");
		const other = await createTestUser();

		await entry?.merge(owner.user._id, other.user._id);
		expect(await collections.waitingMessages.findOne({ id: messageId })).toMatchObject({
			userId: other.user._id,
		});

		await entry?.erase(other.user._id, { conversationIds: [_id] });
		expect(await collections.waitingMessages.countDocuments()).toBe(0);
	});
});

describe("what the events stream says of waiting messages", () => {
	it("is in the snapshot, and an event as it changes: ids and states only", async () => {
		const { id, replyId } = await running();
		const { body } = await add(id, replyId);
		const stream = await call(events.GET as RequestHandler, owner);
		const reader = eventReader(stream.res);

		expect(await reader.next()).toMatchObject({
			event: "snapshot",
			data: { waiting: [{ conversationId: id, messages: [{ id: body.id, state: "waiting" }] }] },
		});

		await withdraw(id, body.id);
		let next = await reader.next();
		while (next !== "closed" && next.event !== "waiting_messages") next = await reader.next();
		expect(next).toMatchObject({ data: { conversationId: id, messages: [] } });
		await reader.cancel();
	});
});
