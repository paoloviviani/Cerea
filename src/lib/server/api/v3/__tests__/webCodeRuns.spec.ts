/** A code run of the web page on an instance without sign-in: its answer, its files, its pause. */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: false,
}));
vi.mock("#lib/server/generation/parkedSweeper.ts", () => ({ sweepParkedCalls: async () => {} }));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { config } = await import("#lib/server/config.ts");
const { sha256 } = await import("#lib/utils/sha256.ts");
const { testRequest, TEST_ORIGIN } = await import("#lib/server/__tests__/testRequest.ts");
const { apiRouteEntry } = await import("../route.ts");
const { appendToUpload, createUpload } = await import("#lib/server/uploads/userUploads.ts");
const run =
	await import("../../../../../routes/api/v3/conversations/[id]/code-runs/[executionId]/+server.ts");
const paused =
	await import("../../../../../routes/api/v3/conversations/[id]/code-runs/[executionId]/paused/+server.ts");

afterEach(async () => {
	await Promise.all(
		[
			collections.conversations,
			collections.parkedCalls,
			collections.codeExecutionOutputs,
			collections.transferTickets,
			collections.transferChunks,
		].map((c) => c.deleteMany({}))
	);
});

const token = crypto.randomUUID();
const cookie = `${config.COOKIE_NAME}=${token}`;

async function parked() {
	const conversationId = new ObjectId();
	const sessionId = await sha256(token);
	await collections.conversations.insertOne({
		_id: conversationId,
		sessionId,
		model: "m",
		title: "Chat",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const executionId = randomUUID();
	const resumeAt = new Date(Date.now() + 60_000);
	await collections.parkedCalls.insertOne({
		_id: new ObjectId(),
		parkedCallId: executionId,
		conversationId,
		messageId: "a",
		toolCallId: "c",
		toolUuid: "u",
		kind: "code",
		status: "waiting",
		resumeAt,
		reason: "code execution in the person's browser",
		code: "print(1)",
		sessionId,
		attempts: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { sessionId, resumeAt, params: { id: conversationId.toString(), executionId } };
}

async function post(
	handler: Parameters<typeof testRequest>[0],
	params: Record<string, string>,
	body?: unknown
) {
	const entry = apiRouteEntry(handler);
	if (!entry) throw new Error("not an apiRoute handler");
	const res = await testRequest(handler, {
		path: entry.path.replace(/\{(\w+)\}/g, (_, name) => params[name]),
		method: "POST",
		routeId: entry.path.replace(/\{(\w+)\}/g, "[$1]") as never,
		params,
		headers: { cookie, origin: TEST_ORIGIN, "content-type": "application/json" },
		body: JSON.stringify(body ?? {}),
	});
	return { status: res.status, body: await res.json() };
}

const answer = { ok: true, stdout: "1\n", stderr: "" };

describe("a code run without sign-in", () => {
	it("is answered with the files the visitor uploaded", async () => {
		const { params, sessionId } = await parked();
		const bytes = Buffer.from("a,b\n");
		const { id } = await createUpload(sessionId, {
			name: "r.csv",
			type: "",
			size: bytes.length,
			metadata: "",
			purpose: "code_output",
		});
		await appendToUpload(sessionId, id, 0, [bytes] as never, bytes.length);

		const res = await post(run.POST, params, { ...answer, uploads: [id] });
		expect(res).toMatchObject({ status: 200, body: { messageId: "a" } });
		expect((await collections.parkedCalls.findOne({}))?.outcome?.fileRefs).toMatchObject([
			{ name: "r.csv", uploaded: true },
		]);
	});

	it("waits longer while the page is away", async () => {
		const { params, resumeAt } = await parked();
		const res = await post(paused.POST, params);
		expect(res.status).toBe(200);
		expect(Date.parse(res.body.resumeAt)).toBeGreaterThan(resumeAt.getTime());
		const unknown = await post(paused.POST, { ...params, executionId: randomUUID() });
		expect(unknown.status).toBe(404);
	});
});
