/** Who may read a sub-agent's transcript: the conversation's owner, and nobody else. */
import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import superjson from "superjson";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { createTranscriptWriter } from "#lib/server/subAgentTranscripts/writer.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { DELETE, GET, PATCH } from "./[uuid]/+server";

type Person = Awaited<ReturnType<typeof createTestUser>>;
let owner: Person;
let stranger: Person;
let conversationId: ObjectId;

beforeAll(async () => {
	await ready;
});

const conversation = (_id: ObjectId, over: object) => ({
	_id,
	title: "Chat",
	model: "m",
	rootMessageId: "r",
	messages: [],
	createdAt: new Date(),
	updatedAt: new Date(),
	...over,
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.subAgentTranscripts.deleteMany({});
	owner = await createTestUser();
	stranger = await createTestUser();
	conversationId = new ObjectId();
	await collections.conversations.insertOne(
		conversation(conversationId, { userId: owner.user._id }) as never
	);
	await keep(conversationId, "card-a");
});

async function keep(chat: ObjectId, uuid: string) {
	await collections.subAgentTranscripts.insertOne({
		_id: new ObjectId(),
		conversationId: chat,
		messageId: "m1",
		uuid,
		title: "Sky",
		model: "Test Model",
		status: "done",
		entries: [{ kind: "asked", text: "why" }],
		createdAt: new Date(),
		updatedAt: new Date(),
	});
}

const read = (locals: App.Locals, uuid = "card-a", chat: string = conversationId.toString()) =>
	testRequest(GET, {
		method: "GET",
		path: `/api/v2/conversations/${chat}/subagents/${uuid}`,
		params: { id: chat, uuid },
		locals,
	});

describe("GET /subagents/:uuid", () => {
	it("gives the owner the transcript", async () => {
		const res = await read(owner.locals);
		expect(res.status).toBe(200);
		const body = superjson.parse<{ transcript: Record<string, unknown> }>(await res.text());
		expect(body.transcript).toMatchObject({
			uuid: "card-a",
			status: "done",
			entries: [{ kind: "asked", text: "why" }],
		});
		expect(body.transcript).not.toHaveProperty("_id");
		expect(body.transcript).not.toHaveProperty("conversationId");
	});

	it("is not found for another user, or nobody", async () => {
		expect((await read(stranger.locals)).status).toBe(404);
		expect((await read({} as App.Locals)).status).toBe(404);
	});

	it("is not found through another conversation of the reader's own", async () => {
		const other = new ObjectId();
		await collections.conversations.insertOne(
			conversation(other, { userId: owner.user._id }) as never
		);
		expect((await read(owner.locals, "card-a", other.toString())).status).toBe(404);
	});

	it("is not found when nothing was kept, or for a bad id", async () => {
		expect((await read(owner.locals, "card-none")).status).toBe(404);
		expect((await read(owner.locals, "card-a", "nope")).status).toBe(404);
	});

	it("serves a chat that belongs to a session without an account to that session only", async () => {
		const chat = new ObjectId();
		await collections.conversations.insertOne(conversation(chat, { sessionId: "anon-1" }) as never);
		await keep(chat, "card-s");
		const as = (sessionId: string) => ({ sessionId }) as App.Locals;
		expect((await read(as("anon-1"), "card-s", chat.toString())).status).toBe(200);
		expect((await read(as("anon-2"), "card-s", chat.toString())).status).toBe(404);
	});

	it("answers unchanged when the reader already has this version", async () => {
		const row = await collections.subAgentTranscripts.findOne({ conversationId, uuid: "card-a" });
		const since = async (value: number, locals = owner.locals) => {
			const res = await testRequest(GET, {
				method: "GET",
				path: `/api/v2/conversations/${conversationId}/subagents/card-a?since=${value}`,
				params: { id: conversationId.toString(), uuid: "card-a" },
				locals,
			});
			return res.status === 200 ? superjson.parse(await res.text()) : res.status;
		};
		const at = row?.updatedAt.getTime() ?? 0;
		expect(await since(at)).toEqual({ unchanged: true });
		expect(await since(at - 1)).toHaveProperty("transcript.uuid", "card-a");
		expect(await since(at, stranger.locals)).toBe(404);
	});
});

