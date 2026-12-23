/**
 * Two writers in one conversation never lose or duplicate a message: a turn writes its own
 * messages one by one, so what another send, a delete, a rename or a background writer did in
 * the meantime stays.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const script = vi.hoisted(() => ({
	/** Keyed by the prompt's last user text: what that turn's model does. */
	turns: new Map<string, (ctx: never) => AsyncGenerator<unknown>>(),
	/** Holds requests between reading the conversation and writing it. */
	barrier: undefined as undefined | (() => Promise<void>),
}));

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({ isUnlistedForUsers: () => false }));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: () => ({}),
	isSelectableModel: async () => true,
	baseModelIdFor: async () => "test/model",
	resolveConversationModel: async () => {
		await script.barrier?.();
		return { model: { id: "m", preprompt: "", getEndpoint: async () => ({}) } };
	},
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: (ctx: { messages: { from: string; content: string }[] }) => {
		const prompt = ctx.messages.findLast((m) => m.from === "user")?.content ?? "";
		const turn = script.turns.get(prompt);
		return turn ? turn(ctx as never) : quick(`answer to ${prompt}`);
	},
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { treeProblems } from "#lib/server/conversation/__tests__/treeInvariants.ts";
import { withholdStoredFile } from "#lib/server/files/withholdRefusedImages.ts";
import { sweepParkedCalls } from "#lib/server/generation/parkedSweeper.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { MESSAGE_ID_IN_USE_MESSAGE, PARENT_NOT_FOUND_MESSAGE } from "#lib/utils/sendRefusals.ts";
import { DELETE as deleteMessage } from "../../api/v2/conversations/[id]/message/[messageId]/+server";
import { POST } from "./+server";

async function* quick(text: string) {
	yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
}

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	script.turns.clear();
	script.barrier = undefined;
	await cleanupTestData();
	await Promise.all([
		collections.generations.deleteMany({}),
		collections.generationEvents.deleteMany({}),
		collections.turnStates.deleteMany({}),
		collections.parkedCalls.deleteMany({}),
		collections.abortedGenerations.deleteMany({}),
	]);
});

/** A gate a test opens; `reached` resolves when the code under test arrives at it. */
function gate() {
	let open!: () => void;
	let arrive!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	const reached = new Promise<void>((resolve) => (arrive = resolve));
	return { open, arrive, opened, reached };
}

/** A turn that says `head`, waits for the gate, then finishes with `head` + `tail`. */
function held(prompt: string, head = "partial", tail = " and done", before?: unknown) {
	const g = gate();
	script.turns.set(prompt, async function* () {
		if (before) yield before;
		yield { type: MessageUpdateType.Stream, token: head };
		g.arrive();
		await g.opened;
		yield { type: MessageUpdateType.FinalAnswer, text: head + tail, interrupted: false };
	});
	return g;
}

/** Makes the next `n` requests read the conversation before any of them writes it. */
function meet(n: number) {
	let waiting = 0;
	const all = gate();
	script.barrier = async () => {
		if (++waiting === n) all.open();
		await all.opened;
	};
}

const t = new Date();
const base = { createdAt: t, updatedAt: t };
const S = "00000000-0000-4000-8000-000000000000";
const U = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const session = "writers";

const seedMessages = () => [
	{ ...base, id: S, from: "system", content: "", ancestors: [], children: [U] },
	{ ...base, id: U, from: "user", content: "hi", ancestors: [S], children: [A] },
	{ ...base, id: A, from: "assistant", content: "hello", ancestors: [S, U], children: [] },
];

async function chat(extra: Record<string, unknown> = {}) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		title: "Seeded",
		titleSource: "model",
		rootMessageId: S,
		model: "test/model",
		messages: seedMessages(),
		createdAt: t,
		updatedAt: t,
		sessionId: session,
		...extra,
	} as never);
	return _id;
}

const locals = () => ({ sessionId: session });

const post = (_id: ObjectId, data: Record<string, unknown>) => {
	const form = new FormData();
	form.append("data", JSON.stringify(data));
	return POST({
		locals: locals(),
		params: { id: _id.toString() },
		getClientAddress: () => "127.0.0.1",
		request: new Request("http://localhost/conversation/x", { method: "POST", body: form }),
	} as never) as Promise<Response>;
};

const drain = async (response: Response) => {
	const reader = response.body?.getReader();
	while (reader && !(await reader.read()).done);
};

const send = async (_id: ObjectId, data: Record<string, unknown>) => drain(await post(_id, data));

