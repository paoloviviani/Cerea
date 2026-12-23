/**
 * What a project remembers of a chat at the end of a turn is what the chat holds then, not what
 * the turn read when it began: deleted text stays out, and another branch's answer is in.
 * The store is stubbed; what would have been written to it is recorded.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const script = vi.hoisted(() => ({
	/** Keyed by the prompt's last user text: what that turn's model does. */
	turns: new Map<string, () => AsyncGenerator<unknown>>(),
}));
const store = vi.hoisted(() => ({
	/** Transcripts in the order their writes landed: the last one is what the project keeps. */
	written: [] as string[],
	/** The base each of them went to. */
	into: [] as string[],
	/** Runs before the next write lands. */
	before: undefined as undefined | (() => Promise<void>),
}));

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({ isUnlistedForUsers: () => false }));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: () => ({}),
	isSelectableModel: async () => true,
	baseModelIdFor: async () => "m",
	resolveConversationModel: async () => ({
		model: { id: "m", preprompt: "", getEndpoint: async () => ({}) },
	}),
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: (ctx: { messages: { from: string; content: string }[] }) =>
		script.turns.get(ctx.messages.findLast((m) => m.from === "user")?.content ?? "")?.(),
}));
vi.mock("#lib/server/knowledge/service.ts", async (orig) => ({
	...(await orig<object>()),
	addText: async (
		base: string,
		_caller: unknown,
		_token: string,
		body: { text: string; source_ref: string }
	) => {
		const hook = store.before;
		store.before = undefined;
		await hook?.();
		store.written.push(body.text);
		store.into.push(base);
		// The document's row, as the real one leaves it: one per source, still there afterwards.
		await collections.knowledgeDocuments.updateOne(
			{ storeId: new ObjectId(base), sourceRef: body.source_ref },
			{ $set: { status: "ready" } },
			{ upsert: true }
		);
		return {};
	},
}));
// The rows only: the passages live in Postgres, which this stubbed store does without.
vi.mock("#lib/server/knowledge/deleteDerived.ts", async (orig) => ({
	...(await orig<object>()),
	deleteDerived: async ({ documentIds }: { documentIds: ObjectId[] }) => {
		await collections.knowledgeDocuments.deleteMany({ _id: { $in: documentIds } });
		return { documents: documentIds.length, files: 0 };
	},
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { deleteMessageSubtree } from "#lib/server/conversation/messageStore.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { POST } from "./+server";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	script.turns.clear();
	store.written.length = 0;
	store.into.length = 0;
	store.before = undefined;
	await cleanupTestData();
	await Promise.all([
		collections.projects.deleteMany({}),
		collections.vectorStores.deleteMany({}),
		collections.knowledgeDocuments.deleteMany({}),
		collections.generations.deleteMany({}),
		collections.generationEvents.deleteMany({}),
		collections.turnStates.deleteMany({}),
	]);
});

function gate() {
	let open!: () => void;
	let arrive!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	const reached = new Promise<void>((resolve) => (arrive = resolve));
	return { open, arrive, opened, reached };
}

/** A turn that answers `answer` once the gate opens. */
function turn(prompt: string, answer: string, wait = false) {
	const g = gate();
	script.turns.set(prompt, async function* () {
		g.arrive();
		if (wait) await g.opened;
		yield { type: MessageUpdateType.FinalAnswer, text: answer, interrupted: false };
	});
	return g;
}

const S = "00000000-0000-4000-8000-000000000000";
const A = "22222222-2222-4222-8222-222222222222";
const SECRET = "33333333-3333-4333-8333-333333333333";

async function setup() {
	const user = await createTestUser();
	const projectId = new ObjectId();
	const baseId = new ObjectId();
	await collections.vectorStores.insertOne({ _id: baseId, ownerId: user.user._id } as never);
	await collections.projects.insertOne({
		_id: projectId,
		userId: user.user._id,
		name: "P",
		knowledgeBaseIds: [],
		indexPastChats: true,
		memoryBaseId: baseId.toString(),
		shares: [],
	} as never);
	const t = new Date();
	const base = { createdAt: t, updatedAt: t };
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: user.user._id,
		projectId,
		title: "Budget talk",
		titleSource: "user",
		rootMessageId: S,
		model: "m",
		messages: [
			{ ...base, id: S, from: "system", content: "", ancestors: [], children: [A] },
			{
				...base,
				id: A,
				from: "assistant",
				content: "Ready to talk about the quarterly budget.",
				ancestors: [S],
				children: [SECRET],
			},
			{
				...base,
				id: SECRET,
				from: "user",
				content: "the zebra password is stripes",
				ancestors: [S, A],
				children: [],
			},
		],
		createdAt: t,
		updatedAt: t,
	} as never);

	const send = async (prompt: string) => {
		const form = new FormData();
		form.append("data", JSON.stringify({ inputs: prompt, id: A }));
		const response = (await POST({
			locals: { ...user.locals, token: "tok" },
			params: { id: _id.toString() },
			getClientAddress: () => "127.0.0.1",
			request: new Request("http://localhost/conversation/x", { method: "POST", body: form }),
		} as never)) as Response;
		const reader = response.body?.getReader();
		while (reader && !(await reader.read()).done);
	};
	/** Another project of the same owner, with its own space. */
	const otherProject = async () => {
		const id = new ObjectId();
		const space = new ObjectId();
		await collections.vectorStores.insertOne({ _id: space, ownerId: user.user._id } as never);
		await collections.projects.insertOne({
			_id: id,
			userId: user.user._id,
			name: "Q",
			knowledgeBaseIds: [],
			indexPastChats: true,
			memoryBaseId: space.toString(),
			shares: [],
		} as never);
		return { id, base: space.toString() };
	};
	return { _id, send, otherProject };
}

