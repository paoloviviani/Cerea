/**
 * The queue of work handed to sub-chats, end to end on the server: the real claim, identity, turn
 * pipeline and endings over MongoDB. Only the model is scripted.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { call, conversationOf } = await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { turnAwaitingInput } = await import("#lib/server/generation/turnState.ts");
const { deleteConversation } = await import("#lib/server/conversation/manage.ts");
const { usageLimits } = await import("#lib/server/usageLimits.ts");
const { appSessionId } = await import("#lib/server/appSignIn/sessionId.ts");
const { writeOwnerKey } = await import("#lib/server/identity/personKey.ts");
const { createSubChat } = await import("./index.ts");
const { queueRun, runSubChatPass } = await import("./runner.ts");
const { settleSubChat } = await import("./settle.ts");
const { stopRuns } = await import("./stop.ts");
const { runResult, SUB_CHAT_RESULT_CHARS } = await import("./result.ts");
const waiting =
	await import("../../../routes/api/v3/conversations/[id]/waiting-messages/+server.ts");

const MODEL = "test-org/test-model";
type User = Awaited<ReturnType<typeof createTestUser>>;

const answers = (text = "An answer") =>
	async function* (): AsyncIterable<MessageUpdate> {
		yield { type: MessageUpdateType.Stream, token: text };
		yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
	};

const releases: (() => void)[] = [];
/** Runs that wait to be let go or aborted. */
function gate() {
	let release: () => void = () => {};
	const open = new Promise<void>((resolve) => (release = resolve));
	releases.push(release);
	model.script = async function* (ctx) {
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (ctx.abortController.signal.aborted) return abort();
			ctx.abortController.signal.addEventListener("abort", abort);
			void open.then(resolve);
		});
		yield { type: MessageUpdateType.FinalAnswer, text: "Released", interrupted: false };
	};
	return release;
}

/** A run that ends asking the user something. */
async function* parks(ctx: TextGenerationContext): AsyncIterable<MessageUpdate> {
	yield { type: MessageUpdateType.Stream, token: "Asking" };
	yield await turnAwaitingInput({
		conversationId: ctx.conv._id,
		messageId: ctx.messageId as string,
		producerId: ctx.generationId as string,
	});
}

let user: User;
let parent: ObjectId;

beforeAll(async () => {
	user = await createTestUser();
}, 30_000);

beforeEach(async () => {
	user = await createTestUser();
	parent = await conversationOf(user, { title: "Parent", model: MODEL });
	model.runs.length = 0;
	model.script = answers();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	delete (usageLimits as { messagesPerMinute?: number } | undefined)?.messagesPerMinute;
	await vi.waitFor(async () => {
		expect(await collections.generations.countDocuments({ status: "running" })).toBe(0);
	});
	await Promise.all(
		[
			collections.subChatRuns,
			collections.waitingMessages,
			collections.chatWakes,
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
		].map((collection) => collection.deleteMany({}))
	);
	await cleanupTestData();
});

const subChat = async (owner = user, under = parent) =>
	(await createSubChat(owner.locals, { parentId: under, title: "Handed off" })).conversationId;

let made = 0;
async function queue(sub: ObjectId, extra: Partial<Parameters<typeof queueRun>[0]> = {}) {
	made += 1;
	const row = await queueRun({
		parentConversationId: parent,
		parentMessageId: "a",
		toolCallId: `call-${made}`,
		toolUuid: `uuid-${made}`,
		subChatId: sub,
		userId: user.user._id,
		sessionId: user.session.sessionId,
		task: `Task ${made}`,
		...extra,
	});
	// Queued in this order, however fast.
	await collections.subChatRuns.updateOne(
		{ _id: row._id },
		{ $set: { createdAt: new Date(Date.now() - 60_000 + made) } }
	);
	return row;
}

async function read(id: ObjectId) {
	const row = await collections.subChatRuns.findOne({ _id: id });
	if (!row) throw new Error("no such row");
	return row;
}
const states = async (ids: ObjectId[]) =>
	Promise.all(ids.map(async (id) => (await read(id)).state));
const messages = async (sub: ObjectId) =>
	(await collections.conversations.findOne({ _id: sub }))?.messages ?? [];
const pass = async (now?: Date) => Promise.all(await runSubChatPass(now));

