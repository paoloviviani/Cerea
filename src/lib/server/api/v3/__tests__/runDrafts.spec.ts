/**
 * The drafts a run publishes (ADR 0169, section 7), for a reply just sent and for a resumed one.
 * Only the model is scripted: the run, its log, the drafts and Stop are the real ones.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";

const model = vi.hoisted(() => ({
	script: undefined as unknown as (ctx: TextGenerationContext) => AsyncIterable<MessageUpdate>,
}));
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	textGeneration: (ctx: TextGenerationContext) => model.script(ctx),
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
const { call } = await import("./apiHarness.ts");
const { followDrafts, readDrafts } = await import("#lib/server/generation/drafts.ts");
const { sweepParkedCalls } = await import("#lib/server/generation/parkedSweeper.ts");
const messages =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/+server.ts");
const stop =
	await import("../../../../../routes/api/v3/conversations/[id]/messages/[messageId]/stop/+server.ts");

const MODEL = "test-org/test-model";
type User = Awaited<ReturnType<typeof createTestUser>>;

const draft = (content: string) => ({
	type: MessageUpdateType.ArtifactDraft as const,
	toolCallId: "index-0",
	content,
});

/** A model that writes a draft, calls the tool, writes the next round's draft, and hangs. */
function twoRounds() {
	const gates: (() => void)[] = [];
	const gate = () => new Promise<void>((resolve) => gates.push(resolve));
	const next = async () => {
		await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
		gates.shift()?.();
	};
	model.script = async function* (ctx) {
		yield draft("first round");
		await gate();
		yield {
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "t1",
			call: { name: "search", parameters: {} },
		};
		await gate();
		yield draft("second round");
		await new Promise<void>((_, reject) => {
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (ctx.abortController.signal.aborted) return abort();
			ctx.abortController.signal.addEventListener("abort", abort);
		});
	};
	return next;
}

const unfollow: (() => void)[] = [];
afterEach(async () => {
	for (const stopFollowing of unfollow.splice(0)) stopFollowing();
	vi.restoreAllMocks();
	await Promise.all(
		[
			collections.messageSendClaims,
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
			collections.parkedCalls,
		].map((c) => c.deleteMany({}))
	);
	await cleanupTestData();
});

async function chat(owner: User, reply?: object) {
	const _id = new ObjectId();
	const at = new Date();
	const root = crypto.randomUUID();
	const base = { createdAt: at, updatedAt: at };
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title: "Chat",
		model: MODEL,
		rootMessageId: root,
		messages: [
			{ ...base, id: root, from: "system", content: "", ancestors: [], children: [] },
			...(reply
				? [
						{ ...base, id: "u", from: "user", content: "go", ancestors: [root], children: ["a"] },
						{ ...base, id: "a", from: "assistant", content: "", ancestors: [root, "u"] },
					]
				: []),
		],
		...base,
	} as never);
	return { _id, id: _id.toString(), root };
}

/** Follows a reply's drafts as a stream does, and runs its two rounds, ending with Stop. */
async function check(
	owner: User,
	conversationId: ObjectId,
	messageId: string,
	start: () => Promise<unknown>,
	next: () => Promise<void>
) {
	const turn = { conversationId, messageId };
	const written = async () =>
		(await readDrafts(turn)).map((d) => (d.type === "artifactDraft" ? d.content : d.name));
	unfollow.push(followDrafts(turn));
	// What is kept at the moment the call goes to the log.
	let atLog: Promise<string[]> | undefined;
	const insert = collections.generationEvents.insertMany.bind(collections.generationEvents);
	vi.spyOn(collections.generationEvents, "insertMany").mockImplementation((docs, options) => {
		if (docs.some((d) => d.event.type === MessageUpdateType.Tool)) atLog ??= written();
		return insert(docs, options);
	});

	const running = start();
	await vi.waitFor(async () => expect(await written()).toEqual(["first round"]));
	await next();
	await vi.waitFor(() => expect(atLog).toBeDefined());
	expect(await atLog).toEqual([]);
	await next();
	await vi.waitFor(async () => expect(await written()).toEqual(["second round"]));

	const res = await call(stop.POST as RequestHandler, owner, {
		params: { id: conversationId.toString(), messageId },
		body: {},
	});
	expect(res.status).toBe(200);
	await vi.waitFor(async () => expect(await written()).toEqual([]), { timeout: 5_000 });
	await running;
	await vi.waitFor(async () =>
		expect(await collections.generations.countDocuments({ status: "running" })).toBe(0)
	);
}

describe("the drafts of a run", { concurrent: false }, () => {
	it("are published, cleared before a call is logged, and all cleared by Stop", async () => {
		const owner = await createTestUser();
		const { _id, id, root } = await chat(owner);
		const next = twoRounds();
		const replyId = crypto.randomUUID();
		await check(
			owner,
			_id,
			replyId,
			() =>
				call(messages.POST as RequestHandler, owner, {
					params: { id },
					body: {
						mode: "send",
						messageId: crypto.randomUUID(),
						replyId,
						parentId: root,
						text: "Hello",
					},
				}),
			next
		);
	});

	it("are published the same by a resumed turn", async () => {
		const owner = await createTestUser();
		const { _id } = await chat(owner, {});
		await collections.parkedCalls.insertOne({
			_id: new ObjectId(),
			parkedCallId: new ObjectId().toString(),
			conversationId: _id,
			messageId: "a",
			toolCallId: "c",
			toolUuid: "u",
			kind: "timer",
			status: "waiting",
			resumeAt: new Date(Date.now() - 1_000),
			reason: "wait",
			userId: owner.user._id,
			attempts: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const next = twoRounds();
		await check(owner, _id, "a", () => sweepParkedCalls(), next);
	});
});
