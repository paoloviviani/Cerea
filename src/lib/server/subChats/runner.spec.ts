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

const flags = vi.hoisted(() => ({
	codeAgents: true,
	schedules: true,
	unreachable: false,
	/** Runs between the runner's last look and the turn it starts. */
	beforeDrive: undefined as undefined | ((input: { parentMessageId?: string }) => Promise<void>),
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => flags.codeAgents,
}));
vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => flags.schedules,
}));
vi.mock("#lib/server/turnModel.ts", async (original) => {
	const real = await original<typeof import("#lib/server/turnModel.ts")>();
	return {
		...real,
		turnModelFor: (...args: Parameters<typeof real.turnModelFor>) =>
			flags.unreachable ? Promise.resolve(real.UNREACHABLE) : real.turnModelFor(...args),
	};
});
vi.mock("#lib/server/schedules/chatTurn.ts", async (original) => {
	const real = await original<typeof import("#lib/server/schedules/chatTurn.ts")>();
	return {
		...real,
		driveTurn: async (input: Parameters<typeof real.driveTurn>[0]) => {
			await flags.beforeDrive?.(input);
			return real.driveTurn(input);
		},
	};
});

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
const { keepAsOwnChat } = await import("./index.ts");
const { agentFeedStates, closeAgentFeed, openAgentFeed } =
	await import("#lib/server/code/agentFeed.ts");
const { chatRunConfig, driveTurn, releaseTurnSlot, takeTurnSlot } =
	await import("#lib/server/schedules/chatTurn.ts");