const load = async (_id: ObjectId) => {
	const conv = await collections.conversations.findOne({ _id });
	if (!conv) throw new Error("gone");
	return conv;
};
const contents = async (_id: ObjectId) => (await load(_id)).messages.map((m) => m.content);
const byContent = async (_id: ObjectId, content: string) => {
	const found = (await load(_id)).messages.find((m) => m.content === content);
	if (!found) throw new Error(`no message "${content}"`);
	return found;
};
const expectValidTree = async (_id: ObjectId) => expect(treeProblems(await load(_id))).toEqual([]);

describe("two sends at once", () => {
	it("on different branches: both survive", async () => {
		const _id = await chat();
		await send(_id, { inputs: "second", id: A });
		const first = (await load(_id)).messages.at(-1)?.id as string;
		await send(_id, { id: A, is_retry: true });
		const retried = (await load(_id)).messages.at(-1)?.id as string;
		meet(2);
		await Promise.all([
			send(_id, { inputs: "left", id: first }),
			send(_id, { inputs: "right", id: retried }),
		]);
		expect(await contents(_id)).toEqual(
			expect.arrayContaining(["left", "answer to left", "right", "answer to right"])
		);
		await expectValidTree(_id);
	});

	it("on the same parent: both survive as siblings", async () => {
		const _id = await chat();
		meet(2);
		await Promise.all([send(_id, { inputs: "one", id: A }), send(_id, { inputs: "two", id: A })]);
		expect(await contents(_id)).toEqual(expect.arrayContaining(["answer to one", "answer to two"]));
		expect((await load(_id)).messages.find((m) => m.id === A)?.children).toHaveLength(2);
		await expectValidTree(_id);
	});

	it("with the same ids: one is accepted, one is refused, one turn is stored", async () => {
		const _id = await chat();
		const ids = {
			userMessageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			assistantMessageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		};
		meet(2);
		const results = await Promise.allSettled([
			send(_id, { inputs: "same", id: A, ...ids }),
			send(_id, { inputs: "same", id: A, ...ids }),
		]);
		expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(results.find((r) => r.status === "rejected")).toMatchObject({
			reason: { status: 409, body: { message: MESSAGE_ID_IN_USE_MESSAGE } },
		});
		expect((await load(_id)).messages).toHaveLength(5);
		await expectValidTree(_id);
	});

	it("as the first two messages of an empty conversation: one is kept, one is told to resync", async () => {
		const _id = await chat({ messages: [], rootMessageId: undefined });
		meet(2);
		const results = await Promise.allSettled([
			send(_id, { inputs: "one" }),
			send(_id, { inputs: "two" }),
		]);
		expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(results.find((r) => r.status === "rejected")).toMatchObject({
			reason: { status: 409, body: { message: PARENT_NOT_FOUND_MESSAGE } },
		});
		expect((await load(_id)).messages).toHaveLength(2);
		await expectValidTree(_id);
	});
});

describe("each kind of send keeps the children right", () => {
	it("normal send, retry of an answer, edit of a prompt", async () => {
		const _id = await chat();
		await send(_id, { inputs: "next", id: A });
		await send(_id, { inputs: "$messages", id: A });
		expect(await contents(_id)).toContain("$messages");
		const answer = await byContent(_id, "answer to next");
		const prompt = await byContent(_id, "next");
		await send(_id, { id: answer.id, is_retry: true });
		await send(_id, { inputs: "edited", id: prompt.id, is_retry: true });
		const conv = await load(_id);
		expect(conv.messages.find((m) => m.id === A)?.children).toHaveLength(3);
		expect(conv.messages.find((m) => m.id === prompt.id)?.children).toHaveLength(2);
		// Dates are stored as dates, and a message's own "$" text as text.
		expect(conv.messages.at(-1)?.createdAt).toBeInstanceOf(Date);
		await expectValidTree(_id);
	});

	it("a parent with no children field gets one", async () => {
		const messages = seedMessages();
		delete (messages[2] as { children?: string[] }).children;
		const _id = await chat({ messages });
		await send(_id, { inputs: "next", id: A });
		await expectValidTree(_id);
		expect((await load(_id)).messages.find((m) => m.id === A)?.children).toHaveLength(1);
	});
});

