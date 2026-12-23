/**
 * The web page answers approvals and questions here and only follows the reply: the server alone
 * resumes it, once, also on an instance without sign-in.
 */
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { m } from "#lib/paraglide/messages.js";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: false,
}));
const resumes = vi.hoisted(() => ({ count: 0 }));
vi.mock("#lib/server/textGeneration/index.ts", async (original) => ({
	...(await original<object>()),
	async *textGeneration() {
		resumes.count++;
	},
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { config } = await import("#lib/server/config.ts");
const { sha256 } = await import("#lib/utils/sha256.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const answer =
	await import("../../../../../routes/api/v3/conversations/[id]/approvals/[approvalId]/+server.ts");
const { sweepParkedCalls } = await import("#lib/server/generation/parkedSweeper.ts");
const { isServerResumed } = await import("#lib/server/mcp/elicitation.ts");

afterEach(async () => {
	await vi.waitFor(async () => {
		expect(await collections.parkedCalls.countDocuments({ status: "resuming" })).toBe(0);
	});
	resumes.count = 0;
	await Promise.all(
		[
			collections.conversations,
			collections.turnStates,
			collections.mcpElicitations,
			collections.parkedCalls,
			collections.generations,
		].map((c) => c.deleteMany({}))
	);
});

const token = crypto.randomUUID();
const cookie = `${config.COOKIE_NAME}=${token}`;

/** A visitor's chat whose reply waits for an answer to the model's own question. */
async function waiting() {
	const conversationId = new ObjectId();
	const sessionId = await sha256(token);
	await collections.conversations.insertOne({
		_id: conversationId,
		sessionId,
		model: "test/model",
		title: "Chat",
		rootMessageId: "u",
		messages: [
			{ id: "u", from: "user", content: "go", ancestors: [], children: ["a"] },
			{ id: "a", from: "assistant", content: "", ancestors: ["u"], children: [], updates: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await collections.turnStates.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "a",
		sessionId,
		status: "awaiting_input",
		producerId: "g",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const approvalId = crypto.randomUUID();
	await collections.mcpElicitations.insertOne({
		_id: new ObjectId(),
		elicitationId: approvalId,
		conversationId,
		status: "pending",
		request: {
			elicitationId: approvalId,
			source: "assistant",
			server: "",
			mode: "form",
			message: "Which?",
			fields: [],
		},
		pending: { kind: "ask", messageId: "a", toolCallId: "c", toolUuid: "t" },
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { conversationId, approvalId };
}

async function send(conversationId: ObjectId, approvalId: string, cookies = cookie) {
	const id = conversationId.toString();
	const res = await testRequest(answer.POST, {
		path: `/api/v3/conversations/${id}/approvals/${approvalId}`,
		method: "POST",
		routeId: "/api/v3/conversations/[id]/approvals/[approvalId]",
		params: { id, approvalId },
		headers: { cookie: cookies, origin: TEST_ORIGIN, "content-type": "application/json" },
		body: JSON.stringify({ action: "accept", content: {} }),
	});
	return { status: res.status, body: await res.json() };
}

describe("an answer without sign-in", () => {
	it("is resumed by the server, once, however often it is given", async () => {
		const { conversationId, approvalId } = await waiting();
		const first = await send(conversationId, approvalId);
		expect(first).toMatchObject({ status: 200, body: { messageId: "a" } });
		// A second tab, or the same click again.
		expect((await send(conversationId, approvalId)).status).toBe(200);
		await vi.waitFor(async () => {
			await sweepParkedCalls();
			expect(resumes.count).toBe(1);
		});
		await sweepParkedCalls();
		expect((await send(conversationId, approvalId)).status).toBe(200);
		await sweepParkedCalls();
		expect(resumes.count).toBe(1);
		expect(await collections.parkedCalls.countDocuments({ kind: "approval" })).toBe(1);
		// And a page that still holds the old code is refused its own resume.
		expect(await isServerResumed(conversationId, approvalId)).toBe(true);
		const reply = (await collections.conversations.findOne({ _id: conversationId }))?.messages[1];
		expect(reply?.updates?.some((u) => u.type === "tool" && u.subtype === "result")).toBe(true);
	});
});

describe("an answer that comes too late", () => {
	it("says so in the language the web's cookie chose", async () => {
		const { conversationId, approvalId } = await waiting();
		await collections.mcpElicitations.updateOne(
			{ elicitationId: approvalId },
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		);
		const res = await send(conversationId, approvalId, `${cookie}; cerea_locale=it`);
		expect(res).toMatchObject({
			status: 409,
			body: { detail: m["chat.errors.no_longer_waiting"]({}, { locale: "it" }) },
		});
	});
});
