/** Who may read a sub-agent's transcript: the conversation's owner, and nobody else. */
import { ObjectId } from "mongodb";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import superjson from "superjson";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { GET } from "./[uuid]/+server";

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