describe("what happens while a turn streams", () => {
	it("a send on another branch survives the first turn's save", async () => {
		const _id = await chat();
		const g = held("slow");
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		await send(_id, { inputs: "other", id: U, is_retry: false });
		g.open();
		await slow;
		expect(await contents(_id)).toEqual(
			expect.arrayContaining(["partial and done", "other", "answer to other"])
		);
		await expectValidTree(_id);
	});

	it("a follow-up under the streaming answer stays its child", async () => {
		const _id = await chat();
		const g = held("slow");
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		const streaming = (await load(_id)).messages.at(-1)?.id as string;
		await send(_id, { inputs: "follow", id: streaming });
		g.open();
		await slow;
		expect((await load(_id)).messages.find((m) => m.id === streaming)?.children).toHaveLength(1);
		await expectValidTree(_id);
	});

	it("a stop keeps the clamped text and the other send", async () => {
		const _id = await chat();
		const generationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const g = gate();
		script.turns.set("stopme", async function* (ctx: { abortController: AbortController }) {
			yield { type: MessageUpdateType.Stream, token: "seen and unseen" };
			g.arrive();
			await new Promise((resolve) => ctx.abortController.signal.addEventListener("abort", resolve));
		} as never);
		const stopped = send(_id, { inputs: "stopme", id: A, generationId });
		await g.reached;
		await send(_id, { inputs: "meanwhile", id: A });
		await collections.abortedGenerations.insertOne({
			_id: new ObjectId(),
			conversationId: _id,
			generationId,
			seenContentLength: 4,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await stopped;
		const conv = await load(_id);
		const answer = conv.messages.find((m) => m.generationId === generationId);
		expect(answer).toMatchObject({ content: "seen", interrupted: true });
		expect(conv.messages.map((m) => m.content)).toContain("answer to meanwhile");
		await expectValidTree(_id);
	});

	it("the save for a client that left keeps the other send", async () => {
		const _id = await chat();
		const g = held("leaving");
		const response = await post(_id, { inputs: "leaving", id: A });
		await g.reached;
		await send(_id, { inputs: "other", id: A });
		await response.body?.cancel();
		await vi.waitFor(async () => expect(await contents(_id)).toContain("partial"));
		expect(await contents(_id)).toContain("answer to other");
		g.open();
		await vi.waitFor(async () => expect(await contents(_id)).toContain("partial and done"));
		await vi.waitFor(async () =>
			expect(await collections.generations.countDocuments({ status: "running" })).toBe(0)
		);
		await expectValidTree(_id);
	});

	it("a rating, a settled cost, a note on another message and a withheld file all stay", async () => {
		const messages = seedMessages();
		Object.assign(messages[1], {
			files: [{ type: "hash", name: "a.png", value: "sha1", mime: "image/png" }],
		});
		const _id = await chat({ messages });
		const g = held("slow");
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		const streaming = (await load(_id)).messages.at(-1)?.id as string;
		await collections.conversations.updateOne({ _id, "messages.id": A }, {
			$set: { "messages.$.score": 1 },
			$push: { "messages.$.updates": { type: MessageUpdateType.Status, status: "error" } },
		} as never);
		await collections.conversations.updateOne(
			{ _id, "messages.id": streaming },
			{ $set: { "messages.$.score": -1 } }
		);
		await withholdStoredFile(_id, "sha1", { rule: "r" });
		g.open();
		await slow;
		const conv = await load(_id);
		const old = conv.messages.find((m) => m.id === A);
		expect(old?.score).toBe(1);
		expect(old?.updates).toHaveLength(1);
		expect(conv.messages.find((m) => m.id === streaming)?.score).toBe(-1);
		expect(conv.messages.find((m) => m.id === U)?.files?.[0].withheld).toEqual({ rule: "r" });
	});

	it("a rename by the user is kept", async () => {
		const _id = await chat({ title: "New Chat", titleSource: undefined });
		const g = held("slow", "partial", " and done", {
			type: MessageUpdateType.Title,
			title: "From the model",
			source: "model",
		});
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		expect((await load(_id)).title).toBe("From the model");
		await collections.conversations.updateOne(
			{ _id },
			{ $set: { title: "Mine", titleSource: "user" } }
		);
		g.open();
		await slow;
		expect(await load(_id)).toMatchObject({ title: "Mine", titleSource: "user" });
	});

	it("a deleted conversation is not recreated", async () => {
		const _id = await chat();
		const g = held("slow");
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		await collections.conversations.deleteOne({ _id });
		g.open();
		await slow;
		expect(await collections.conversations.countDocuments({ _id })).toBe(0);
	});

	it("a deleted message is not recreated", async () => {
		const _id = await chat();
		const g = held("slow");
		const slow = send(_id, { inputs: "slow", id: A });
		await g.reached;
		const prompt = await byContent(_id, "slow");
		await deleteMessage({
			locals: locals(),
			params: { id: _id.toString(), messageId: prompt.id },
		} as never);
		g.open();
		await slow;
		expect((await load(_id)).messages.map((m) => m.id)).toEqual([S, U, A]);
		await expectValidTree(_id);
	});

	it("a send that lands while a message is deleted is kept", async () => {
		const _id = await chat();
		await send(_id, { inputs: "doomed", id: A });
		const doomed = await byContent(_id, "doomed");
		// The delete has read the conversation; the send is stored before it writes.
		const find = collections.conversations.findOne.bind(collections.conversations);
		let sent = false;
		const spy = vi.spyOn(collections.conversations, "findOne").mockImplementation((async (
			...args: Parameters<typeof find>
		) => {
			const found = await find(...args);
			if (!sent) {
				sent = true;
				await send(_id, { inputs: "kept", id: A });
			}
			return found;
		}) as never);
		await deleteMessage({
			locals: locals(),
			params: { id: _id.toString(), messageId: doomed.id },
		} as never);
		spy.mockRestore();
		expect(await contents(_id)).toEqual(["", "hi", "hello", "kept", "answer to kept"]);
		await expectValidTree(_id);
	});

	it("a send to a conversation deleted after it was read answers 404", async () => {
		const _id = await chat();
		script.barrier = async () => {
			await collections.conversations.deleteOne({ _id });
		};
		await expect(post(_id, { inputs: "next", id: A })).rejects.toMatchObject({ status: 404 });
		expect(await collections.conversations.countDocuments({ _id })).toBe(0);
	});

	it("a send under a message deleted after it was read answers 409", async () => {
		const _id = await chat();
		script.barrier = async () => {
			await collections.conversations.updateOne({ _id }, {
				$pull: { messages: { id: A } },
			} as never);
		};
		await expect(post(_id, { inputs: "next", id: A })).rejects.toMatchObject({
			status: 409,
			body: { message: PARENT_NOT_FOUND_MESSAGE },
		});
		expect((await load(_id)).messages).toHaveLength(2);
	});
});

describe("a parked turn resumed by the sweeper", () => {
	it("keeps what was sent while it ran, and a rename made meanwhile", async () => {
		const messages = seedMessages();
		const _id = await chat({ messages });
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: new ObjectId().toString(),
			conversationId: _id,
			messageId: A,
			toolCallId: "call-1",
			toolUuid: "uuid-1",
			kind: "timer",
			status: "waiting",
			resumeAt: new Date(Date.now() - 1_000),
			reason: "wait",
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const g = held("hi", " resumed", " text", {
			type: MessageUpdateType.Title,
			title: "From the model",
			source: "model",
		});
		const swept = sweepParkedCalls();
		await g.reached;
		await send(_id, { inputs: "while parked", id: A });
		await collections.conversations.updateOne(
			{ _id },
			{ $set: { title: "Mine", titleSource: "user" } }
		);
		g.open();
		await swept;
		const conv = await load(_id);
		expect(conv.messages.map((m) => m.content)).toContain("answer to while parked");
		expect(conv.messages.find((m) => m.id === A)?.content).toContain("resumed text");
		expect(conv.title).toBe("Mine");
		await expectValidTree(_id);
	});

	it("still saves the title it generates", async () => {
		const _id = await chat({ title: "New Chat", titleSource: undefined });
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: new ObjectId().toString(),
			conversationId: _id,
			messageId: A,
			toolCallId: "call-1",
			toolUuid: "uuid-1",
			kind: "timer",
			status: "waiting",
			resumeAt: new Date(Date.now() - 1_000),
			reason: "wait",
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		script.turns.set("hi", async function* () {
			yield { type: MessageUpdateType.Title, title: "From the model", source: "model" };
			yield { type: MessageUpdateType.FinalAnswer, text: " resumed", interrupted: false };
		});
		await sweepParkedCalls();
		expect(await load(_id)).toMatchObject({ title: "From the model", titleSource: "model" });
	});
});

describe("answering a parked prompt from the page", () => {
	it("continues the parked message without adding one, and keeps what else was sent", async () => {
		const _id = await chat({ archivedAt: new Date() });
		const elicitationId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId: _id,
			status: "pending",
			pending: { kind: "test", messageId: A },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const generationId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		script.barrier = async () => {
			script.barrier = undefined;
			await send(_id, { inputs: "meanwhile", id: A });
		};
		await send(_id, { id: A, resumeElicitationId: elicitationId, generationId });
		const conv = await load(_id);
		expect(conv.messages).toHaveLength(5);
		expect(conv.messages.find((m) => m.id === A)?.generationId).toBe(generationId);
		expect(conv.messages.map((m) => m.content)).toContain("answer to meanwhile");
		expect(conv.archivedAt).toBeUndefined();
		await expectValidTree(_id);
		await collections.mcpElicitations.deleteMany({});
	});
});

describe("the scheduled mark of a resumed answer", () => {
	async function resume(scheduledRun?: { permissionMode: "allow" }) {
		const messages = seedMessages();
		if (!scheduledRun) Object.assign(messages[2], { scheduledTurn: true });
		const _id = await chat({ messages });
		const elicitationId = crypto.randomUUID();
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId: _id,
			status: "pending",
			pending: { kind: "test", messageId: A },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const form = new FormData();
		form.append("data", JSON.stringify({ id: A, resumeElicitationId: elicitationId }));
		await drain(
			(await POST({
				locals: { ...locals(), ...(scheduledRun ? { scheduledRun } : {}) },
				params: { id: _id.toString() },
				getClientAddress: () => "127.0.0.1",
				request: new Request("http://localhost/conversation/x", { method: "POST", body: form }),
			} as never)) as Response
		);
		await collections.mcpElicitations.deleteMany({});
		return (await load(_id)).messages.find((m) => m.id === A);
	}

	it("is removed when a browser continues it", async () => {
		expect(await resume()).not.toHaveProperty("scheduledTurn");
	});

	it("is set when a scheduled run continues it", async () => {
		expect((await resume({ permissionMode: "allow" }))?.scheduledTurn).toBe(true);
	});
});

describe("a conversation in the older format", () => {
	const legacy = () => [
		{ ...base, id: U, from: "user", content: "hi" },
		{ ...base, id: A, from: "assistant", content: "hello" },
	];

	it("is converted once, and both of two concurrent sends are kept", async () => {
		const _id = await chat({ messages: legacy(), rootMessageId: undefined });
		// Both requests have read the unconverted document before either converts it.
		const find = collections.conversations.findOne.bind(collections.conversations);
		let reads = 0;
		const both = gate();
		const first = gate();
		const spy = vi.spyOn(collections.conversations, "findOne").mockImplementation((async (
			...args: Parameters<typeof find>
		) => {
			const found = await find(...args);
			if (found && !found.rootMessageId && found._id.equals(_id)) {
				const mine = ++reads;
				if (mine === 2) both.open();
				await both.opened;
				// The second request converts only after the first one's turn is stored.
				if (mine === 2) await first.opened;
			}
			return found;
		}) as never);
		// Whichever request read first finishes first and lets the other one go on.
		const one = send(_id, { inputs: "one", id: A }).then(first.open);
		const two = send(_id, { inputs: "two", id: A }).then(first.open);
		await Promise.all([one, two]);
		spy.mockRestore();
		expect(await contents(_id)).toEqual(
			expect.arrayContaining(["hi", "hello", "answer to one", "answer to two"])
		);
		expect((await load(_id)).messages).toHaveLength(7);
		await expectValidTree(_id);
	});

	it("loses only the deleted message and what follows it", async () => {
		const _id = await chat({ messages: legacy(), rootMessageId: undefined });
		await deleteMessage({
			locals: locals(),
			params: { id: _id.toString(), messageId: A },
		} as never);
		expect(await contents(_id)).toEqual(["", "hi"]);
		await expectValidTree(_id);
	});
});

describe("many writers in a random order", () => {
	it("never loses or duplicates an accepted message", async () => {
		let seed = 20260101;
		const random = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return Math.floor((seed / 2147483648) * n);
		};
		const _id = await chat();
		const accepted: string[] = [];
		for (let round = 0; round < 6; round++) {
			const conv = await load(_id);
			const answers = conv.messages.filter((m) => m.from === "assistant");
			const open: (() => void)[] = [];
			const running: Promise<void>[] = [];
			for (let i = 0; i < 4; i++) {
				const prompt = `r${round}-${i}`;
				const target = answers[random(answers.length)];
				const kind = random(3);
				const g = held(prompt);
				open.push(g.open);
				accepted.push(prompt);
				running.push(
					send(
						_id,
						kind === 0
							? { inputs: prompt, id: target.ancestors?.at(-1), is_retry: true }
							: { inputs: prompt, id: target.id }
					)
				);
				await g.reached;
			}
			while (open.length) open.splice(random(open.length), 1)[0]();
			await Promise.all(running);
			await expectValidTree(_id);
		}
		const stored = await contents(_id);
		for (const prompt of accepted) expect(stored.filter((c) => c === prompt)).toHaveLength(1);
		expect(stored.filter((c) => c === "partial and done")).toHaveLength(accepted.length);
	});
});