describe("archiving and deleting a sub-agent", () => {
	const at = (who: App.Locals, uuid: string) => ({
		path: `/api/v2/conversations/${conversationId}/subagents/${uuid}`,
		params: { id: conversationId.toString(), uuid },
		locals: who,
	});
	const archive = (who: App.Locals, archived: unknown, uuid = "card-a") =>
		testRequest(PATCH, { method: "PATCH", ...at(who, uuid), body: JSON.stringify({ archived }) });
	const del = (who: App.Locals, uuid = "card-a") =>
		testRequest(DELETE, { method: "DELETE", ...at(who, uuid) });
	const chat = () => collections.conversations.findOne({ _id: conversationId });
	const row = (uuid = "card-a") =>
		collections.subAgentTranscripts.findOne({ conversationId, uuid });

	beforeEach(async () => {
		await collections.subAgentRuns.deleteMany({});
		// "card-old" has a card but no stored transcript.
		await collections.conversations.updateOne({ _id: conversationId }, {
			$set: {
				messages: ["card-a", "card-old"].map((uuid) => ({
					id: uuid,
					from: "assistant",
					content: "",
					updates: [{ type: MessageUpdateType.SubAgent, uuid, title: "Sky", status: "done" }],
				})),
			},
		} as never);
	});

	it("is the owner's alone, and only for a sub-agent of the chat", async () => {
		for (const res of [
			await archive(stranger.locals, true),
			await del(stranger.locals),
			await archive(owner.locals, true, "no-such-card"),
			await del(owner.locals, "no-such-card"),
		]) {
			expect(res.status).toBe(404);
		}
		expect((await archive(owner.locals, "yes")).status).toBe(400);
		expect(await row()).not.toBeNull();
		expect(await chat()).not.toHaveProperty("deletedSubAgents");
	});

	it("archives and brings back, with or without a transcript, and keeps it", async () => {
		expect((await archive(owner.locals, true)).status).toBe(200);
		expect((await archive(owner.locals, true)).status).toBe(200);
		expect((await archive(owner.locals, true, "card-old")).status).toBe(200);
		expect((await chat())?.archivedSubAgents).toEqual(["card-a", "card-old"]);
		expect((await read(owner.locals)).status).toBe(200);
		expect((await archive(owner.locals, false)).status).toBe(200);
		expect((await chat())?.archivedSubAgents).toEqual(["card-old"]);
	});

	it("deletes the transcript for good: a late write does not bring it back", async () => {
		const writer = createTranscriptWriter({
			conversationId,
			messageId: "m1",
			uuid: "card-a",
			title: "Sky",
			model: "m",
		});
		await archive(owner.locals, true);
		expect((await del(owner.locals)).status).toBe(200);
		expect(await chat()).toMatchObject({ archivedSubAgents: [], deletedSubAgents: ["card-a"] });
		writer.thread([{ role: "user", content: "why" }]);
		await writer.finish("done", { answer: "late" });
		expect(await row()).toBeNull();
		expect((await read(owner.locals)).status).toBe(404);
		expect((await archive(owner.locals, true)).status).toBe(404);
		// The card stays in the message.
		expect((await chat())?.messages[0].updates).toHaveLength(1);
	});

	const turn = (status: "awaiting_input" | "failed") =>
		collections.turnStates.updateOne(
			{ conversationId, messageId: "m1" },
			{ $set: { status } },
			{ upsert: true }
		);

	it("refuses one still working or paused in a live turn, and not what a dead turn left", async () => {
		const both = async () => [
			(await archive(owner.locals, true)).status,
			(await del(owner.locals)).status,
		];
		await collections.turnStates.deleteMany({});
		await turn("awaiting_input");
		await collections.subAgentTranscripts.updateOne(
			{ conversationId, uuid: "card-a" },
			{ $set: { status: "running" } }
		);
		expect(await both()).toEqual([409, 409]);
		await collections.subAgentTranscripts.updateOne(
			{ conversationId, uuid: "card-a" },
			{ $set: { status: "done" } }
		);
		const run = { _id: new ObjectId(), runId: "r1", conversationId, toolUuid: "card-a" };
		await collections.subAgentRuns.insertOne({
			...run,
			messageId: "m1",
			status: "waiting",
		} as never);
		expect(await both()).toEqual([409, 409]);
		expect(await row()).not.toBeNull();

		// The turn was abandoned: nothing will carry the run on, and its thread goes too.
		await turn("failed");
		expect(await both()).toEqual([200, 200]);
		expect(await row()).toBeNull();
		expect(await collections.subAgentRuns.countDocuments({ conversationId })).toBe(0);
	});
});