const { sweepParkedCalls } = await import("#lib/server/generation/parkedSweeper.ts");
const { turnWaiting } = await import("#lib/server/generation/turnState.ts");
const { heldSignIn } = await import("#lib/server/code/stepUp.ts");
const { m } = await import("#lib/paraglide/messages.js");
const computers: string[] = [];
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
	Object.assign(flags, {
		codeAgents: true,
		schedules: true,
		unreachable: false,
		beforeDrive: undefined,
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const deviceId of computers.splice(0)) closeAgentFeed(deviceId);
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
			collections.agentSessionChats,
			collections.backgroundTasks,
			collections.parkedCalls,
			collections.settings,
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

const HOUR = 3_600_000;
const later = (ms: number) => new Date(Date.now() + ms);
const writing = (conversationId: ObjectId) =>
	collections.generations.countDocuments({ conversationId, status: "running" });

/** An agent session the sub-chat started, as `chatWake.ts` remembers it. */
async function session(sub: ObjectId, extra: Record<string, unknown> = {}) {
	const deviceId = `device-${new ObjectId().toString()}`;
	await collections.agentSessionChats.insertOne({
		_id: new ObjectId(),
		userId: user.user._id,
		deviceId,
		sessionId: "s1",
		conversationId: sub,
		startedIn: sub,
		workspaceId: "w",
		title: "A session",
		machine: "box",
		workspace: "repo",
		createdAt: new Date(),
		updatedAt: new Date(Date.now() - 2 * 60_000),
		...extra,
	} as never);
	return deviceId;
}

/** Puts the computer on the link, its session idle or waiting for the user. */
async function connect(deviceId: string, state: "idle" | "waiting_approval") {
	computers.push(deviceId);
	const asks =
		state === "idle"
			? []
			: [{ sessionId: "s1", rootId: "s1", workspaceId: "w", request: { id: "ask-1" } }];
	const sessionList = vi.fn(async () => ({
		sessions: [{ id: "s1", status: "idle", workspaceId: "w", title: "A session" }],
		complete: true,
	}));
	const permissionsPending = vi.fn(async () => ({ permissions: asks, questions: [] }));
	openAgentFeed(deviceId, user.user._id, { sessionList, permissionsPending } as never);
	await vi.waitFor(() => {
		expect(permissionsPending).toHaveBeenCalled();
		expect(agentFeedStates(deviceId).get("s1")).toBe(state === "idle" ? undefined : state);
	});
}

const wake = (sub: ObjectId, state: "queued" | "running" = "queued") =>
	collections.chatWakes.insertOne({
		_id: new ObjectId(),
		userId: user.user._id,
		conversationId: sub,
		state,
		dueAt: later(HOUR),
		sessions: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);

/** A row that ran, `during` happening while its reply was being written. */
async function ran(sub: ObjectId, during: () => Promise<unknown>) {
	const release = gate();
	const row = await queue(sub);
	const turns = await runSubChatPass();
	await during();
	release();
	await Promise.all(turns);
	model.script = answers();
	return row;
}

/** A row that ran and that a wake keeps open. */
async function openRow(sub: ObjectId) {
	const row = await ran(sub, () => wake(sub));
	expect((await read(row._id)).state).toBe("running");
	return row;
}

describe("agent sessions of a sub-chat, on what is on record", () => {
	it("keeps the row open while a session's computer is offline, up to a limit", async () => {
		const sub = await subChat();
		const row = await ran(sub, () => session(sub));
		await settleSubChat(sub, later(5 * HOUR));
		expect((await read(row._id)).state).toBe("running");

		await settleSubChat(sub, later(7 * HOUR));
		const ended = await read(row._id);
		expect(ended).toMatchObject({ state: "ended", outcome: "finished" });
		expect((await runResult(ended)).text).toMatch(/Released[^]*was not read/);
	});

	it("keeps the row open while a session waits for the user", async () => {
		const sub = await subChat();
		const row = await ran(sub, async () =>
			connect(await session(sub, { answered: true }), "waiting_approval")
		);
		await settleSubChat(sub, later(7 * HOUR));
		expect((await read(row._id)).state).toBe("running");
	});

	it("trusts a connected computer that says idle only after a moment", async () => {
		const sub = await subChat();
		const row = await ran(sub, async () => connect(await session(sub), "idle"));
		expect((await read(row._id)).state).toBe("running");
		await settleSubChat(sub, later(60_000));
		const ended = await read(row._id);
		expect(ended.state).toBe("ended");
		expect((await runResult(ended)).text).toBe("Released");
	});

	it("does not wait for a session whose end was told, or stopped, or that cannot wake", async () => {
		for (const extra of [{ answered: true }, { stopped: true }, {}]) {
			const sub = await subChat();
			flags.codeAgents = Object.keys(extra).length > 0;
			const row = await ran(sub, () => session(sub, extra));
			expect((await read(row._id)).state).toBe("ended");
		}
	});

	it("reads in the order work moves, so what moves meanwhile is seen", async () => {
		const sub = await subChat();
		const row = await ran(sub, () => session(sub));
		let moved = false;
		const rows = collections.agentSessionChats;
		const find = rows.find.bind(rows);
		vi.spyOn(rows, "find").mockImplementation(((...args: Parameters<typeof find>) => {
			const cursor = find(...args);
			return {
				toArray: async () => {
					// The session ends and its wake is queued.
					if (!moved) {
						moved = true;
						await rows.deleteMany({});
						await wake(sub);
					}
					return cursor.toArray();
				},
			};
		}) as never);
		await settleSubChat(sub);
		expect((await read(row._id)).state).toBe("running");
	});

	it("does not load the whole chat to see whether it is at work", async () => {
		const sub = await subChat();
		await openRow(sub);
		const found = vi.spyOn(collections.conversations, "findOne");
		await collections.chatWakes.deleteMany({});
		await settleSubChat(sub);
		const whole = found.mock.calls.filter(
			([filter, options]) =>
				String((filter as { _id?: ObjectId })._id) === String(sub) &&
				(!options?.projection || options.projection.messages === 1)
		);
		expect(whole).toEqual([]);
	});

	it("ignores a queued wake that cannot run", async () => {
		const sub = await subChat();
		const row = await openRow(sub);
		flags.schedules = false;
		await settleSubChat(sub);
		expect((await read(row._id)).state).toBe("ended");
	});
});

describe("starting, when something changes meanwhile", () => {
	it("closes a run whose start hook fails", async () => {
		const sub = await subChat();
		const { ended } = await driveTurn({
			user: user.locals.user,
			token: undefined,
			sessionId: user.session.sessionId,
			conversationId: sub,
			parentMessageId: (await messages(sub)).at(-1)?.id,
			text: "A task",
			timezone: "UTC",
			scheduledRun: { permissionMode: "allow", turnKind: "chat" },
			begun: async () => {
				throw new Error("the hook failed");
			},
		});
		await ended;
		expect(await writing(sub)).toBe(0);
	});

	it("puts the row back when the sub-chat got busy since it was looked at", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		const rows = collections.subChatRuns;
		const claim = rows.findOneAndUpdate.bind(rows);
		let once = true;
		vi.spyOn(rows, "findOneAndUpdate").mockImplementation((async (
			...args: Parameters<typeof claim>
		) => {
			const result = await claim(...args);
			// A reply starts in the sub-chat just after its row was picked and claimed.
			if (once) {
				once = false;
				await collections.generations.insertOne({
					_id: new ObjectId(),
					generationId: "other",
					conversationId: sub,
					messageId: "other",
					status: "running",
					seq: 0,
					startedAt: new Date(),
					lastHeartbeatAt: new Date(),
					updatedAt: new Date(),
				} as never);
			}
			return result;
		}) as never);
		await pass();
		await collections.generations.deleteMany({});
		expect(await read(row._id)).toMatchObject({ state: "queued", attempts: 0 });
		expect(await messages(sub)).toHaveLength(1);
	});

	it("puts the row back when the reply it would follow has gone", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		flags.beforeDrive = async (input) => {
			input.parentMessageId = "00000000-0000-4000-8000-000000000000";
		};
		await pass();
		expect((await read(row._id)).state).toBe("queued");
	});

	it("releases its turn slot when a start throws", async () => {
		const limit = chatRunConfig.maxConcurrent;
		chatRunConfig.maxConcurrent = 1;
		await queue(await subChat());
		const rows = collections.subChatRuns;
		const claim = rows.findOneAndUpdate.bind(rows);
		const find = rows.find.bind(rows);
		let claimed = false;
		vi.spyOn(rows, "findOneAndUpdate").mockImplementation((async (
			...args: Parameters<typeof claim>
		) => {
			const result = await claim(...args);
			claimed = true;
			return result;
		}) as never);
		vi.spyOn(rows, "find").mockImplementation(((...args: Parameters<typeof find>) => {
			if (claimed) {
				claimed = false;
				throw new Error("the database is away");
			}
			return find(...args);
		}) as never);
		try {
			await pass().catch(() => {});
			expect(takeTurnSlot()).toBe(true);
			releaseTurnSlot();
		} finally {
			chatRunConfig.maxConcurrent = limit;
		}
	});

	it("keeps the lease while the turn runs when noting the send fails", async () => {
		const release = gate();
		const sub = await subChat();
		const row = await queue(sub);
		const rows = collections.subChatRuns;
		const update = rows.updateOne.bind(rows);
		vi.spyOn(rows, "updateOne").mockImplementation((async (...args: Parameters<typeof update>) => {
			if ((args[1] as { $set?: { storedAt?: Date } }).$set?.storedAt) {
				throw new Error("the database is away");
			}
			return update(...args);
		}) as never);
		const turns = await runSubChatPass();
		expect((await read(row._id)).leaseUntil).toBeDefined();
		release();
		await Promise.all(turns);
	});

	it("stops the reply of a row stopped while it was starting", async () => {
		gate();
		const sub = await subChat();
		const row = await queue(sub);
		flags.beforeDrive = async () => stopRuns({ parentConversationId: parent });
		await pass();
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "stopped" });
		// The run is gated: it ends only by being stopped.
		await vi.waitFor(async () => expect(await writing(sub)).toBe(0));
	});

	it("tries again while the model cannot be checked, then says so", async () => {
		await collections.settings.insertOne({ userId: user.user._id, locale: "it" } as never);
		const sub = await subChat();
		const row = await queue(sub);
		flags.unreachable = true;
		await pass();
		expect(await read(row._id)).toMatchObject({ state: "queued", tokenWaits: 1, attempts: 0 });
		expect(await messages(sub)).toHaveLength(1);

		await collections.subChatRuns.updateOne(
			{ _id: row._id },
			{ $set: { tokenWaits: 15 }, $unset: { retryAt: "" } }
		);
		await pass();
		expect(await read(row._id)).toMatchObject({
			state: "ended",
			outcome: "failed",
			error: m["chat.errors.resume_model_check_failed"]({}, { locale: "it" }),
		});
	});

	it("says a refusal in the owner's language", async () => {
		await collections.settings.insertOne({ userId: user.user._id, locale: "it" } as never);
		const sub = await subChat();
		await collections.conversations.updateOne({ _id: sub }, { $set: { model: "gone/model" } });
		const row = await queue(sub);
		await pass();
		expect((await read(row._id)).error).toBe(
			m["chat.errors.resume_model_gone"]({}, { locale: "it" })
		);
	});
});