const kept = () => store.written.at(-1) ?? "";

describe("project memory at the end of a turn", () => {
	it("leaves out what was deleted while the turn ran", async () => {
		const { _id, send } = await setup();
		const g = turn("next", "the answer", true);
		const sent = send("next");
		await g.reached;
		await deleteMessageSubtree(_id, SECRET);
		g.open();
		await sent;
		await vi.waitFor(() => expect(kept()).toContain("the answer"));
		expect(store.written.join()).not.toContain("zebra");
	});

	it("drops what is deleted while the transcript is being written", async () => {
		const { _id, send } = await setup();
		turn("next", "the answer");
		store.before = async () => {
			await deleteMessageSubtree(_id, SECRET);
		};
		await send("next");
		await vi.waitFor(() => {
			expect(kept()).toContain("the answer");
			expect(kept()).not.toContain("zebra");
		});
	});

	it("keeps both branches when the older write lands last", async () => {
		const { send } = await setup();
		turn("left", "answer on the left");
		const right = turn("right", "answer on the right", true);
		const late = gate();
		store.before = async () => {
			late.arrive();
			await late.opened;
		};
		const sentRight = send("right");
		await right.reached;
		await send("left");
		await late.reached;
		right.open();
		await sentRight;
		await vi.waitFor(() => expect(kept()).toContain("answer on the right"));
		late.open();
		await vi.waitFor(() => {
			expect(store.written.length).toBeGreaterThan(1);
			expect(kept()).toContain("answer on the left");
			expect(kept()).toContain("answer on the right");
		});
	});

	it("writes into the project the chat is in when the reply ends", async () => {
		const { _id, send, otherProject } = await setup();
		const q = await otherProject();
		const g = turn("next", "the answer", true);
		const sent = send("next");
		await g.reached;
		await collections.conversations.updateOne({ _id }, { $set: { projectId: q.id } });
		g.open();
		await sent;
		await vi.waitFor(() => expect(kept()).toContain("the answer"));
		expect(new Set(store.into)).toEqual(new Set([q.base]));
	});

	/** The answer a running turn is writing, filled in as the generation writer would. */
	const streamInto = async (_id: ObjectId, content: string) => {
		const run = await collections.generations.findOne({ conversationId: _id, status: "running" });
		await collections.conversations.updateOne(
			{ _id, "messages.id": run?.messageId },
			{ $set: { "messages.$.content": content } }
		);
	};

	it("leaves out an answer that is still streaming, and indexes it when it ends", async () => {
		const { _id, send } = await setup();
		const right = turn("right", "answer on the right", true);
		const sentRight = send("right");
		await right.reached;
		await streamInto(_id, "half an answer");
		turn("left", "answer on the left");
		// The reply grows while the other turn's transcript is written: no reason to write again.
		store.before = () =>
			collections.conversations
				.updateOne(
					{ _id, "messages.content": "half an answer" },
					{ $set: { "messages.$.content": "half an answer, and more" } }
				)
				.then(() => {});
		await send("left");
		await vi.waitFor(() => expect(kept()).toContain("answer on the left"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(store.written).toHaveLength(1);
		expect(kept()).not.toContain("half an answer");
		right.open();
		await sentRight;
		await vi.waitFor(() => expect(kept()).toContain("answer on the right"));
	});

	it.each(["error", "interrupted"] as const)(
		"keeps the text of a reply whose run ended as %s",
		async (status) => {
			const { _id, send } = await setup();
			await collections.generations.insertOne({
				generationId: "old",
				conversationId: _id,
				messageId: A,
				status,
			} as never);
			turn("next", "the answer");
			await send("next");
			await vi.waitFor(() => expect(kept()).toContain("quarterly budget"));
		}
	);
});
