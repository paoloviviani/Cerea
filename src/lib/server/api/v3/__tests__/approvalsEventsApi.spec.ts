/** Approvals and the event stream of `/api/v3`. */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
// The sweep that would carry a reply on needs a model; what is queued for it is what is checked.
vi.mock("#lib/server/generation/parkedSweeper.ts", () => ({ sweepParkedCalls: async () => {} }));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, eventReader, twoUsers } = await import("./apiHarness.ts");
const R = "../../../../../routes/api/v3";
const approvals = await import(`${R}/approvals/+server.ts`);
const answer = await import(`${R}/conversations/[id]/approvals/[approvalId]/+server.ts`);
const events = await import(`${R}/events/+server.ts`);
const { eventStream } = await import("../events.ts");
const streams = await import("../streams.ts");
const { eventSchemas } = await import("#lib/api/v3/events.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { endAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { submitElicitationAnswer, isServerResumed } = await import("#lib/server/mcp/elicitation.ts");
const { backfillApprovalResumes } = await import("#lib/server/generation/roundJoin.ts");

type Person = import("#lib/server/api/__tests__/testHelpers.ts").TestUser;

beforeAll(async () => {});
afterEach(async () => {
	await cleanupTestData();
	await Promise.all(
		[
			collections.turnStates,
			collections.mcpElicitations,
			collections.parkedCalls,
			collections.backgroundTasks,
			collections.schedules,
			collections.scheduleGrants,
		].map((c) => c.deleteMany({}))
	);
});

const turn = (user: Person, conversationId: ObjectId, status: string, messageId = "a") =>
	collections.turnStates.updateOne(
		{ conversationId, messageId },
		{
			$set: { status: status as never, userId: user.user._id, updatedAt: new Date() },
			$setOnInsert: { _id: new ObjectId(), producerId: "g", createdAt: new Date() },
		},
		{ upsert: true }
	);

let counter = 0;
async function ask(conversationId: ObjectId, request: object, extra: object = {}) {
	const elicitationId = `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
	await collections.mcpElicitations.insertOne({
		_id: new ObjectId(),
		elicitationId,
		conversationId,
		status: "pending",
		request: { elicitationId, server: "files", mode: "form", message: "?", ...request },
		createdAt: new Date(Date.now() + counter),
		updatedAt: new Date(),
		...extra,
	} as never);
	return elicitationId;
}

const toolAsk = {
	message: "Run it?",
	fields: [
		{
			kind: "select",
			name: "scope",
			required: true,
			multiple: false,
			options: [
				{ value: "once", label: "Once" },
				{ value: "conversation", label: "Chat" },
			],
		},
	],
	toolApproval: { tool: "files:delete_file", args: { path: "/notes.txt" } },
	helper: { kind: "delegate", title: "Tidy" },
	reviewNote: "The approval model was unsure.",
	secretValue: { key: "TOKEN", file: ".env" },
};

const pendingTool = (messageId = "a") => ({
	pending: {
		kind: "tool-approval",
		messageId,
		toolCallId: "c",
		toolUuid: "u",
		tool: "files:delete_file",
		args: {},
		queue: [],
	},
});

async function waiting(user: Person, request: object = toolAsk, extra: object = pendingTool()) {
	const _id = await conversationOf(user);
	await turn(user, _id, "awaiting_input");
	return { _id, id: _id.toString(), approvalId: await ask(_id, request, extra) };
}

describe("approvals", () => {
	it("keeps the sign-in time of a browser with its answer, and no app's", async () => {
		const { owner } = await twoUsers();
		const stored = async (caller: Parameters<typeof call>[1]) => {
			const { _id, id, approvalId } = await waiting(owner);
			await call(answer.POST, caller, { params: { id, approvalId }, body: { action: "decline" } });
			return (await collections.mcpElicitations.findOne({ conversationId: _id }))?.serverResume;
		};
		const authTime = new Date(Date.now() - 1_000);
		await collections.sessions.updateMany({}, { $set: { authTime } });
		expect(await stored(owner)).toMatchObject({ authTime });
		expect(await stored(await appToken(owner))).not.toHaveProperty("authTime");
	});

	it("lists an ask of a chat stored without a title", async () => {
		const { owner } = await twoUsers();
		const { _id } = await waiting(owner);
		await collections.conversations.updateOne({ _id }, { $unset: { title: "" } });
		const res = await call(approvals.GET, await appToken(owner));
		expect([res.status, res.body.items?.[0]?.conversationTitle]).toEqual([200, ""]);
	});

	it("notes an unread part as that, not as a value found", async () => {
		const { owner } = await twoUsers();
		await waiting(owner, {
			...toolAsk,
			secretValue: { key: "a word galopin cannot read", file: "" },
		});
		const res = await call(approvals.GET, await appToken(owner));
		expect(res.body.items[0].notes).toEqual([
			"This has a word that names a network command, or an address, and a part that could not be read. Check whether it sends anything, and where.",
			"The approval model was unsure.",
		]);
	});

	it("lists the caller's open asks with everything the card says", async () => {
		const { owner, stranger } = await twoUsers();
		const { id, approvalId } = await waiting(owner);
		await waiting(stranger);
		const app = await appToken(owner);
		const res = await call(approvals.GET, app);
		expect(res.status).toBe(200);
		expect(res.body.items).toHaveLength(1);
		expect(res.body.items[0]).toMatchObject({
			id: approvalId,
			conversationId: id,
			conversationTitle: "Chat",
			messageId: "a",
			kind: "tool",
			title: "files wants to delete file",
			askedBy: "Helper “Tidy”",
			tool: "files:delete_file",
			argumentsText: JSON.stringify({ path: "/notes.txt" }, null, 2),
			notes: [
				"This contains the value of TOKEN from .env. Only allow it if you meant to send it.",
				"The approval model was unsure.",
			],
		});
		expect(res.body.items[0].actions.map((a: { label: string }) => a.label)).toEqual([
			"Deny",
			"Allow for this chat",
			"Allow once",
		]);
		expect((await call(approvals.GET, "signedOut")).status).toBe(401);
		expect((await call(approvals.GET, stranger)).body.items[0].conversationId).not.toBe(id);
	});

	it("words browser asks, questions, forms and links, in pages, newest first", async () => {
		const { owner } = await twoUsers();
		await waiting(owner, {
			...toolAsk,
			browse: {
				sentence: "Click 'Pay' on shop.example",
				site: "shop.example",
				url: "https://shop.example/cart",
				reason: "verb",
				siteScope: true,
				screenshot: { mime: "image/png", base64: "AAAA" },
			},
		});
		await waiting(owner, {
			source: "assistant",
			message: "Which?",
			fields: [
				{
					kind: "select",
					name: "q",
					description: "Which colour?",
					required: true,
					multiple: false,
					allowOther: true,
					options: [
						{ value: "r", label: "Red" },
						{ value: "o", label: "Other" },
					],
				},
			],
		});
		await waiting(owner, { mode: "url", message: "Sign in", url: "http://localhost/x" });
		const first = await call(approvals.GET, owner, { query: "limit=2" });
		const second = await call(approvals.GET, owner, {
			query: `limit=2&cursor=${first.body.nextCursor}`,
		});
		const [link, question] = first.body.items;
		const [browser] = second.body.items;
		expect(second.body.nextCursor).toBeNull();
		expect(link).toMatchObject({ kind: "link", url: "http://localhost/x" });
		expect(link.notes).toHaveLength(2);
		expect(question).toMatchObject({ kind: "question", title: "Which colour?" });
		expect(question.fields[0]).toMatchObject({
			options: [{ value: "r", label: "Red" }],
			otherLabel: "Other",
		});
		expect(browser).toMatchObject({
			kind: "browser",
			title: "Click 'Pay' on shop.example",
			picture: { mime: "image/png", base64: "AAAA" },
		});
		expect(browser.facts.map((f: { value: string }) => f.value)).toEqual([
			"shop.example",
			"https://shop.example/cart",
			"It pays, sends, deletes, publishes, signs or confirms.",
		]);
		expect(browser.actions.map((a: { content?: object }) => a.content)).toEqual([
			undefined,
			{ scope: "site" },
			{ scope: "once" },
		]);
	});

	it("says a question once, and what else there is to say in message", async () => {
		const { owner } = await twoUsers();
		const field = (name: string, description: string) => ({
			kind: "select" as const,
			name,
			description,
			required: true,
			multiple: false,
			options: [{ value: "r", label: "Red" }],
		});
		const ask = async (message: string, ...questions: string[]) => {
			await collections.mcpElicitations.deleteMany({});
			await waiting(owner, {
				source: "assistant",
				message,
				fields: questions.map((question, i) => field(`q${i}`, question)),
			});
			return (await call(approvals.GET, owner)).body.items[0];
		};
		const one = await ask("Which colour?", "Which colour?");
		expect(one).toMatchObject({ kind: "question", title: "Which colour?" });
		expect(one).not.toHaveProperty("message");
		const joined = await ask("Which colour?\n\nWhich size?", "Which colour?", "Which size?");
		expect(joined).not.toHaveProperty("message");
		const several = await ask("A few things to decide.", "Which colour?", "Which size?");
		expect(several).toMatchObject({
			title: "Which colour?",
			message: "A few things to decide.",
		});
	});

	it("says in the contract how often the event stream sends a heartbeat", async () => {
		const { getEventsEndpoint } = await import("#lib/api/v3/events.ts");
		const { HEARTBEAT_MS } = await import("../events.ts");
		expect(getEventsEndpoint.summary).toContain(
			`After ${HEARTBEAT_MS / 1000} seconds without an event`
		);
	});

	it("uses the user's language", async () => {
		const { owner } = await twoUsers();
		await collections.settings.insertOne({ userId: owner.user._id, locale: "it" } as never);
		await waiting(owner);
		const res = await call(approvals.GET, owner);
		expect(res.body.items[0].actions[0].label).not.toBe("Deny");
	});

	it("leaves out what no longer takes an answer", async () => {
		const { owner } = await twoUsers();
		await waiting(owner, toolAsk, { ...pendingTool(), expiresAt: new Date(Date.now() - 1) });
		await waiting(owner, { ...toolAsk, reviewing: true });
		await waiting(owner, toolAsk, pendingTool("deleted-message"));
		const ended = await waiting(owner);
		await turn(owner, ended._id, "failed");
		expect((await call(approvals.GET, owner)).body.items).toEqual([]);
	});

	it("takes one answer, and says why a second or a late one is refused", async () => {
		const { owner, stranger } = await twoUsers();
		const { id, approvalId } = await waiting(owner);
		const params = { id, approvalId };
		const body = { action: "accept", content: { scope: "once" } };
		expect((await call(answer.POST, "signedOut", { params, body })).status).toBe(401);
		expect((await call(answer.POST, stranger, { params, body })).status).toBe(404);
		const res = await call(answer.POST, await appToken(owner), { params, body });
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toEqual({ messageId: "a" });
		expect(await collections.parkedCalls.countDocuments({ parkedCallId: approvalId })).toBe(1);
		const again = await call(answer.POST, owner, { params, body: { action: "decline" } });
		expect([again.status, again.body.code]).toEqual([409, "already_answered"]);

		const late = await waiting(owner, toolAsk, {
			...pendingTool(),
			expiresAt: new Date(Date.now() - 1),
		});
		const refused = await call(answer.POST, owner, {
			params: { id: late.id, approvalId: late.approvalId },
			body,
		});
		expect([refused.status, refused.body.code]).toEqual([409, "no_longer_waiting"]);
		expect(
			(await call(answer.POST, owner, { params: { id, approvalId: "nothing" }, body })).status
		).toBe(404);
	});

	it("has the server carry on a parked question an app answered", async () => {
		const { owner } = await twoUsers();
		const { id, approvalId } = await waiting(
			owner,
			{
				source: "assistant",
				fields: [{ kind: "string", name: "q", required: true }],
			},
			{ pending: { kind: "ask", messageId: "a", toolCallId: "c", toolUuid: "u" } }
		);
		const res = await call(answer.POST, owner, {
			params: { id, approvalId },
			body: { action: "accept", content: { q: "blue" } },
		});
		expect(res.status).toBe(200);
		expect(await collections.parkedCalls.findOne({ parkedCallId: approvalId })).toMatchObject({
			kind: "approval",
			status: "waiting",
			messageId: "a",
			userId: owner.user._id,
		});
	});
});

describe("an answer through the API", () => {
	const question = {
		source: "assistant",
		fields: [{ kind: "string", name: "q", required: true }],
	};
	const askRow = { pending: { kind: "ask", messageId: "a", toolCallId: "c", toolUuid: "u" } };
	const blue = { action: "accept", content: { q: "blue" } };
	const queued = () => collections.parkedCalls.countDocuments({});

	it.each([
		["a question", question, askRow, blue],
		["a tool approval", toolAsk, pendingTool(), { action: "accept", content: { scope: "once" } }],
	])("is queued again when %s's answer is repeated", async (_, request, extra, body) => {
		const { owner } = await twoUsers();
		const { id, approvalId } = await waiting(owner, request, extra);
		const params = { id, approvalId };
		expect((await call(answer.POST, owner, { params, body })).status).toBe(200);
		// The process stopped between storing the answer and queueing the reply.
		await collections.parkedCalls.deleteMany({});
		const again = await call(answer.POST, owner, { params, body });
		expect([again.status, again.body]).toEqual([200, { messageId: "a" }]);
		expect(await queued()).toBe(1);
		const other = await call(answer.POST, owner, { params, body: { action: "decline" } });
		expect(other.body.code).toBe("already_answered");

		// Once applied, a repeat queues nothing.
		await collections.parkedCalls.deleteMany({});
		await collections.mcpElicitations.updateOne(
			{ elicitationId: approvalId },
			{ $set: { consumedAt: new Date() } }
		);
		expect((await call(answer.POST, owner, { params, body })).status).toBe(200);
		expect(await queued()).toBe(0);
	});

	it("is queued at startup if it never was, and a web answer of a question is not", async () => {
		const { owner } = await twoUsers();
		const mine = await waiting(owner, question, askRow);
		const web = await waiting(owner, question, askRow);
		const app = await appToken(owner);
		await call(answer.POST, app, {
			params: { id: mine.id, approvalId: mine.approvalId },
			body: blue,
		});
		await submitElicitationAnswer({
			elicitationId: web.approvalId,
			conversationId: web._id,
			action: "accept",
			content: { q: "red" },
		});
		await collections.parkedCalls.deleteMany({});
		await backfillApprovalResumes();
		const rows = await collections.parkedCalls.find({}).toArray();
		expect(rows.map((row) => row.parkedCallId)).toEqual([mine.approvalId]);
		expect(rows[0].sessionId).toMatch(/^app:/);
		expect(await isServerResumed(mine._id, mine.approvalId)).toBe(true);
		expect(await isServerResumed(web._id, web.approvalId)).toBe(false);
	});

	it("is refused for a question of a reply that has ended, and nothing is written", async () => {
		const { owner } = await twoUsers();
		const { _id, id, approvalId } = await waiting(owner, question, askRow);
		await turn(owner, _id, "failed");
		expect((await call(approvals.GET, owner)).body.items).toEqual([]);
		const res = await call(answer.POST, owner, { params: { id, approvalId }, body: blue });
		expect([res.status, res.body.code]).toEqual([409, "no_longer_waiting"]);
		expect(await collections.mcpElicitations.findOne({ elicitationId: approvalId })).toMatchObject({
			status: "pending",
		});
	});
});

const open = (locals: App.Locals, timings = {}) => {
	const stop = new AbortController();
	const res = eventStream(
		new Request("http://localhost/api/v3/events", { signal: stop.signal }),
		locals,
		{
			minGapMs: 0,
			...timings,
		}
	);
	return { ...eventReader(res), stop: () => stop.abort() };
};

/** The next event, checked against its published schema. */
async function expectEvent(stream: ReturnType<typeof open>, kind: keyof typeof eventSchemas) {
	const got = await stream.next();
	if (got === "closed") throw new Error("closed");
	expect(got.event).toBe(kind);
	expect(eventSchemas[kind].strict().safeParse(got.data).error).toBeUndefined();
	return got.data;
}

describe("events", () => {
	it("is refused signed out, and opens for an app with its snapshot", async () => {
		const { owner } = await twoUsers();
		expect((await call(events.GET, "signedOut")).status).toBe(401);
		const res = await call(events.GET, await appToken(owner));
		expect(res.status).toBe(200);
		const reader = eventReader(res.res);
		expect(await reader.next()).toMatchObject({ event: "snapshot" });
		await reader.cancel();
	});

	it("sends the current state of the caller only, then changes, without a doorbell", async () => {
		const { owner, stranger } = await twoUsers();
		const mine = await waiting(owner);
		const theirs = await waiting(stranger);
		const done = await conversationOf(owner);
		await turn(owner, done, "done");
		const stream = open(owner.locals);
		const snapshot = await expectEvent(stream, "snapshot");
		expect(snapshot).toEqual({
			replies: [{ conversationId: mine.id, messageId: "a", state: "awaiting_input" }],
			approvals: [{ id: mine.approvalId, conversationId: mine.id }],
			tasks: [],
			waiting: [],
		});

		await collections.mcpElicitations.updateOne(
			{ elicitationId: mine.approvalId },
			{ $set: { status: "resolved" } }
		);
		await turn(owner, mine._id, "done");
		await turn(stranger, theirs._id, "failed");
		expect(await expectEvent(stream, "reply")).toEqual({
			conversationId: mine.id,
			messageId: "a",
			state: "done",
		});
		expect(await expectEvent(stream, "approval")).toEqual({
			id: mine.approvalId,
			conversationId: mine.id,
			state: "closed",
		});
		stream.stop();
	}, 20_000);

	it("reports tasks, schedule runs and conversations", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const stream = open({ ...owner.locals, authTime: new Date() });
		await expectEvent(stream, "snapshot");
		const taskId = new ObjectId();
		await collections.backgroundTasks.insertOne({
			_id: taskId,
			userId: owner.user._id,
			conversationId: _id,
			state: "running",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await expectEvent(stream, "task")).toEqual({
			id: taskId.toString(),
			conversationId: _id.toString(),
			state: "running",
		});
		// A finished reply makes the list be read again: that is where a new title shows.
		await collections.conversations.updateOne({ _id }, { $set: { title: "Titled" } });
		await turn(owner, _id, "done");
		await expectEvent(stream, "reply");
		expect(await expectEvent(stream, "conversation")).toEqual({
			conversationId: _id.toString(),
			change: "renamed",
		});
		stream.stop();
	}, 20_000);

	it("sends the end of a reply or task whose clock is behind", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const taskId = new ObjectId();
		await turn(owner, _id, "running");
		await collections.backgroundTasks.insertOne({
			_id: taskId,
			userId: owner.user._id,
			conversationId: _id,
			state: "running",
			updatedAt: new Date(),
		} as never);
		const stream = open(owner.locals);
		await expectEvent(stream, "snapshot");
		const behind = new Date(Date.now() - 60_000);
		await collections.turnStates.updateOne(
			{ conversationId: _id },
			{ $set: { status: "done", updatedAt: behind } }
		);
		await collections.backgroundTasks.updateOne(
			{ _id: taskId },
			{ $set: { state: "done", updatedAt: behind } }
		);
		expect(await expectEvent(stream, "reply")).toMatchObject({ state: "done" });
		expect(await expectEvent(stream, "task")).toMatchObject({ state: "done" });
		stream.stop();
	}, 20_000);

	it("reads once for all the streams of one user", async () => {
		const { owner, stranger } = await twoUsers();
		await conversationOf(owner);
		const first = open(owner.locals, { minGapMs: 200 });
		await expectEvent(first, "snapshot");
		const lists = vi.spyOn(collections.conversations, "find");
		const turns = vi.spyOn(collections.turnStates, "find");
		const others = Array.from({ length: 5 }, () => open(owner.locals, { minGapMs: 200 }));
		for (const stream of others) await expectEvent(stream, "snapshot");
		// At most one look for all five, and no look at the list.
		expect(turns.mock.calls.length).toBeLessThanOrEqual(2);
		expect(lists).not.toHaveBeenCalled();

		const theirs = open(stranger.locals);
		await expectEvent(theirs, "snapshot");
		lists.mockClear();
		const { ringChats } = await import("#lib/server/bus/channels.ts");
		await collections.conversations.updateOne({}, { $set: { title: "New" } });
		ringChats(owner.locals);
		for (const stream of [first, ...others]) await expectEvent(stream, "conversation");
		expect(lists).toHaveBeenCalledTimes(1);
		lists.mockRestore();
		turns.mockRestore();
		for (const stream of [first, ...others, theirs]) stream.stop();
	}, 20_000);

	it("gives a stream whose user record changed a reader of its own", async () => {
		const { setPersonKeyMigrationEnabledForTests } =
			await import("#lib/server/identity/personKey.ts");
		setPersonKeyMigrationEnabledForTests(true);
		try {
			const { owner } = await twoUsers();
			const first = open(owner.locals);
			await expectEvent(first, "snapshot");
			const _id = await conversationOf(owner);
			await collections.turnStates.insertOne({
				_id: new ObjectId(),
				conversationId: _id,
				messageId: "a",
				producerId: "g",
				userId: "gw-1",
				status: "running",
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			const user = { ...owner.locals.user, gatewayUserId: "gw-1" };
			const second = open({ ...owner.locals, user } as App.Locals);
			expect(await expectEvent(second, "snapshot")).toMatchObject({
				replies: [{ conversationId: _id.toString() }],
			});
			first.stop();
			second.stop();
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
		}
	}, 20_000);

	it("reads the conversation list from the index alone", async () => {
		const { owner } = await twoUsers();
		await conversationOf(owner);
		await conversationOf(owner, { archivedAt: new Date() });
		await conversationOf(owner, { projectId: new ObjectId() });
		await vi.waitFor(async () => {
			const names = (await collections.conversations.indexes()).map((index) => index.name);
			expect(names).toContain(
				"userId_1_sessionId_1_archivedAt_1_title_1_projectId_1__id_1_parentConversationId_1"
			);
		});
		const find = vi.spyOn(collections.conversations, "find");
		const stream = open(owner.locals);
		await expectEvent(stream, "snapshot");
		const [filter, options] = find.mock.calls[0] as unknown as [object, object];
		find.mockRestore();
		stream.stop();
		// What a move is told by is among what the read takes, and still no document is fetched.
		expect(options).toMatchObject({ projection: { projectId: 1 } });
		const plan = await collections.conversations.find(filter, options).explain("executionStats");
		expect(plan.executionStats).toMatchObject({ nReturned: 3, totalDocsExamined: 0 });
	}, 20_000);

	it("rings when a project's chats are deleted with it", async () => {
		const { owner } = await twoUsers();
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: owner.user._id,
			name: "p",
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await conversationOf(owner, { projectId });
		const { getBus } = await import("#lib/server/bus/index.ts");
		const { chatsChannel } = await import("#lib/server/bus/channels.ts");
		const rung = vi.fn();
		const off = getBus().subscribe(chatsChannel({ userId: owner.user._id }), rung);
		const project = await import("../../../../../routes/api/v2/projects/[id]/+server.ts");
		await project.DELETE({
			locals: owner.locals,
			params: { id: projectId.toString() },
			url: new URL("http://localhost/x"),
		} as never);
		off();
		expect(rung).toHaveBeenCalled();
	});

	it("tells of a conversation made or deleted through the API at once", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const stream = open(owner.locals);
		await expectEvent(stream, "snapshot");
		const list = await import(`${R}/conversations/[id]/+server.ts`);
		await call(list.DELETE, owner, { params: { id: _id.toString() } });
		expect(await expectEvent(stream, "conversation")).toEqual({
			conversationId: _id.toString(),
			change: "deleted",
		});
		stream.stop();
	}, 20_000);

	it("gives schedule runs only to a recent sign-in", async () => {
		const { owner } = await twoUsers();
		const stale = open({ ...owner.locals, authTime: new Date(0) });
		const fresh = open({ ...owner.locals, authTime: new Date() });
		await expectEvent(stale, "snapshot");
		await expectEvent(fresh, "snapshot");
		const _id = new ObjectId();
		await collections.schedules.insertOne({
			_id,
			userId: owner.user._id,
			lastRunAt: new Date(),
			lastStatus: "sent",
		} as never);
		expect(await expectEvent(fresh, "schedule_run")).toMatchObject({
			scheduleId: _id.toString(),
			status: "sent",
		});
		await expect(stale.next(500)).rejects.toThrow("no event");
		stale.stop();
		fresh.stop();
	}, 20_000);

	it("closes when the app's sign-in is removed, and when its grant is lost", async () => {
		const { owner } = await twoUsers();
		const appLocals = async () => {
			const tokens = await signIn(owner.user._id);
			return {
				signInId: tokens.signInId,
				locals: {
					...owner.locals,
					appSignIn: { id: tokens.signInId, appName: "a", deviceName: "d" },
				},
			};
		};
		const removed = await appLocals();
		const stream = open(removed.locals);
		await expectEvent(stream, "snapshot");
		await endAppSignIn(new ObjectId(removed.signInId), "removed");
		expect(await stream.next()).toBe("closed");

		const lost = open((await appLocals()).locals, { grantCheckMs: 100 });
		await expectEvent(lost, "snapshot");
		await collections.scheduleGrants.updateMany({}, { $set: { generation: "anew" } });
		expect(await lost.next()).toBe("closed");
	}, 20_000);

	it("limits the streams of one sign-in and of one user, and gives places back", async () => {
		const { owner } = await twoUsers();
		const app = {
			...owner.locals,
			appSignIn: { id: new ObjectId().toString(), appName: "a", deviceName: "d" },
		};
		const taken = Array.from({ length: streams.MAX_STREAMS_PER_SIGN_IN }, () =>
			streams.takeStreamSlot(app)
		);
		expect(() => streams.takeStreamSlot(app)).toThrow(/Too many streams/);
		while (taken.length < streams.MAX_STREAMS_PER_USER) {
			taken.push(streams.takeStreamSlot(owner.locals));
		}
		const res = await call(events.GET, owner);
		expect(res.status).toBe(429);
		expect(res.body.code).toBe("rate_limited");
		for (const release of taken) release();
		for (const release of taken) release();
		streams.takeStreamSlot(app)();
	});
});