describe("stopping", () => {
	it("catches a row that goes back to the queue while it is being stopped", async () => {
		const row = await queue(await subChat());
		const rows = collections.subChatRuns;
		await rows.updateOne(
			{ _id: row._id },
			{ $set: { state: "running", leaseOwner: "x", leaseUntil: later(HOUR) } }
		);
		const update = rows.updateOne.bind(rows);
		const back = () =>
			update({ _id: row._id, state: "running" }, { $set: { state: "queued" } }).then(() => {});
		for (const name of ["updateOne", "findOneAndUpdate"] as const) {
			const real = rows[name].bind(rows) as (...args: unknown[]) => Promise<unknown>;
			vi.spyOn(rows, name).mockImplementationOnce((async (...args: unknown[]) => {
				const result = await real(...args);
				await back();
				return result;
			}) as never);
		}
		await stopRuns({ parentConversationId: parent });
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "stopped" });
	});

	it("keeps the sub-chat stopped: what waits, its sessions, tasks and wakes", async () => {
		const sub = await subChat();
		await openRow(sub);
		await wake(sub, "running");
		await session(sub);
		await collections.waitingMessages.insertOne({
			_id: new ObjectId(),
			conversationId: sub,
			userId: user.user._id,
			state: "waiting",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.backgroundTasks.insertOne({
			_id: new ObjectId(),
			userId: user.user._id,
			conversationId: sub,
			state: "running",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		await stopRuns({ parentConversationId: parent });

		expect((await collections.waitingMessages.findOne({}))?.state).toBe("held");
		expect((await collections.agentSessionChats.findOne({}))?.stopped).toBe(true);
		expect((await collections.backgroundTasks.findOne({}))?.state).toBe("cancelled");
		expect(await collections.chatWakes.countDocuments({})).toBe(0);
	});

	it("ends the rows of a sub-chat kept as the user's own, whose reply goes on", async () => {
		const release = gate();
		const sub = await subChat();
		const running = await queue(sub);
		const queued = await queue(sub);
		const turns = await runSubChatPass();

		await keepAsOwnChat(user.locals, sub);

		expect(await read(running._id)).toMatchObject({ state: "ended" });
		expect(await read(queued._id)).toMatchObject({ state: "ended", outcome: "stopped" });
		await stopRuns({ parentConversationId: parent });
		release();
		await Promise.all(turns);
		expect((await messages(sub)).at(-1)?.content).toBe("Released");
	});

	it("lets the reply go on when the chat is kept while it is starting", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		flags.beforeDrive = async () => keepAsOwnChat(user.locals, sub);
		await pass();
		expect(await read(row._id)).toMatchObject({ state: "ended", released: true });
		expect((await messages(sub)).at(-1)?.content).toBe("An answer");
	});

	it("leaves the reply of a chat that no longer has that parent", async () => {
		const release = gate();
		const sub = await subChat();
		await queue(sub);
		const turns = await runSubChatPass();
		await collections.conversations.updateOne(
			{ _id: sub },
			{ $unset: { parentConversationId: "" } }
		);
		await stopRuns({ parentConversationId: parent });
		release();
		await Promise.all(turns);
		expect((await messages(sub)).at(-1)?.content).toBe("Released");
	});
});

describe("an ended row", () => {
	it("keeps its result when the chat goes on", async () => {
		const sub = await subChat();
		const row = await queue(sub);
		await pass();
		const reply = (await messages(sub)).at(-1);
		await collections.conversations.updateOne({ _id: sub, "messages.id": row.replyId }, {
			$push: { "messages.$.children": "next" },
		} as never);
		await collections.conversations.updateOne({ _id: sub }, {
			$push: {
				messages: {
					$each: [
						{
							id: "next",
							from: "user",
							content: "more",
							origin: "typed",
							ancestors: [...(reply?.ancestors ?? []), row.replyId],
							children: ["last"],
						},
						{
							id: "last",
							from: "assistant",
							content: "A later answer",
							ancestors: [...(reply?.ancestors ?? []), row.replyId, "next"],
							children: [],
						},
					],
				},
			},
		} as never);
		expect((await runResult(await read(row._id))).text).toBe("An answer");
	});

	it("is judged by the reply's own state once the run records have expired", async () => {
		const sub = await subChat();
		const row = await openRow(sub);
		await Promise.all([
			collections.chatWakes.deleteMany({}),
			collections.generations.deleteMany({}),
			collections.turnStates.deleteMany({}),
		]);
		// Long after the reply was stored, as records that expired would be.
		await settleSubChat(sub, later(HOUR));
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "finished" });
		expect((await runResult(await read(row._id))).text).toBe("Released");
	});

	it("is not made of a row whose chats are gone: the row is deleted", async () => {
		const sub = await subChat();
		await openRow(sub);
		await collections.conversations.deleteOne({ _id: sub });
		await settleSubChat(sub);
		expect(await collections.subChatRuns.countDocuments({})).toBe(0);
	});

	it("is not queued under a parent that has gone", async () => {
		const sub = await subChat();
		await collections.conversations.deleteOne({ _id: parent });
		await expect(queue(sub)).rejects.toMatchObject({ status: 404 });
		expect(await collections.subChatRuns.countDocuments({})).toBe(0);
	});
});

