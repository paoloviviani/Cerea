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

// Watched, so that a spec can wait out the delivery a run starts as it ends.
vi.mock("#lib/server/generation/waitingMessages.ts", async (original) => {
	const real = await original<typeof import("#lib/server/generation/waitingMessages.ts")>();
	return { ...real, deliver: vi.fn(real.deliver) };
});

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
const { deliver, sweepWaitingMessages, waitingHooks, reserveForReply } =
	await import("#lib/server/generation/waitingMessages.ts");
const channels = await import("#lib/server/bus/channels.ts");
const { APP_SESSION_PREFIX } = await import("#lib/server/appSignIn/sessionId.ts");
const { sendHooks } = await import("#lib/server/api/v3/send.ts");
const { removeUpload, endUploadsOfSignIn } = await import("#lib/server/uploads/endUploads.ts");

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
const planned = waitingHooks.planned;
const reached = sendHooks.reached;

beforeEach(async () => {
	owner = await createTestUser();
	model.runs.length = 0;
	model.script = answers();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	waitingHooks.claimed = claimed;
	waitingHooks.planned = planned;
	sendHooks.reached = reached;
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

const withdraw = (id: string, messageId: string, as: Caller = owner, take?: string) =>
	call(waitingOne.DELETE as RequestHandler, as, {
		params: { id, messageId },
		...(take === undefined ? {} : { query: `take=${take}` }),
	});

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
	// The reply is stored as over before its run looks for what waits: that must not find the row.
	const delivery = vi.mocked(deliver);
	const own = () => delivery.mock.calls.findIndex(([id]) => id.equals(made._id));
	await vi.waitFor(() => expect(own()).toBeGreaterThanOrEqual(0));
	await delivery.mock.results[own()].value;
	return { ...made, replyId, messageId: await row(made._id, replyId, extra) };
}

async function row(conversationId: ObjectId, waitsFor: string, extra: Body = {}) {
	const now = new Date();
	const id = uuid();
	await collections.waitingMessages.insertOne({
		_id: new ObjectId(),
		conversationId,
		id,
		userId: owner.user._id,
		sessionId: owner.locals.sessionId,
		waitsFor,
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
	return id;
}

describe("a message sent while a reply runs", () => {
	it("waits, and goes when the reply ends: consecutive ones as one message, in order", async () => {
		const { id, replyId, release } = await running();

		const one = await add(id, replyId, { text: "One", abilities: ["python"] });
		expect(one.status, JSON.stringify(one.body)).toBe(201);
		expect(one.body.state).toBe("waiting");
		expect((await add(id, replyId, { text: "Two", abilities: ["python"] })).status).toBe(201);
		expect(await list(id)).toHaveLength(2);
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

const upload = async (name: string) => {
	const bytes = Buffer.from("the file");
	const made = await createUpload(owner.user._id, {
		name,
		type: "text/plain",
		size: bytes.length,
		metadata: "",
	});
	await appendToUpload(owner.user._id, made.id, 0, new Blob([bytes]).stream(), bytes.length);
	return made.id;
};

/** A row beside the one `left` made, waiting for the same reply. */
async function another(conversationId: ObjectId, extra: Body = {}) {
	const first = await collections.waitingMessages.findOne({ conversationId });
	if (!first) throw new Error("no first row");
	const id = uuid();
	await collections.waitingMessages.insertOne({
		...first,
		_id: new ObjectId(),
		id,
		createdAt: new Date(first.createdAt.getTime() + 1),
		...extra,
	});
	return id;
}

const park = async (conversationId: ObjectId, messageId: string) => {
	await collections.turnStates.updateOne({ messageId }, { $set: { status: "waiting" } });
	await collections.parkedCalls.insertOne({
		_id: new ObjectId(),
		parkedCallId: uuid(),
		conversationId,
		messageId,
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
};

const stopOverApi = (id: string, messageId: string) =>
	call(stop.POST as RequestHandler, owner, { params: { id, messageId }, body: {} });

const rows = () => collections.waitingMessages.find({}, { sort: { createdAt: 1 } }).toArray();

describe("delivery", () => {
	it("after a run takes the sender's current token, not the one the run started with", async () => {
		const { id, replyId, release } = await running();
		await add(id, replyId);
		await collections.sessions.updateMany(
			{ userId: owner.user._id },
			{ $set: { "oauth.token": { value: "fresh", expiresAt: new Date(Date.now() + 3_600_000) } } }
		);

		release();

		await vi.waitFor(() => expect(model.runs).toHaveLength(2));
		expect(model.runs[1].locals?.token).toBe("fresh");
	});

	it("stops a batch at the size limit of one message", async () => {
		const file = { id: "a".repeat(24), name: "a", type: "text/plain", size: 50 * 1024 * 1024 };
		const { _id } = await left({ uploads: [file] });
		await another(_id);
		waitingHooks.claimed = async () => {
			throw new Error("stop here");
		};

		await deliver(_id);

		expect((await rows()).map((row) => row.state)).toEqual(["sending", "waiting"]);
		await collections.waitingMessages.deleteMany({});
	});

	it("leaves an app's message while a reply above the one it follows is live", async () => {
		await appToken(owner);
		const signIn = await collections.appSignIns.findOne({});
		const { id, _id } = await chat();
		const { replyId } = await send(id);
		await over(replyId);
		// Sent from the web under it, and ended.
		const later = await send(id, { parentId: replyId, text: "Under it" });
		await over(later.replyId);
		await park(_id, replyId);
		await row(_id, replyId, { sessionId: `${APP_SESSION_PREFIX}${signIn?._id}` });

		await deliver(_id);

		expect((await list(id))[0].state).toBe("waiting");
		expect(await userTexts(id)).toEqual(["First", "Under it"]);
	});

	it("is not sent when the reply it follows is stopped after it was chosen", async () => {
		const { id, _id, replyId } = await left();
		waitingHooks.claimed = async () => {
			await stopOverApi(id, replyId);
		};

		await deliver(_id);

		expect((await list(id))[0].state).toBe("held");
		expect(await userTexts(id)).toEqual(["First"]);
	});

	it("has its reply stopped when Stop comes while it is being sent", async () => {
		const { id, _id, replyId } = await left();
		const gate = gated();
		releases.push(() => gate.release());
		model.script = gate.script;
		sendHooks.reached = async (step) => {
			if (step === "stored") await stopOverApi(id, replyId);
		};

		await deliver(_id);

		await vi.waitFor(async () => {
			const reply = (await conversation(id)).at(-1);
			expect(reply?.from).toBe("assistant");
			expect(reply?.interrupted).toBe(true);
		});
	});

	it("looks again once claimed, so that it follows a reply made meanwhile", async () => {
		const { id, _id, replyId } = await left();
		let newer = "";
		waitingHooks.planned = async () => {
			waitingHooks.planned = planned;
			const later = await send(id, { parentId: replyId, text: "Meanwhile" });
			newer = later.replyId;
			await over(newer);
		};

		await deliver(_id);

		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		const sent = (await conversation(id)).find((m) => m.content === "Then this");
		expect(sent?.ancestors?.at(-1)).toBe(newer);
	});

	it("leaves the rows of a batch another call has taken over", async () => {
		const { _id } = await left();
		waitingHooks.claimed = async () => {
			await collections.waitingMessages.updateMany({}, { $set: { holder: "another" } });
		};
		await collections.conversations.updateOne({ _id }, { $set: { model: "gone/model" } });

		await deliver(_id);

		expect((await rows())[0].state).toBe("sending");
		await collections.waitingMessages.deleteMany({});
	});

	it("says why a refused message is held", async () => {
		const { id, _id } = await left();
		await collections.conversations.updateOne({ _id }, { $set: { model: "gone/model" } });

		await deliver(_id);

		expect((await list(id))[0]).toMatchObject({ state: "held", refusal: { code: "model_gone" } });
	});

	it("is finished by the sweeper when no row leads it any more", async () => {
		const stale = {
			state: "sending",
			messageId: uuid(),
			replyId: uuid(),
			holder: "dead",
			leaseUntil: new Date(0),
		};
		const { id, _id } = await left(stale);
		// One whose message did reach the chat.
		const there = (await conversation(id)).find((m) => m.from === "user")?.id;
		await another(_id, { ...stale, messageId: there, replyId: uuid(), text: "Gone already" });

		await sweepWaitingMessages();

		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		expect(await userTexts(id)).toEqual(["First", "Then this"]);
	});
});

describe("what a delivery leaves behind", () => {
	const appRow = async () => {
		await appToken(owner);
		const signIn = await collections.appSignIns.findOne({});
		return { sessionId: `${APP_SESSION_PREFIX}${signIn?._id}` };
	};

	it.each(["the same branch", "another branch"])(
		"sends a web message behind an app's one that has to wait, on %s",
		async (branch) => {
			const app = await appRow();
			const { id, _id, root } = await chat();
			const { replyId } = await send(id);
			await over(replyId);
			const under = await send(id, { parentId: replyId, text: "Under it" });
			await over(under.replyId);
			let other = under.replyId;
			if (branch === "another branch") {
				const beside = await send(id, { parentId: root, text: "Beside it" });
				await over(beside.replyId);
				other = beside.replyId;
			}
			await park(_id, replyId);
			await row(_id, under.replyId, app);
			await row(_id, other, { text: "From the web", createdAt: new Date(Date.now() + 1000) });

			await deliver(_id);

			await vi.waitFor(async () => expect(await userTexts(id)).toContain("From the web"));
			expect(await userTexts(id)).not.toContain("Then this");
		}
	);

	it("holds a batch put back to wait that Stop had marked", async () => {
		const { id, _id } = await left({
			state: "sending",
			messageId: uuid(),
			replyId: uuid(),
			holder: "dead",
			leaseUntil: new Date(0),
			stopped: true,
		});

		await deliver(_id);

		expect((await list(id))[0].state).toBe("held");
		expect(await userTexts(id)).toEqual(["First"]);
	});

	it("calls a batch taken over sent, not held, when its message is in the chat", async () => {
		const made = await left();
		const there = (await conversation(made.id)).find((m) => m.from === "user")?.id;
		await collections.waitingMessages.updateMany(
			{},
			{
				$set: {
					state: "sending",
					leader: true,
					messageId: there,
					replyId: uuid(),
					parentId: made.replyId,
					holder: "dead",
					leaseUntil: new Date(0),
					attempts: 100,
				},
			}
		);

		await deliver(made._id);

		expect((await rows())[0].state).toBe("sent");
	});
});

describe("what a working reply asks before it ends for a message (ADR 0172)", () => {
	const reserve = (_id: ObjectId, replyId: string, extra: Partial<App.Locals> = {}) =>
		reserveForReply(_id, replyId, {
			locals: { ...owner.locals, webSession: true, ...extra },
			ip: "127.0.0.1",
		});

	/** The limits this server has, for the one test. */
	const limit = async (limits: Body) => {
		const { usageLimits } = await import("#lib/server/usageLimits.ts");
		if (!usageLimits) throw new Error("no limits to set");
		const before = { ...usageLimits };
		Object.assign(usageLimits, limits);
		releases.push(() => {
			for (const key of Object.keys(limits)) Reflect.deleteProperty(usageLimits, key);
			Object.assign(usageLimits, before);
		});
	};

	it("says yes for a message that can go, which then cannot be taken back", async () => {
		const { id, _id, replyId } = await running();
		const { body } = await add(id, replyId);

		expect(await reserve(_id, replyId)).toBe(true);

		expect((await withdraw(id, body.id)).body.code).toBe("conflict");
		await stopOverApi(id, replyId);
		expect((await list(id))[0].state).toBe("held");
		expect((await withdraw(id, body.id)).status).toBe(200);
	});

	it("leaves a message to be taken back once a dead run's reservation has lapsed", async () => {
		const { id, _id, replyId } = await running();
		const { body } = await add(id, replyId);
		await reserve(_id, replyId);

		await collections.waitingMessages.updateMany({}, { $set: { reservedUntil: new Date(0) } });

		expect((await withdraw(id, body.id)).status).toBe(200);
	});

	it.each([
		["the minute's messages are used up", { messagesPerMinute: 1 }],
		["the chat is full", { messages: 2 }],
	])("says no when %s", async (_why, limits) => {
		const { id, _id, replyId } = await running();
		await add(id, replyId);
		await limit(limits);

		expect(await reserve(_id, replyId)).toBe(false);
	});

	it("says no for a sender who cannot act", async () => {
		const { id, _id, replyId } = await running();
		await add(id, replyId);
		// An app's sign-in that was revoked.
		await collections.waitingMessages.updateMany(
			{},
			{ $set: { sessionId: `${APP_SESSION_PREFIX}${new ObjectId()}` } }
		);

		expect(await reserve(_id, replyId)).toBe(false);
	});

	it("says no for an app's message while a reply above is live too", async () => {
		await appToken(owner);
		const signIn = await collections.appSignIns.findOne({});
		const { id, _id } = await chat();
		const { replyId } = await send(id);
		await over(replyId);
		const under = await send(id, { parentId: replyId, text: "Under it" });
		await over(under.replyId);
		await park(_id, replyId);
		await row(_id, under.replyId, { sessionId: `${APP_SESSION_PREFIX}${signIn?._id}` });

		expect(await reserve(_id, under.replyId)).toBe(false);
	});

	it("waits for the newer reply of the branch when an older one is named", async () => {
		const { id, _id, replyId } = await left();
		const gate = gated();
		releases.push(() => gate.release());
		model.script = gate.script;
		await deliver(_id);
		const newer = (await conversation(id)).at(-1)?.id as string;
		expect(newer).not.toBe(replyId);

		const { body } = await add(id, replyId);

		expect(body.waitsFor).toBe(newer);
		expect(await reserve(_id, newer)).toBe(true);
	});

	it("marks the message sent under a reply that made way, and only that one", async () => {
		const { id, _id, replyId } = await left();
		await collections.conversations.updateOne(
			{ _id, "messages.id": replyId },
			{ $set: { "messages.$.madeWay": true } }
		);
		await deliver(_id);
		await vi.waitFor(async () => expect(await list(id)).toEqual([]));
		const sent = (await conversation(id)).find((m) => m.content === "Then this");
		expect(sent?.sentWhileWorking).toBe(true);
		const next = (await conversation(id)).at(-1)?.id as string;
		await over(next);

		// A message typed there later did not interrupt anything.
		await send(id, { parentId: replyId, text: "Much later" });
		const typed = (await conversation(id)).find((m) => m.content === "Much later");
		expect(typed?.sentWhileWorking).toBeUndefined();
		// An edit stands where the first version did.
		await send(id, { mode: "edit", parentId: undefined, targetId: sent?.id, text: "Reworded" });
		const edited = (await conversation(id)).find((m) => m.content === "Reworded");
		expect(edited?.sentWhileWorking).toBe(true);
	});
});

describe("Stop on a reply that has just ended", () => {
	it("holds what still waits for it", async () => {
		const { id, replyId } = await left();

		await stopOverApi(id, replyId);

		expect((await list(id))[0].state).toBe("held");
	});
});

describe("an upload a message waits with", () => {
	it("cannot be removed, but goes with the app sign-in that made it", async () => {
		const uploadId = await upload("a.txt");
		const { id, replyId } = await running();
		await add(id, replyId, { uploads: [uploadId] });
		const signInId = new ObjectId();
		const where = { _id: new ObjectId(uploadId) };
		const row = await collections.transferTickets.findOne(where);
		if (!row) throw new Error("no upload");

		expect(await removeUpload(row)).toBe(false);
		await collections.transferTickets.updateOne(where, {
			$set: { "userUpload.appSignInId": signInId.toString() },
		});
		await endUploadsOfSignIn(signInId);

		expect(await collections.transferTickets.countDocuments(where)).toBe(0);
	});
});

/** A finished upload of the owner's. */
async function textUpload() {
	const bytes = Buffer.from("the file");
	const made = await createUpload(owner.user._id, {
		name: "a.txt",
		type: "text/plain",
		size: bytes.length,
		metadata: "",
	});
	await appendToUpload(owner.user._id, made.id, 0, new Blob([bytes]).stream(), bytes.length);
	return made.id;
}

const ticket = (id: string) => collections.transferTickets.findOne({ _id: new ObjectId(id) });
const stored = (messageId: string) => collections.waitingMessages.findOne({ id: messageId });

describe("a withdrawal that is repeated", () => {
	it("answers the same content to the same take, releases only what the first left, and rings nobody", async () => {
		const uploadId = await textUpload();
		const { id, replyId } = await running();
		const { body } = await add(id, replyId, { uploads: [uploadId], dictated: true });
		const take = uuid();
		const kept = (await ticket(uploadId))?.userUpload?.keptFor;
		expect(kept).toBeDefined();

		const first = await withdraw(id, body.id, owner, take);
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		// As a crash between the withdrawal and the release would leave it.
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(uploadId) },
			{
				$set: {
					"userUpload.keptFor": kept,
					expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
				},
			}
		);
		const ring = vi.spyOn(channels, "ringLive");

		const again = await withdraw(id, body.id, owner, take);

		expect(again.status).toBe(200);
		expect(again.body).toEqual(first.body);
		expect(again.body).toMatchObject({ text: "Then this", dictated: true });
		expect(again.body.uploads).toHaveLength(1);
		const released = await ticket(uploadId);
		expect(released?.userUpload?.keptFor).toBeUndefined();
		expect(released?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect((await withdraw(id, body.id, owner, take)).status).toBe(200);
		expect((await ticket(uploadId))?.expiresAt).toEqual(released?.expiresAt);
		expect(ring).not.toHaveBeenCalled();
		ring.mockRestore();
		expect(await list(id)).toEqual([]);
	});

	it("gives nothing to another take, or to none", async () => {
		const { id, replyId } = await running();
		const { body } = await add(id, replyId);
		await withdraw(id, body.id, owner, uuid());

		expect((await withdraw(id, body.id, owner, uuid())).body.code).toBe("not_found");
		expect((await withdraw(id, body.id)).body.code).toBe("not_found");
	});

	it("cannot be repeated without a take, and keeps no content then", async () => {
		const { id, replyId } = await running();
		const { body } = await add(id, replyId);

		expect((await withdraw(id, body.id)).status).toBe(200);

		expect((await withdraw(id, body.id, owner, uuid())).status).toBe(404);
		const kept = await stored(body.id);
		expect(kept?.text).toBeUndefined();
		expect(kept?.keptUntil).toBeUndefined();
	});

	it.each(["x", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"])("refuses the take %s", async (take) => {
		const { id, replyId } = await running();
		const { body } = await add(id, replyId);

		expect((await withdraw(id, body.id, owner, take)).body.code).toBe("invalid_request");
		expect(await list(id)).toHaveLength(1);
	});

	it("ends after ten minutes, and the sweep removes the content", async () => {
		const uploadId = await textUpload();
		const { id, replyId } = await running();
		const { body } = await add(id, replyId, {
			uploads: [uploadId],
			dictated: true,
			location: { latitude: 1, longitude: 2 },
		});
		const take = uuid();
		const before = Date.now();
		await withdraw(id, body.id, owner, take);
		const kept = await stored(body.id);
		expect(kept).toMatchObject({ text: "Then this", take, dictated: true });
		expect(kept?.location).toBeUndefined();
		expect(kept?.keptUntil?.getTime()).toBeGreaterThanOrEqual(before + 600_000);
		expect(kept?.keptUntil?.getTime()).toBeLessThanOrEqual(Date.now() + 600_000);

		await sweepWaitingMessages();
		expect((await stored(body.id))?.text).toBe("Then this");

		await collections.waitingMessages.updateOne(
			{ id: body.id },
			{ $set: { keptUntil: new Date(Date.now() - 1) } }
		);
		// Not swept yet, and expired all the same.
		expect((await withdraw(id, body.id, owner, take)).body.code).toBe("not_found");

		await sweepWaitingMessages();
		const swept = await stored(body.id);
		expect(swept?.state).toBe("withdrawn");
		expect(swept?.doneAt).toBeInstanceOf(Date);
		for (const field of ["text", "files", "uploads", "dictated", "take", "keptUntil"]) {
			expect(swept).not.toHaveProperty(field);
		}
		expect((await withdraw(id, body.id, owner, take)).status).toBe(404);
	});

	it("has one winner among callers with their own takes", async () => {
		const { id, replyId } = await running();
		const { body } = await add(id, replyId);
		const takes = [uuid(), uuid()];

		const both = await Promise.all(takes.map((take) => withdraw(id, body.id, owner, take)));

		expect(both.map((res) => res.status).sort()).toEqual([200, 404]);
		const winner = both.findIndex((res) => res.status === 200);
		expect((await withdraw(id, body.id, owner, takes[winner])).body.text).toBe("Then this");
		expect((await withdraw(id, body.id, owner, takes[1 - winner])).status).toBe(404);
	});
});

describe("a withdrawal that arrives before its message", () => {
	it.each([true, false])("stops the add that follows it (take: %s)", async (withTake) => {
		const { id, replyId, release } = await running();
		const messageId = uuid();

		const res = await withdraw(id, messageId, owner, withTake ? uuid() : undefined);
		expect(res.body.code).toBe("not_found");

		expect(await stored(messageId)).toMatchObject({
			state: "withdrawn",
			userId: owner.user._id,
			sessionId: owner.locals.sessionId,
		});
		expect((await stored(messageId))?.doneAt).toBeInstanceOf(Date);
		expect((await stored(messageId))?.text).toBeUndefined();
		expect((await add(id, replyId, { messageId })).body.code).toBe("gone");
		expect((await add(id, replyId, { messageId, text: "Other" })).body.code).toBe("gone");
		expect(await list(id)).toEqual([]);
		release();
		await over(replyId);
		await sweepWaitingMessages();
		expect(await userTexts(id)).toEqual(["First"]);
	});

	it("stops an add already on its way, and releases what it had kept", async () => {
		const uploadId = await textUpload();
		const { id, replyId } = await running();
		const messageId = uuid();
		const insert = collections.waitingMessages.insertOne.bind(collections.waitingMessages);
		const spy = vi.spyOn(collections.waitingMessages, "insertOne");
		spy.mockImplementationOnce(async (doc) => {
			expect((await ticket(uploadId))?.userUpload?.keptFor).toBeDefined();
			expect((await withdraw(id, messageId)).status).toBe(404);
			return insert(doc);
		});

		const res = await add(id, replyId, { messageId, uploads: [uploadId] });
		spy.mockRestore();

		expect(res.body.code).toBe("gone");
		expect((await ticket(uploadId))?.userUpload?.keptFor).toBeUndefined();
		expect(await list(id)).toEqual([]);
	});

	it("takes the message that landed while it was looking", async () => {
		const { id, replyId } = await running();
		const messageId = uuid();
		const insert = collections.waitingMessages.insertOne.bind(collections.waitingMessages);
		const spy = vi.spyOn(collections.waitingMessages, "insertOne");
		spy.mockImplementationOnce(async (marker) => {
			expect((await add(id, replyId, { messageId })).status).toBe(201);
			return insert(marker);
		});

		const res = await withdraw(id, messageId, owner, uuid());
		spy.mockRestore();

		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body.text).toBe("Then this");
		expect(await list(id)).toEqual([]);
	});

	it("leaves no marker for an id that is not a version 4 UUID, or in another's chat", async () => {
		const stranger = await createTestUser();
		const { id } = await chat();

		expect((await withdraw(id, "nothing")).body.code).toBe("not_found");
		expect((await withdraw(id, uuid(), stranger)).body.code).toBe("not_found");

		expect(await collections.waitingMessages.countDocuments()).toBe(0);
	});
});