describe("the sub-chat queue", () => {
	it("runs the task once, under the row's ids, as a chat's words", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		const again = await queueRun({ ...row, task: "Other" });
		expect(again._id).toEqual(row._id);

		await pass();

		expect(model.runs).toHaveLength(1);
		const [, task, reply] = await messages(sub);
		expect(task).toMatchObject({ id: row.messageId, content: row.task, origin: "chat" });
		expect(reply).toMatchObject({ id: row.replyId, content: "An answer" });
		expect(model.runs[0].locals?.scheduledRun).toEqual({
			permissionMode: "allow",
			parkApprovals: true,
			turnKind: "chat",
		});
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "finished" });
		expect((await read(row._id)).leaseUntil).toBeUndefined();
		await pass();
		expect(model.runs).toHaveLength(1);
	});

	it("follows the parent's unattended rule", async () => {
		await queue(await subChat(), { unattended: { permissionMode: "ask" } });
		await pass();
		expect(model.runs[0].locals?.scheduledRun).toEqual({
			permissionMode: "ask",
			turnKind: "chat",
		});
	});

	it("starts six of a user's at once, oldest first, and holds up nobody else", async () => {
		const release = gate();
		const subs = [];
		for (let i = 0; i < 8; i++) subs.push(await subChat());
		const rows = [];
		for (const sub of subs) rows.push(await queue(sub));
		const other = await createTestUser();
		const theirs = await conversationOf(other, { model: MODEL });
		const theirRow = await queue(await subChat(other, theirs), {
			parentConversationId: theirs,
			userId: other.user._id,
			sessionId: other.session.sessionId,
		});

		const turns = await runSubChatPass();

		expect(turns).toHaveLength(7);
		expect(await states(rows.map((row) => row._id))).toEqual([
			...Array(6).fill("running"),
			"queued",
			"queued",
		]);
		expect((await read(theirRow._id)).state).toBe("running");
		expect(await runSubChatPass()).toHaveLength(0);

		release();
		await Promise.all(turns);
		model.script = answers();
		await pass();
		expect(await states(rows.map((row) => row._id))).toEqual(Array(8).fill("ended"));
	});

	it("never starts more than six with two passes racing", async () => {
		const release = gate();
		const rows = [];
		for (let i = 0; i < 10; i++) rows.push(await queue(await subChat()));

		const turns = (await Promise.all([runSubChatPass(), runSubChatPass()])).flat();
		turns.push(...(await runSubChatPass()));

		const running = (await states(rows.map((row) => row._id))).filter((s) => s === "running");
		expect(running.length).toBe(6);
		expect(turns).toHaveLength(6);
		release();
		await Promise.all(turns);
		expect(new Set(model.runs.map((run) => run.conv._id.toString())).size).toBe(model.runs.length);
	});

	it("keeps a follow-up queued until the sub-chat's work has ended", async () => {
		const release = gate();
		const sub = await subChat();
		const first = await queue(sub);
		const second = await queue(sub);

		const turns = await runSubChatPass();
		expect(await states([first._id, second._id])).toEqual(["running", "queued"]);
		expect(await runSubChatPass()).toHaveLength(0);

		release();
		await Promise.all(turns);
		model.script = answers("Followed up");
		await pass();
		expect(await states([first._id, second._id])).toEqual(["ended", "ended"]);
		expect((await runResult(await read(first._id))).text).toBe("Released");
		expect((await runResult(await read(second._id))).text).toBe("Followed up");
	});

	it("frees the place of a sub-chat parked on a card, without ending it", async () => {
		model.script = parks;
		const rows = [];
		for (let i = 0; i < 7; i++) rows.push(await queue(await subChat()));

		await pass();
		await pass();

		expect(model.runs).toHaveLength(7);
		expect(await states(rows.map((row) => row._id))).toEqual(Array(7).fill("running"));
		expect((await runResult(await read(rows[0]._id))).state).toBe("running");
	});

	it("does not end while a wake of the sub-chat is queued", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		await collections.chatWakes.insertOne({
			_id: new ObjectId(),
			conversationId: sub,
			userId: user.user._id,
			sessions: [],
			state: "queued",
		} as never);
		// The follow-up of a working sub-chat waits, so the row is claimed by hand.
		await collections.subChatRuns.updateOne(
			{ _id: row._id },
			{ $set: { state: "running", storedAt: new Date() } }
		);

		await settleSubChat(sub);
		expect((await read(row._id)).state).toBe("running");

		await collections.chatWakes.deleteMany({});
		await settleSubChat(sub);
		expect((await read(row._id)).state).toBe("ended");
	});

	it("is extended by a message of the user's in the sub-chat", async () => {
		const release = gate();
		const sub = await subChat();
		const row = await queue(sub);
		const turns = await runSubChatPass();
		await vi.waitFor(() => expect(model.runs).toHaveLength(1));
		const added = await call(waiting.POST as RequestHandler, user, {
			params: { id: sub.toString() },
			body: { messageId: crypto.randomUUID(), waitsFor: row.replyId, text: "And this" },
		});
		expect(added.status).toBeLessThan(300);

		model.script = answers("The user's answer");
		release();
		await Promise.all(turns);

		await vi.waitFor(async () => expect((await read(row._id)).state).toBe("ended"));
		expect((await runResult(await read(row._id))).text).toBe("The user's answer");
	});

	it("sends once after a restart, whether or not the task had been stored", async () => {
		const dead = { state: "running" as const, leaseUntil: new Date(0), attempts: 1 };
		const unsent = await queue(await subChat());
		await collections.subChatRuns.updateOne({ _id: unsent._id }, { $set: dead });
		const sub = await subChat();
		const sent = await queue(sub);
		await collections.subChatRuns.updateOne({ _id: sent._id }, { $set: dead });
		const [root] = await messages(sub);
		const old = { createdAt: new Date(0), updatedAt: new Date(0) };
		await collections.conversations.updateOne({ _id: sub }, {
			$push: {
				messages: {
					$each: [
						{ ...old, id: sent.messageId, from: "user", content: "x", children: [sent.replyId] },
						{ ...old, id: sent.replyId, from: "assistant", content: "", children: [] },
					],
				},
			},
		} as never);
		await collections.conversations.updateOne({ _id: sub, "messages.id": root.id }, {
			$push: { "messages.$.children": sent.messageId },
		} as never);

		await pass();

		expect(model.runs).toHaveLength(1);
		expect(await read(unsent._id)).toMatchObject({ state: "ended", outcome: "finished" });
		expect(await read(sent._id)).toMatchObject({ state: "ended", outcome: "interrupted" });
		expect(await messages(sub)).toHaveLength(3);
	});

	it("fails the row when the sign-in is gone", async () => {
		const row = await queue(await subChat(), {
			userId: await writeOwnerKey(user.user._id),
			sessionId: appSessionId(new ObjectId()),
		});
		await pass();
		expect(model.runs).toHaveLength(0);
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "failed" });
		expect((await read(row._id)).error).toMatch(/sign in/i);
	});

	it("puts a rate-limited row back and tries again", async () => {
		(usageLimits as { messagesPerMinute?: number }).messagesPerMinute = 1;
		await collections.messageEvents.insertOne({
			type: "message",
			userId: await writeOwnerKey(user.user._id),
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
			ip: "elsewhere",
		});
		const row = await queue(await subChat());

		await pass();

		expect(await read(row._id)).toMatchObject({ state: "queued", attempts: 0, deferrals: 1 });
		await collections.messageEvents.deleteMany({});
		await pass();
		expect(model.runs).toHaveLength(0);
		await pass(new Date(Date.now() + 120_000));
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "finished" });
	});

	it("stops what a reply handed off", async () => {
		gate();
		const sub = await subChat();
		const running = await queue(sub);
		const queued = await queue(sub);
		const elsewhere = await queue(await subChat(), { parentMessageId: "other" });
		const turns = await runSubChatPass();

		await stopRuns({ parentConversationId: parent, parentMessageId: "a" });

		expect(await read(running._id)).toMatchObject({ state: "ended", outcome: "stopped" });
		expect(await read(queued._id)).toMatchObject({ state: "ended", outcome: "stopped" });
		expect((await read(elsewhere._id)).state).toBe("running");
		await stopRuns({ parentConversationId: parent });
		await Promise.all(turns);
		expect((await messages(sub)).at(-1)?.interrupted).toBe(true);
		expect((await runResult(await read(queued._id))).text).toBe("");
	});

	it.each(["parent", "sub-chat"])("goes with the %s", async (which) => {
		const sub = await subChat();
		await queue(sub);
		await deleteConversation(user.locals, which === "parent" ? parent : sub);
		expect(await collections.subChatRuns.countDocuments()).toBe(0);
	});

	it("gives the answer without its thinking, cut, with the files by name and id", async () => {
		const { THINK_OPEN, THINK_CLOSE } = await import("#lib/utils/thinkTags.ts");
		const long = "a".repeat(SUB_CHAT_RESULT_CHARS + 5);
		model.script = async function* () {
			yield { type: MessageUpdateType.File, name: "out.csv", sha: "abc", mime: "text/csv" };
			yield {
				type: MessageUpdateType.FinalAnswer,
				text: `${THINK_OPEN}hm${THINK_CLOSE}${long}`,
				interrupted: false,
			};
		};
		const row = await queue(await subChat());
		await pass();

		const result = await runResult(await read(row._id));
		expect(result).toMatchObject({
			state: "finished",
			files: [{ name: "out.csv", id: "abc" }],
		});
		expect(result.text).toBe(`${"a".repeat(SUB_CHAT_RESULT_CHARS)}…`);
	});

	it("says why a reply failed", async () => {
		model.script = async function* () {
			yield { type: MessageUpdateType.Stream, token: "half" };
			throw new Error("the model fell over");
		};
		const row = await queue(await subChat());
		await pass();
		const result = await runResult(await read(row._id));
		expect(result.state).toBe("failed");
		expect(result.error).toBe("the model fell over");
	});
});