describe("other ways through", () => {
	it("ends the row of a run that parked and was resumed", async () => {
		const sub = await subChat();
		model.script = async function* (ctx) {
			const key = {
				conversationId: ctx.conv._id,
				messageId: ctx.messageId as string,
				producerId: ctx.generationId as string,
			};
			await collections.parkedCalls.insertOne({
				_id: new ObjectId(),
				parkedCallId: "timer-1",
				conversationId: key.conversationId,
				messageId: key.messageId,
				toolCallId: "call-1",
				toolUuid: "uuid-1",
				kind: "timer",
				status: "waiting",
				resumeAt: later(HOUR),
				reason: "wait",
				attempts: 0,
				userId: user.user._id,
				sessionId: user.session.sessionId,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			yield await turnWaiting(key, { until: later(HOUR), reason: "wait" });
		};
		const row = await queue(sub);
		await pass();
		expect((await read(row._id)).state).toBe("running");

		model.script = answers("Done after the wait");
		await collections.parkedCalls.updateOne({}, { $set: { resumeAt: new Date() } });
		await sweepParkedCalls();
		await vi.waitFor(async () => {
			expect((await read(row._id)).state).toBe("ended");
		});
		expect((await runResult(await read(row._id))).text).toContain("Done after the wait");
	});

	it("holds the turn to the sign-in of the parent's", async () => {
		const authTime = new Date(Date.now() - 60_000);
		let held: unknown;
		model.script = async function* () {
			held = heldSignIn();
			yield* answers()();
		};
		await queue(await subChat(), { heldToSignIn: true, authTime });
		await pass();
		expect(held).toEqual({ sessionId: user.session.sessionId, authTime });
	});

	it("runs where there are no accounts, for the session", async () => {
		const locals = { sessionId: `anon-${new ObjectId().toString()}` } as App.Locals;
		const chat = new ObjectId();
		await collections.conversations.insertOne({
			_id: chat,
			sessionId: locals.sessionId,
			title: "Parent",
			model: MODEL,
			messages: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const sub = (await createSubChat(locals, { parentId: chat, title: "Handed off" }))
			.conversationId;
		const row = await queue(sub, {
			parentConversationId: chat,
			userId: undefined,
			sessionId: locals.sessionId,
		});
		await pass();
		expect(await read(row._id)).toMatchObject({ state: "ended", outcome: "finished" });
		await collections.conversations.deleteMany({ sessionId: locals.sessionId });
	});

	it("drops the row when the chat is deleted while it runs", async () => {
		const release = gate();
		const sub = await subChat();
		await queue(sub);
		const turns = await runSubChatPass();
		await deleteConversation(user.locals, sub);
		release();
		await Promise.all(turns);
		expect(await collections.subChatRuns.countDocuments({})).toBe(0);
	});
});
